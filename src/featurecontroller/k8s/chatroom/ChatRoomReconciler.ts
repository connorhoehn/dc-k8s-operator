// src/featurecontroller/k8s/chatroom/ChatRoomReconciler.ts
//
// Reconcile loop for ChatRoom CRs.
//
// Steps:
//   1. Apply child RealtimeChannel CR with owner reference set to this ChatRoom.
//   2. Wait for child RealtimeChannel.status.phase === 'Ready'.
//      If not yet Ready → set phase=WaitingForChannel and return (requeue).
//   3. Provision DDB messages table via InfraProvisioner (if persistence.backend=ddb).
//   4. Publish derived ChatRoom manifest to ControlPlaneClient.
//   5. Patch CR status: phase=Ready, conditions=[Ready, ChildChannelReady, InfraProvisioned].
//
// On error: phase=Failed, condition with reason + message.
// On delete (cascading via owner ref): child RealtimeChannel is GC'd by K8s.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types.js';
import type { ChatRoomCR, ChatRoomStatus } from './types.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'ChatRoom';
const CHILD_KIND = 'RealtimeChannel';

export interface ChatRoomReconcilerOptions {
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

/** Derive child RealtimeChannel name from the parent ChatRoom name. */
function childChannelName(chatRoomName: string): string {
  return `${chatRoomName}-channel`;
}

export class ChatRoomReconciler {
  private readonly applier: ObjectApplier;
  private readonly bundleResolver: BundleResolver;
  private readonly cp: ControlPlaneClient;
  private readonly infra: InfraProvisioner;

  constructor(opts: ChatRoomReconcilerOptions) {
    this.applier = opts.applier;
    this.bundleResolver = opts.bundleResolver;
    this.cp = opts.controlPlaneClient;
    this.infra = opts.infraProvisioner;
  }

  async reconcile(cr: ChatRoomCR): Promise<void> {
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
        permissions: cr.spec.permissions,
        ...(cr.spec.persistence
          ? {
              persistence: {
                enabled: cr.spec.persistence.backend !== 'none',
                backend: cr.spec.persistence.backend,
                ...(cr.spec.persistence.tableName
                  ? { tableName: cr.spec.persistence.tableName }
                  : {}),
                ...(cr.spec.persistence.retentionDays !== undefined
                  ? { retentionDays: cr.spec.persistence.retentionDays }
                  : {}),
                retainOnDelete: cr.spec.persistence.retainOnDelete,
              },
            }
          : {}),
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

    // Step 3: Provision DDB messages table if needed.
    let tableName: string | undefined;
    if (cr.spec.persistence?.backend === 'ddb') {
      tableName = cr.spec.persistence.tableName ?? `chatroom-${namespace}-${name}`;
      try {
        await this.infra.ensureDdbTable({
          name: tableName,
          partitionKey: 'channelId',
          sortKey: 'messageId',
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
            makeCondition('ChildChannelReady', 'True', 'ChildReady',
              `RealtimeChannel "${childName}" is Ready`),
            makeCondition('InfraProvisioned', 'False', 'DdbProvisionFailed', msg),
          ],
          resources: {
            realtimeChannelRef: { name: childName, namespace },
          },
        });
        return;
      }
    }

    // Step 4: Resolve bundle (for schemaFingerprint on the ChatRoom manifest).
    let schemaFingerprint: string | undefined;
    try {
      const bundle = await this.bundleResolver.resolveBundle(cr.spec.eventBundle);
      if (!bundle) {
        await this.patchStatus(cr, {
          phase: 'Failed',
          observedGeneration: generation,
          conditions: [
            makeCondition('Ready', 'False', 'BundleNotFound',
              `EventBundle "${cr.spec.eventBundle}" not found in event-catalog`),
            makeCondition('ChildChannelReady', 'True', 'ChildReady',
              `RealtimeChannel "${childName}" is Ready`),
            makeCondition('BundleResolved', 'False', 'BundleNotFound',
              `Bundle "${cr.spec.eventBundle}" returned 404`),
          ],
          resources: {
            realtimeChannelRef: { name: childName, namespace },
            ...(tableName ? { messagesTable: tableName } : {}),
          },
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
          makeCondition('ChildChannelReady', 'True', 'ChildReady',
            `RealtimeChannel "${childName}" is Ready`),
          makeCondition('BundleResolved', 'False', 'BundleResolutionError', msg),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
          ...(tableName ? { messagesTable: tableName } : {}),
        },
      });
      return;
    }

    // Step 5: Publish to ControlPlane.
    const cpKey = `${KIND}/${namespace}/${name}`;
    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        channel: cr.spec.channel,
        permissions: cr.spec.permissions,
        persistence: cr.spec.persistence,
        moderation: cr.spec.moderation,
        childRealtimeChannel: childName,
      },
      schemaFingerprint,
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
          makeCondition('InfraProvisioned', 'True',
            tableName ? 'DdbTableReady' : 'NoPersistence',
            tableName ? `Table ${tableName} ready` : 'No DDB persistence configured'),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
          makeCondition('ControlPlanePublished', 'False', 'PublishFailed', msg),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
          ...(tableName ? { messagesTable: tableName } : {}),
          schemaFingerprint,
        },
      });
      return;
    }

    // Step 6: All done — mark Ready.
    await this.patchStatus(cr, {
      phase: 'Ready',
      observedGeneration: generation,
      conditions: [
        makeCondition('Ready', 'True', 'Reconciled',
          'ChatRoom provisioned; child RealtimeChannel Ready'),
        makeCondition('ChildChannelReady', 'True', 'ChildReady',
          `RealtimeChannel "${childName}" is Ready`),
        makeCondition('InfraProvisioned', 'True',
          tableName ? 'DdbTableReady' : 'NoPersistence',
          tableName ? `DDB messages table "${tableName}" ready` : 'No DDB persistence configured'),
        makeCondition('BundleResolved', 'True', 'BundleResolved',
          `Fingerprint: ${schemaFingerprint}`),
        makeCondition('ControlPlanePublished', 'True', 'Published',
          `Manifest published for ChatRoom "${name}"`),
      ],
      resources: {
        realtimeChannelRef: { name: childName, namespace },
        ...(tableName ? { messagesTable: tableName } : {}),
        schemaFingerprint,
      },
    });
  }

  private async patchStatus(
    cr: ChatRoomCR,
    status: ChatRoomStatus,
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
