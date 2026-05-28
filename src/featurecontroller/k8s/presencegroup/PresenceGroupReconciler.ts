// src/featurecontroller/k8s/presencegroup/PresenceGroupReconciler.ts
//
// Reconcile loop for PresenceGroup CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present.
//   2. Apply child RealtimeChannel CR with owner reference set to this PresenceGroup.
//   3. Wait for child RealtimeChannel.status.phase === 'Ready'.
//      If not yet Ready → set phase=WaitingForChannel and return (requeue).
//   4. Publish presence config (heartbeat, staleTimeout, maxMembers) to ControlPlaneClient.
//   5. Patch CR status: phase=Ready, conditions=[Ready, ChildChannelReady, PresenceConfigPublished].
//
// Deletion path (handleDeletion):
//   - Unpublish presence config from ControlPlaneChannel.
//   - Delete Redis keyspace (no-op in Phase 1).
//   - Remove finalizer (child RealtimeChannel cascades via owner ref → its own finalizer runs).
//   - On error: log + requeue after 30s.
//
// On error: phase=Failed, condition with reason + message.

import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import { buildFeatureTopic } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types.js';
import type { PresenceGroupCR, PresenceGroupStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'PresenceGroup';
const CHILD_KIND = 'RealtimeChannel';

/** Default heartbeat interval: 15 seconds. */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
/** Default stale timeout: 45 seconds. */
const DEFAULT_STALE_TIMEOUT_MS = 45_000;

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

export interface PresenceGroupReconcilerOptions {
  applier: ObjectApplier;
  controlPlaneClient: ControlPlaneClient;
  /** Optional: required for Phase-2 Redis keyspace teardown on retainOnDelete=false. */
  infraProvisioner?: InfraProvisioner;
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

/** Derive child RealtimeChannel name from the parent PresenceGroup name. */
function childChannelName(presenceGroupName: string): string {
  return `${presenceGroupName}-channel`;
}

/** Control-plane topic key for the presence config. */
function presenceConfigKey(namespace: string, name: string): string {
  return buildFeatureTopic(KIND, namespace, name);
}

export class PresenceGroupReconciler {
  private readonly applier: ObjectApplier;
  private readonly cp: ControlPlaneClient;
  private readonly infra?: InfraProvisioner;

  constructor(opts: PresenceGroupReconcilerOptions) {
    this.applier = opts.applier;
    this.cp = opts.controlPlaneClient;
    this.infra = opts.infraProvisioner;
  }

  async reconcile(cr: PresenceGroupCR): Promise<ReconcileResult> {
    // Step 0: Handle deletion before any other work.
    if (cr.metadata.deletionTimestamp) {
      return this.handleDeletion(cr);
    }

    // Step 1: Ensure finalizer is registered.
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

  private async handleDeletion(cr: PresenceGroupCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const cpKey = presenceConfigKey(namespace, name);

    try {
      // Unpublish presence config from ControlPlaneChannel.
      await this.cp.unpublish(cpKey);

      // Delete Redis keyspace (Phase 1 no-op; Phase 2 will gate on retainOnDelete).
      const presencePrefix = `presence:${namespace}:${name}:`;
      if (this.infra) {
        await this.infra.deleteRedisKeyspace(presencePrefix);
      }

      // Remove finalizer. Child RealtimeChannel is GC'd via owner reference.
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
      console.error('[PresenceGroupReconciler] delete-finalizer-removal failed', err);
      return { requeue: true, requeueAfterMs: 30_000 };
    }
  }

  private async normalReconcile(cr: PresenceGroupCR): Promise<void> {
    const { name, namespace, generation, uid } = cr.metadata;

    // Mark Provisioning immediately.
    await this.patchStatus(cr, {
      phase: 'Provisioning',
      observedGeneration: generation,
      conditions: [makeCondition('Ready', 'False', 'Provisioning', 'Reconcile in progress')],
    });

    // Step 2: Synthesize child RealtimeChannel CR with owner reference.
    const childName = childChannelName(name);
    const childCR: K8sObject = {
      apiVersion: API_VERSION,
      kind: CHILD_KIND,
      metadata: {
        name: childName,
        namespace,
        ...(uid
          ? {
              ownerReferences: [
                {
                  apiVersion: API_VERSION,
                  kind: KIND,
                  name,
                  uid,
                  controller: true,
                  blockOwnerDeletion: true,
                },
              ],
            }
          : {}),
      },
      spec: {
        channelName: cr.spec.channel,
        eventBundle: cr.spec.eventBundle,
        // Presence channels are typically subscriber-only broadcast.
        permissions: { publishers: ['role:service'], subscribers: ['role:member'] },
      },
    };

    try {
      await this.applier.apply(childCR);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'ChildChannelApplyFailed', msg),
          makeCondition('ChildChannelReady', 'False', 'ChildChannelApplyFailed', msg),
        ],
      });
      return;
    }

    // Step 3: Wait for child RealtimeChannel to be Ready.
    const childRaw = await this.applier.get(API_VERSION, CHILD_KIND, namespace, childName);
    const childPhase = (childRaw as { status?: { phase?: string } } | null)?.status?.phase;

    if (childPhase !== 'Ready') {
      await this.patchStatus(cr, {
        phase: 'WaitingForChannel',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'WaitingForChannel',
            `Child RealtimeChannel "${childName}" phase=${childPhase ?? 'unknown'}; waiting`),
          makeCondition('ChildChannelReady', 'False', 'NotYetReady',
            `RealtimeChannel "${childName}" not yet Ready`),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
        },
      });
      return;
    }

    // Step 4: Publish presence config to ControlPlane.
    const cpKey = presenceConfigKey(namespace, name);
    const resolvedHeartbeat = cr.spec.heartbeatInterval ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const resolvedStale = cr.spec.staleTimeout ?? DEFAULT_STALE_TIMEOUT_MS;

    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        channel: cr.spec.channel,
        childRealtimeChannel: childName,
        heartbeatInterval: resolvedHeartbeat,
        staleTimeout: resolvedStale,
        maxMembers: cr.spec.maxMembers,
      },
      // PresenceGroup does not resolve an event bundle independently; the
      // child RealtimeChannel owns bundle resolution. Use a placeholder.
      schemaFingerprint: `presence:${name}:${namespace}`,
    };

    try {
      await this.cp.publish(cpKey, manifest);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'ControlPlanePublishFailed', msg),
          makeCondition('ChildChannelReady', 'True', 'ChildReady',
            `RealtimeChannel "${childName}" is Ready`),
          makeCondition('PresenceConfigPublished', 'False', 'PublishFailed', msg),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
          presenceConfigKey: cpKey,
        },
      });
      return;
    }

    // Step 5: All done — mark Ready.
    await this.patchStatus(cr, {
      phase: 'Ready',
      observedGeneration: generation,
      conditions: [
        makeCondition('Ready', 'True', 'Reconciled',
          'PresenceGroup provisioned; child RealtimeChannel Ready'),
        makeCondition('ChildChannelReady', 'True', 'ChildReady',
          `RealtimeChannel "${childName}" is Ready`),
        makeCondition('PresenceConfigPublished', 'True', 'Published',
          `Presence config published (heartbeat=${resolvedHeartbeat}ms, stale=${resolvedStale}ms)`),
      ],
      resources: {
        realtimeChannelRef: { name: childName, namespace },
        presenceConfigKey: cpKey,
      },
    });
  }

  private async patchStatus(
    cr: PresenceGroupCR,
    status: PresenceGroupStatus,
  ): Promise<void> {
    try {
      // Must target /status subresource — see KubeObjectApplier.applyStatus.
      await this.applier.applyStatus({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: { name: cr.metadata.name, namespace: cr.metadata.namespace },
        status,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(JSON.stringify({
        level: 'warn',
        controller: 'presence-group',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
