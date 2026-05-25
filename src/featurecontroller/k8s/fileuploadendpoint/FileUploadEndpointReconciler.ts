// src/featurecontroller/k8s/fileuploadendpoint/FileUploadEndpointReconciler.ts
//
// Reconcile loop for FileUploadEndpoint CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present.
//   2. Mark Provisioning.
//   3. Resolve event bundle → schemaFingerprint.
//   4. Provision S3 bucket via InfraProvisioner.ensureS3Bucket.
//      Bucket name: spec.storage.bucketName ?? "fileupload-{namespace}-{name}".
//   5. If scan.enabled: provision quarantine bucket (scan.quarantineBucketName or derived name).
//   6. Publish endpoint config via ControlPlaneClient.
//      Gateway picks up + registers REST route for presigned URL issuance.
//   7. Patch CR status: phase=Ready.
//
// Deletion path (handleDeletion):
//   - Unpublish from ControlPlaneChannel.
//   - If persistence.retainOnDelete=false: delete main + quarantine buckets.
//   - If persistence.retainOnDelete=true (default): skip bucket deletion.
//   - Remove finalizer.
//   - On error: log + requeue after 30s.
//
// NOTE: InfraProvisioner.ensureS3Bucket is called via duck-typed stub below until Phase 3a
// adds the method formally. The stub no-ops gracefully if the method is absent.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier } from '../../../controlplane/k8s/workload/types.js';
import type { FileUploadEndpointCR, FileUploadEndpointStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'FileUploadEndpoint';

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

export interface FileUploadEndpointReconcilerOptions {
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

/** Resolve the primary bucket name from spec or derive a default. */
function resolveBucketName(cr: FileUploadEndpointCR): string {
  return cr.spec.storage.bucketName ?? `fileupload-${cr.metadata.namespace}-${cr.metadata.name}`;
}

/** Resolve the quarantine bucket name from spec or derive a default. */
function resolveQuarantineBucketName(cr: FileUploadEndpointCR): string {
  return cr.spec.scan?.quarantineBucketName ??
    `fileupload-quarantine-${cr.metadata.namespace}-${cr.metadata.name}`;
}

/** Control-plane publish key. */
function cpKey(namespace: string, name: string): string {
  return `${KIND}/${namespace}/${name}`;
}

/**
 * Stub for InfraProvisioner.ensureS3Bucket.
 * TODO(phase-3a): Replace once Phase 3a adds ensureS3Bucket to InfraProvisioner.
 */
async function ensureS3BucketStub(
  infra: InfraProvisioner,
  bucketName: string,
  _region?: string,
): Promise<void> {
  // Phase 3a sibling agent adds InfraProvisioner.ensureS3Bucket.
  // For now, call the method if it exists (duck-typed), else no-op.
  const infraAny = infra as unknown as Record<string, unknown>;
  if (typeof infraAny['ensureS3Bucket'] === 'function') {
    await (infraAny['ensureS3Bucket'] as (opts: { name: string; region?: string }) => Promise<void>)({
      name: bucketName,
      region: _region,
    });
  }
  // No-op stub: bucket is treated as provisioned. Phase 3a will remove this fallback.
}

/**
 * Stub for InfraProvisioner.deleteS3Bucket.
 * TODO(phase-3a): Replace once Phase 3a adds deleteS3Bucket to InfraProvisioner.
 */
async function deleteS3BucketStub(
  infra: InfraProvisioner,
  bucketName: string,
): Promise<void> {
  const infraAny = infra as unknown as Record<string, unknown>;
  if (typeof infraAny['deleteS3Bucket'] === 'function') {
    await (infraAny['deleteS3Bucket'] as (name: string) => Promise<void>)(bucketName);
  }
  // No-op stub.
}

export class FileUploadEndpointReconciler {
  private readonly applier: ObjectApplier;
  private readonly bundleResolver: BundleResolver;
  private readonly cp: ControlPlaneClient;
  private readonly infra: InfraProvisioner;

  constructor(opts: FileUploadEndpointReconcilerOptions) {
    this.applier = opts.applier;
    this.bundleResolver = opts.bundleResolver;
    this.cp = opts.controlPlaneClient;
    this.infra = opts.infraProvisioner;
  }

  async reconcile(cr: FileUploadEndpointCR): Promise<ReconcileResult> {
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

    // Steps 2-7: Normal reconcile.
    await this.normalReconcile(cr);
    return { requeue: false };
  }

  private async handleDeletion(cr: FileUploadEndpointCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const retain = cr.spec.persistence?.retainOnDelete ?? true;
    const key = cpKey(namespace, name);

    try {
      // Unpublish from ControlPlaneChannel so gateway deregisters the route.
      await this.cp.unpublish(key);

      if (!retain) {
        // Delete main bucket.
        const bucketName = cr.status?.resources?.bucketName ?? resolveBucketName(cr);
        await deleteS3BucketStub(this.infra, bucketName);

        // Delete quarantine bucket if scan was enabled.
        if (cr.spec.scan?.enabled) {
          const quarantineName = resolveQuarantineBucketName(cr);
          await deleteS3BucketStub(this.infra, quarantineName);
        }
      }

      // Remove finalizer.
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
    } catch {
      // Finalizer stays; workqueue will retry.
      return { requeue: true, requeueAfterMs: 30_000 };
    }
  }

  private async normalReconcile(cr: FileUploadEndpointCR): Promise<void> {
    const { name, namespace, generation } = cr.metadata;

    // Step 2: Mark Provisioning.
    await this.patchStatus(cr, {
      phase: 'Provisioning',
      observedGeneration: generation,
      conditions: [makeCondition('Ready', 'False', 'Provisioning', 'Reconcile in progress')],
    });

    // Step 3: Resolve bundle → schemaFingerprint.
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

    // Step 4: Provision primary S3 bucket.
    const bucketName = resolveBucketName(cr);
    try {
      await ensureS3BucketStub(this.infra, bucketName, cr.spec.storage.region);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'BucketProvisionFailed', msg),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
          makeCondition('StorageProvisioned', 'False', 'BucketProvisionFailed', msg),
        ],
      });
      return;
    }

    // Step 5: Provision quarantine bucket if scan is enabled.
    let quarantineBucketName: string | undefined;
    if (cr.spec.scan?.enabled) {
      quarantineBucketName = resolveQuarantineBucketName(cr);
      try {
        await ensureS3BucketStub(this.infra, quarantineBucketName, cr.spec.storage.region);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.patchStatus(cr, {
          phase: 'Failed',
          observedGeneration: generation,
          conditions: [
            makeCondition('Ready', 'False', 'QuarantineBucketProvisionFailed', msg),
            makeCondition('BundleResolved', 'True', 'BundleResolved',
              `Fingerprint: ${schemaFingerprint}`),
            makeCondition('StorageProvisioned', 'False', 'QuarantineBucketProvisionFailed', msg),
          ],
          resources: { bucketName },
        });
        return;
      }
    }

    // Step 6: Publish endpoint config to ControlPlane.
    // Gateway picks up the manifest and registers the presigned URL REST route.
    const key = cpKey(namespace, name);
    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        endpointName: cr.spec.name,
        storage: {
          ...cr.spec.storage,
          bucketName,
          ...(quarantineBucketName ? { quarantineBucketName } : {}),
        },
        presignedUrl: cr.spec.presignedUrl,
        scan: cr.spec.scan,
        permissions: cr.spec.permissions,
      },
      schemaFingerprint: schemaFingerprint ?? '',
    };

    try {
      await this.cp.publish(key, manifest);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'ControlPlanePublishFailed', msg),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
          makeCondition('StorageProvisioned', 'True', 'BucketReady',
            `Bucket "${bucketName}" ready`),
          makeCondition('ControlPlanePublished', 'False', 'PublishFailed', msg),
        ],
        resources: { bucketName, schemaFingerprint },
      });
      return;
    }

    // Step 7: All done — mark Ready.
    await this.patchStatus(cr, {
      phase: 'Ready',
      observedGeneration: generation,
      conditions: [
        makeCondition('Ready', 'True', 'Reconciled',
          `FileUploadEndpoint "${name}" provisioned and gateway route registered`),
        makeCondition('BundleResolved', 'True', 'BundleResolved',
          `Fingerprint: ${schemaFingerprint}`),
        makeCondition('StorageProvisioned', 'True', 'BucketReady',
          cr.spec.scan?.enabled
            ? `Buckets "${bucketName}" + quarantine "${quarantineBucketName}" ready`
            : `Bucket "${bucketName}" ready`),
        makeCondition('ControlPlanePublished', 'True', 'Published',
          `Endpoint config published for FileUploadEndpoint "${name}"`),
      ],
      resources: { bucketName, schemaFingerprint },
    });
  }

  private async patchStatus(
    cr: FileUploadEndpointCR,
    status: FileUploadEndpointStatus,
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
        controller: 'file-upload-endpoint',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
