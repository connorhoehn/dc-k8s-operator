// src/featurecontroller/k8s/chatroom/ChatRoomReconciler.ts
//
// Reconcile loop for ChatRoom CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present.
//   2. Apply child RealtimeChannel CR with owner reference set to this ChatRoom.
//   3. Wait for child RealtimeChannel.status.phase === 'Ready'.
//      If not yet Ready → set phase=WaitingForChannel and return (requeue).
//   4. Provision DDB messages table via InfraProvisioner (if persistence.backend=ddb).
//   5. Publish derived ChatRoom manifest to ControlPlaneClient.
//   6. Patch CR status: phase=Ready, conditions=[Ready, ChildChannelReady, InfraProvisioned].
//
// Deletion path (handleDeletion):
//   - Unpublish from ControlPlaneChannel.
//   - If retainOnDelete=false && messagesTable known: deleteDdbTable.
//   - Remove finalizer (child RealtimeChannel cascades via owner ref → its own finalizer runs).
//   - On error: log + requeue after 30s.
//
// On error: phase=Failed, condition with reason + message.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import { buildFeatureTopic } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types.js';
import type { ChatRoomCR, ChatRoomStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'ChatRoom';
const CHILD_KIND = 'RealtimeChannel';

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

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

  async reconcile(cr: ChatRoomCR): Promise<ReconcileResult> {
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

    // Steps 2-6: Normal reconcile.
    await this.normalReconcile(cr);
    return { requeue: false };
  }

  private async handleDeletion(cr: ChatRoomCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const retain = cr.spec.persistence?.retainOnDelete ?? true;
    const cpKey = buildFeatureTopic(KIND, namespace, name);

    try {
      // Unpublish from ControlPlaneChannel so subscribers deregister.
      await this.cp.unpublish(cpKey);

      // Optionally tear down the DDB messages table.
      const messagesTable = cr.status?.resources?.messagesTable;
      if (!retain && messagesTable) {
        await this.infra.deleteDdbTable(messagesTable);
      }

      // Remove finalizer. The child RealtimeChannel is GC'd via owner reference,
      // which triggers its own finalizer for its DDB table cleanup.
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
      console.error('[ChatRoomReconciler] delete-finalizer-removal failed', err);
      return { requeue: true, requeueAfterMs: 30_000 };
    }
  }

  private async normalReconcile(cr: ChatRoomCR): Promise<void> {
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

    // Step 4: Provision DDB messages table if needed.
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

    // Step 5: Resolve bundle (for schemaFingerprint on the ChatRoom manifest).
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

    // Step 6: Publish to ControlPlane.
    const cpKey = buildFeatureTopic(KIND, namespace, name);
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
      schemaFingerprint: schemaFingerprint ?? '',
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

    // Step 7: All done — mark Ready.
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
        controller: 'chat-room',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
