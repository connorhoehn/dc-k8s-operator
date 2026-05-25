// src/featurecontroller/k8s/collaborativedocument/CollaborativeDocumentReconciler.ts
//
// Reconcile loop for CollaborativeDocument CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present.
//   2. Apply child RealtimeChannel CR with owner reference set to this CollaborativeDocument.
//   3. Wait for child RealtimeChannel.status.phase === 'Ready'.
//      If not yet Ready → set phase=WaitingForChannel and return (requeue).
//   4. Provision snapshot store via InfraProvisioner:
//        ddb → ensureDdbTable (docId as pk, timestamp as sk)
//        s3  → ensureS3Bucket
//   5. Resolve eventBundle (for schemaFingerprint).
//   6. Publish config to ControlPlaneClient as feature.collaborative-document.{namespace}.{name}
//   7. Patch CR status: phase=Ready, conditions=[Ready, ChildChannelReady, InfraProvisioned, BundleResolved, ControlPlanePublished].
//
// Deletion path (handleDeletion):
//   - Unpublish from ControlPlaneChannel.
//   - If retainOnDelete=false: delete DDB table or S3 bucket.
//   - Remove finalizer (child RealtimeChannel GC'd via owner ref → its own finalizer runs).
//   - On error: log + requeue after 30s.
//
// On error: phase=Failed, condition with reason + message.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types.js';
import type { CollaborativeDocumentCR, CollaborativeDocumentStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'CollaborativeDocument';
const CHILD_KIND = 'RealtimeChannel';

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

export interface CollaborativeDocumentReconcilerOptions {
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

/** Derive child RealtimeChannel name from the parent CollaborativeDocument name. */
function childChannelName(docName: string): string {
  return `${docName}-channel`;
}

export class CollaborativeDocumentReconciler {
  private readonly applier: ObjectApplier;
  private readonly bundleResolver: BundleResolver;
  private readonly cp: ControlPlaneClient;
  private readonly infra: InfraProvisioner;

  constructor(opts: CollaborativeDocumentReconcilerOptions) {
    this.applier = opts.applier;
    this.bundleResolver = opts.bundleResolver;
    this.cp = opts.controlPlaneClient;
    this.infra = opts.infraProvisioner;
  }

  async reconcile(cr: CollaborativeDocumentCR): Promise<ReconcileResult> {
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

    // Steps 2–7: Normal reconcile.
    await this.normalReconcile(cr);
    return { requeue: false };
  }

  private async handleDeletion(cr: CollaborativeDocumentCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const retain = cr.spec.snapshotStore.retainOnDelete ?? true;
    const cpKey = `${KIND}/${namespace}/${name}`;

    try {
      // Unpublish from ControlPlaneChannel so subscribers deregister.
      await this.cp.unpublish(cpKey);

      // Optionally tear down the snapshot store.
      if (!retain) {
        const snapshotTable = cr.status?.resources?.snapshotTable;
        const snapshotBucket = cr.status?.resources?.snapshotBucket;
        if (snapshotTable) {
          await this.infra.deleteDdbTable(snapshotTable);
        }
        if (snapshotBucket) {
          await this.infra.deleteS3Bucket(snapshotBucket);
        }
      }

      // Remove finalizer. The child RealtimeChannel is GC'd via owner reference.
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
    } catch (_err) {
      // Finalizer stays; workqueue will retry.
      return { requeue: true, requeueAfterMs: 30_000 };
    }
  }

  private async normalReconcile(cr: CollaborativeDocumentCR): Promise<void> {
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
        permissions: {
          // RealtimeChannel uses publishers/subscribers; map editors→publishers, viewers→subscribers
          publishers: cr.spec.permissions.editors,
          subscribers: cr.spec.permissions.viewers ?? [],
        },
        ...(cr.spec.awareness
          ? { awareness: cr.spec.awareness }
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

    // Step 4: Provision snapshot store.
    const { backend } = cr.spec.snapshotStore;
    let snapshotTable: string | undefined;
    let snapshotBucket: string | undefined;

    if (backend === 'ddb') {
      snapshotTable = cr.spec.snapshotStore.tableName ?? `collab-doc-${namespace}-${name}`;
      try {
        await this.infra.ensureDdbTable({
          name: snapshotTable,
          partitionKey: 'docId',
          sortKey: 'timestamp',
          ...(cr.spec.snapshotStore.retentionDays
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
    } else if (backend === 's3') {
      snapshotBucket = cr.spec.snapshotStore.bucketName ?? `collab-doc-${namespace}-${name}`;
      try {
        await this.infra.ensureS3Bucket({ name: snapshotBucket });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.patchStatus(cr, {
          phase: 'Failed',
          observedGeneration: generation,
          conditions: [
            makeCondition('Ready', 'False', 'InfraProvisionFailed', msg),
            makeCondition('ChildChannelReady', 'True', 'ChildReady',
              `RealtimeChannel "${childName}" is Ready`),
            makeCondition('InfraProvisioned', 'False', 'S3ProvisionFailed', msg),
          ],
          resources: {
            realtimeChannelRef: { name: childName, namespace },
          },
        });
        return;
      }
    }

    // Step 5: Resolve bundle (for schemaFingerprint).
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
            ...(snapshotTable ? { snapshotTable } : {}),
            ...(snapshotBucket ? { snapshotBucket } : {}),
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
          ...(snapshotTable ? { snapshotTable } : {}),
          ...(snapshotBucket ? { snapshotBucket } : {}),
        },
      });
      return;
    }

    // Step 6: Publish to ControlPlane.
    const cpKey = `${KIND}/${namespace}/${name}`;
    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        channel: cr.spec.channel,
        permissions: cr.spec.permissions,
        snapshotStore: cr.spec.snapshotStore,
        awareness: cr.spec.awareness,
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
            snapshotTable ? 'DdbTableReady' : snapshotBucket ? 'S3BucketReady' : 'NoStore',
            snapshotTable
              ? `Table ${snapshotTable} ready`
              : snapshotBucket
                ? `Bucket ${snapshotBucket} ready`
                : 'No snapshot store configured'),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
          makeCondition('ControlPlanePublished', 'False', 'PublishFailed', msg),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
          ...(snapshotTable ? { snapshotTable } : {}),
          ...(snapshotBucket ? { snapshotBucket } : {}),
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
          'CollaborativeDocument provisioned; child RealtimeChannel Ready'),
        makeCondition('ChildChannelReady', 'True', 'ChildReady',
          `RealtimeChannel "${childName}" is Ready`),
        makeCondition('InfraProvisioned', 'True',
          snapshotTable ? 'DdbTableReady' : snapshotBucket ? 'S3BucketReady' : 'NoStore',
          snapshotTable
            ? `DDB snapshot table "${snapshotTable}" ready`
            : snapshotBucket
              ? `S3 snapshot bucket "${snapshotBucket}" ready`
              : 'No snapshot store configured'),
        makeCondition('BundleResolved', 'True', 'BundleResolved',
          `Fingerprint: ${schemaFingerprint}`),
        makeCondition('ControlPlanePublished', 'True', 'Published',
          `Manifest published for CollaborativeDocument "${name}"`),
      ],
      resources: {
        realtimeChannelRef: { name: childName, namespace },
        ...(snapshotTable ? { snapshotTable } : {}),
        ...(snapshotBucket ? { snapshotBucket } : {}),
        schemaFingerprint,
      },
    });
  }

  private async patchStatus(
    cr: CollaborativeDocumentCR,
    status: CollaborativeDocumentStatus,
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
        controller: 'collaborative-document',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
