// src/featurecontroller/k8s/realtimechannel/RealtimeChannelReconciler.ts
//
// Reconcile loop for RealtimeChannel CRs.
//
// Steps:
//   1. Resolve eventBundle via BundleResolver → schemaFingerprint
//   2. If persistence.enabled && backend=ddb: ensureDdbTable via InfraProvisioner
//   3. Publish derived manifest to ControlPlaneClient (gateway ConfigMap watcher)
//   4. Patch CR status: phase=Ready, conditions=[Ready, BundleResolved, InfraProvisioned]
//
// On error: phase=Failed, condition with reason + message.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier } from '../../../controlplane/k8s/workload/types.js';
import type { RealtimeChannelCR, RealtimeChannelStatus } from './types.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'RealtimeChannel';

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

  async reconcile(cr: RealtimeChannelCR): Promise<void> {
    const { name, namespace, generation } = cr.metadata;

    // Mark Provisioning immediately.
    await this.patchStatus(cr, {
      phase: 'Provisioning',
      observedGeneration: generation,
      conditions: [makeCondition('Ready', 'False', 'Provisioning', 'Reconcile in progress')],
    });

    // Step 1: Resolve event bundle.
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

    // Step 2: Provision DDB table if needed.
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

    // Step 3: Publish to ControlPlane.
    const cpKey = `${KIND}/${namespace}/${name}`;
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

    try {
      await this.cp.publish(cpKey, manifest);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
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

    // Step 4: All done — mark Ready.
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
      await this.applier.apply({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: { name: cr.metadata.name, namespace: cr.metadata.namespace },
        status,
      });
    } catch {
      // Best-effort; reconcile loop will retry.
    }
  }
}
