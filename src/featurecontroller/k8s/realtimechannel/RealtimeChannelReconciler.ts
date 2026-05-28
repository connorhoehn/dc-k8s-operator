// src/featurecontroller/k8s/realtimechannel/RealtimeChannelReconciler.ts
//
// Reconcile loop for RealtimeChannel CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present (registers cleanup handler with K8s GC).
//   2. Resolve eventBundle via BundleResolver → schemaFingerprint
//   3. If persistence.enabled && backend=ddb: ensureDdbTable via InfraProvisioner
//   4. Publish derived manifest to ControlPlaneClient (gateway ConfigMap watcher)
//   5. Patch CR status: phase=Ready, conditions=[Ready, BundleResolved, InfraProvisioned]
//
// Deletion path (handleDeletion):
//   - Unpublish from ControlPlaneChannel (runtime tier deregisters)
//   - If retainOnDelete=false && tableName known: deleteDdbTable
//   - Remove finalizer so K8s can GC the CR
//   - On error: log + requeue after 30s (finalizer stays → retry)
//
// On error: phase=Failed, condition with reason + message.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import { buildFeatureTopic } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier } from '../../../controlplane/k8s/workload/types.js';
import type { RealtimeChannelCR, RealtimeChannelStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'RealtimeChannel';

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

export interface RealtimeChannelReconcilerOptions {
  applier: ObjectApplier;
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
}

function now(): string {
  return new Date().toISOString();
}

function makeCondition(
  type: string,
  status: 'True' | 'False',
  reason: string,
  message: string,
) {
  return { type, status, reason, message, lastTransitionTime: now() };
}

/** Structured JSON log line; safe to call from anywhere in the reconciler. */
function log(level: 'info' | 'warn' | 'error', msg: string, ctx: Record<string, unknown> = {}): void {
  // Silence in unit tests to keep test output clean; production logs always emit.
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined) return;
  console.log(JSON.stringify({ level, controller: 'realtime-channel', msg, ...ctx }));
}

export class RealtimeChannelReconciler {
  private readonly applier: ObjectApplier;
  private readonly bundleResolver: BundleResolver;
  private readonly cp: ControlPlaneClient;
  private readonly infra: InfraProvisioner;

  constructor(opts: RealtimeChannelReconcilerOptions) {
    this.applier = opts.applier;
    this.bundleResolver = opts.bundleResolver;
    this.cp = opts.controlPlaneClient;
    this.infra = opts.infraProvisioner;
  }

  async reconcile(cr: RealtimeChannelCR): Promise<ReconcileResult> {
    // Step 0: Handle deletion before any other work.
    if (cr.metadata.deletionTimestamp) {
      return this.handleDeletion(cr);
    }

    // Step 1: Ensure finalizer is registered so cleanup runs before K8s GC.
    if (!cr.metadata.finalizers?.includes(FEATURE_FINALIZER)) {
      await this.applier.apply({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: {
          name: cr.metadata.name,
          namespace: cr.metadata.namespace,
          finalizers: [...(cr.metadata.finalizers ?? []), FEATURE_FINALIZER],
        },
      });
      return { requeue: false };
    }

    // Steps 2-5: Normal reconcile.
    await this.normalReconcile(cr);
    return { requeue: false };
  }

  private async handleDeletion(cr: RealtimeChannelCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const retain = cr.spec.persistence?.retainOnDelete ?? true;
    const cpKey = buildFeatureTopic(KIND, namespace, name);

    try {
      // Unpublish from ControlPlaneChannel so subscribers deregister.
      await this.cp.unpublish(cpKey);

      // Optionally tear down the DDB table.
      const tableName = cr.status?.resources?.tableName;
      if (!retain && tableName) {
        await this.infra.deleteDdbTable(tableName);
      }

      // Remove finalizer so K8s can proceed with GC.
      await this.applier.apply({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: {
          name,
          namespace,
          finalizers: (cr.metadata.finalizers ?? []).filter(
            (f) => f !== FEATURE_FINALIZER,
          ),
        },
      });

      return { requeue: false };
    } catch (err) {
      // Finalizer stays; workqueue will retry. Log so a stuck deletion is diagnosable.
      const msg = err instanceof Error ? err.message : String(err);
      log('error', 'delete-finalizer-removal failed', { namespace: cr.metadata.namespace, name: cr.metadata.name, err: msg });
      return { requeue: true, requeueAfterMs: 30_000 };
    }
  }

  private async normalReconcile(cr: RealtimeChannelCR): Promise<void> {
    const { name, namespace, generation } = cr.metadata;
    log('info', 'normalReconcile entered', { namespace, name, generation });

    // Mark Provisioning immediately.
    await this.patchStatus(cr, {
      phase: 'Provisioning',
      observedGeneration: generation,
      conditions: [makeCondition('Ready', 'False', 'Provisioning', 'Reconcile in progress')],
    });

    // Step 2: Resolve event bundle.
    let schemaFingerprint: string;
    try {
      const bundle = await this.bundleResolver.resolveBundle(cr.spec.eventBundle);
      if (!bundle) {
        await this.patchStatus(cr, {
          phase: 'Failed',
          observedGeneration: generation,
          conditions: [
            makeCondition('Ready', 'False', 'BundleNotFound',
              `EventBundle "${cr.spec.eventBundle}" not found in event-catalog`),
            makeCondition('BundleResolved', 'False', 'BundleNotFound',
              `Bundle "${cr.spec.eventBundle}" returned 404`),
          ],
        });
        return;
      }
      schemaFingerprint = bundle.fingerprint;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'BundleResolutionError', msg),
          makeCondition('BundleResolved', 'False', 'BundleResolutionError', msg),
        ],
      });
      return;
    }

    // Step 3: Provision DDB table if needed.
    let tableName: string | undefined;
    if (cr.spec.persistence?.enabled && cr.spec.persistence.backend === 'ddb') {
      tableName = cr.spec.persistence.tableName ?? `rtc-${namespace}-${name}`;
      try {
        await this.infra.ensureDdbTable({
          name: tableName,
          partitionKey: 'pk',
          sortKey: 'sk',
          ...(cr.spec.persistence.retentionDays
            ? { ttlAttribute: 'ttl' }
            : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.patchStatus(cr, {
          phase: 'Failed',
          observedGeneration: generation,
          conditions: [
            makeCondition('Ready', 'False', 'InfraProvisionFailed', msg),
            makeCondition('BundleResolved', 'True', 'BundleResolved', 'Bundle resolved OK'),
            makeCondition('InfraProvisioned', 'False', 'DdbProvisionFailed', msg),
          ],
        });
        return;
      }
    }

    // Step 4: Publish to ControlPlane.
    const cpKey = buildFeatureTopic(KIND, namespace, name);
    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        channelName: cr.spec.channelName,
        permissions: cr.spec.permissions,
        persistence: cr.spec.persistence,
        rateLimit: cr.spec.rateLimit,
      },
      schemaFingerprint,
    };

    log('info', 'publishing to control-plane', { namespace, name, topic: cpKey, schemaFingerprint });
    try {
      await this.cp.publish(cpKey, manifest);
      log('info', 'publish completed', { namespace, name, topic: cpKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log('error', 'publish failed', { namespace, name, topic: cpKey, err: msg });
      // Degraded — infra is ready but control-plane publish failed. Retry.
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'ControlPlanePublishFailed', msg),
          makeCondition('BundleResolved', 'True', 'BundleResolved', 'Bundle resolved OK'),
          makeCondition('InfraProvisioned', tableName ? 'True' : 'False',
            tableName ? 'DdbTableReady' : 'NoPersistence',
            tableName ? `Table ${tableName} ready` : 'No persistence configured'),
          makeCondition('ControlPlanePublished', 'False', 'PublishFailed', msg),
        ],
        resources: {
          gatewayChannelId: cr.spec.channelName,
          ...(tableName ? { tableName } : {}),
          schemaFingerprint,
        },
      });
      return;
    }

    // Step 5: All done — mark Ready.
    log('info', 'reconcile complete', { namespace, name, phase: 'Ready', tableName });
    await this.patchStatus(cr, {
      phase: 'Ready',
      observedGeneration: generation,
      conditions: [
        makeCondition('Ready', 'True', 'Reconciled', 'RealtimeChannel provisioned and published'),
        makeCondition('BundleResolved', 'True', 'BundleResolved', `Fingerprint: ${schemaFingerprint}`),
        makeCondition('InfraProvisioned', 'True',
          tableName ? 'DdbTableReady' : 'NoPersistence',
          tableName ? `DDB table "${tableName}" ready` : 'No persistence configured'),
        makeCondition('ControlPlanePublished', 'True', 'Published',
          `Manifest published for channel "${cr.spec.channelName}"`),
      ],
      resources: {
        gatewayChannelId: cr.spec.channelName,
        ...(tableName ? { tableName } : {}),
        schemaFingerprint,
      },
    });
  }

  private async patchStatus(
    cr: RealtimeChannelCR,
    status: RealtimeChannelStatus,
  ): Promise<void> {
    try {
      // Must target the /status subresource — the K8s API server silently
      // strips `status` from non-status patches, leaving `.status` empty.
      await this.applier.applyStatus({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: { name: cr.metadata.name, namespace: cr.metadata.namespace },
        status,
      });
    } catch (err) {
      // Best-effort; reconcile loop will retry. Don't swallow silently —
      // a persistent failure here means `.status` is never populated.
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(JSON.stringify({
        level: 'warn',
        controller: 'realtime-channel',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
