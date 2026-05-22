// src/featurecontroller/k8s/presencegroup/PresenceGroupReconciler.ts
//
// Reconcile loop for PresenceGroup CRs.
//
// Steps:
//   1. Apply child RealtimeChannel CR with owner reference set to this PresenceGroup.
//   2. Wait for child RealtimeChannel.status.phase === 'Ready'.
//      If not yet Ready → set phase=WaitingForChannel and return (requeue).
//   3. Publish presence config (heartbeat, staleTimeout, maxMembers) to ControlPlaneClient.
//   4. Patch CR status: phase=Ready, conditions=[Ready, ChildChannelReady, PresenceConfigPublished].
//
// On error: phase=Failed, condition with reason + message.
// On delete (cascading via owner ref): child RealtimeChannel is GC'd by K8s.

import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types.js';
import type { PresenceGroupCR, PresenceGroupStatus } from './types.js';
import type { RealtimeChannelCR } from '../realtimechannel/types.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'PresenceGroup';
const CHILD_KIND = 'RealtimeChannel';

/** Default heartbeat interval: 15 seconds. */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
/** Default stale timeout: 45 seconds. */
const DEFAULT_STALE_TIMEOUT_MS = 45_000;

export interface PresenceGroupReconcilerOptions {
  applier: ObjectApplier;
  controlPlaneClient: ControlPlaneClient;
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

/** ConfigMap key for the presence config published to the ControlPlane. */
function presenceConfigKey(namespace: string, name: string): string {
  return `${KIND}/${namespace}/${name}`;
}

export class PresenceGroupReconciler {
  private readonly applier: ObjectApplier;
  private readonly cp: ControlPlaneClient;

  constructor(opts: PresenceGroupReconcilerOptions) {
    this.applier = opts.applier;
    this.cp = opts.controlPlaneClient;
  }

  async reconcile(cr: PresenceGroupCR): Promise<void> {
    const { name, namespace, generation, uid } = cr.metadata;

    // Mark Provisioning immediately.
    await this.patchStatus(cr, {
      phase: 'Provisioning',
      observedGeneration: generation,
      conditions: [makeCondition('Ready', 'False', 'Provisioning', 'Reconcile in progress')],
    });

    // Step 1: Synthesize child RealtimeChannel CR with owner reference.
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

    // Step 2: Wait for child RealtimeChannel to be Ready.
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

    // Step 3: Publish presence config to ControlPlane.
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

    // Step 4: All done — mark Ready.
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
