// src/featurecontroller/k8s/fileuploadendpoint/__tests__/finalizer-audit.test.ts
//
// Finalizer audit for FileUploadEndpointReconciler (Phase 3 audit pass).
// Verifies:
//   - Finalizer added on first reconcile; normal work skipped.
//   - retain=false: main bucket deleted; finalizer removed.
//   - retain=false + scan.enabled: BOTH main and quarantine buckets deleted.
//   - retain=true: no bucket deletion; finalizer still removed.
//   - InfraProvisioner.deleteS3Bucket throws: finalizer NOT removed; requeue after 30s.
//   - ControlPlane.unpublish always called on deletion.

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { FileUploadEndpointReconciler } from '../FileUploadEndpointReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { FileUploadEndpointCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

function makeCRNoFinalizer(): FileUploadEndpointCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'FileUploadEndpoint',
    metadata: {
      name: 'audit-uploads',
      namespace: 'audit-ns',
      uid: 'uid-audit-fue-1',
      generation: 1,
    },
    spec: {
      name: 'audit-uploads',
      eventBundle: 'file-upload@1.0.0',
      storage: { backend: 's3', bucketName: 'audit-bucket', region: 'us-east-1' },
      presignedUrl: { expiresSec: 3600 },
      permissions: { uploaders: ['role:member'] },
    },
  };
}

function makeDeletingCR(opts: {
  retainOnDelete: boolean;
  scanEnabled?: boolean;
  quarantineBucketName?: string;
  bucketNameInStatus?: string;
}): FileUploadEndpointCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'FileUploadEndpoint',
    metadata: {
      name: 'audit-uploads',
      namespace: 'audit-ns',
      uid: 'uid-audit-fue-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
      deletionTimestamp: '2026-05-22T10:00:00Z',
    },
    spec: {
      name: 'audit-uploads',
      eventBundle: 'file-upload@1.0.0',
      storage: { backend: 's3', bucketName: 'audit-bucket', region: 'us-east-1' },
      presignedUrl: { expiresSec: 3600 },
      permissions: { uploaders: ['role:member'] },
      persistence: { retainOnDelete: opts.retainOnDelete },
      ...(opts.scanEnabled
        ? {
            scan: {
              enabled: true,
              ...(opts.quarantineBucketName
                ? { quarantineBucketName: opts.quarantineBucketName }
                : {}),
            },
          }
        : {}),
    },
    status: {
      resources: {
        bucketName: opts.bucketNameInStatus ?? 'audit-bucket',
      },
    },
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeBundleResolver(): BundleResolver {
  const bundle: FeatureBundle = {
    name: 'file-upload',
    version: '1.0.0',
    fingerprint: 'fp-audit-fue',
    schemaUrls: [],
    declaredEvents: [],
  };
  return {
    resolveBundle: jest.fn<() => Promise<FeatureBundle | null>>().mockResolvedValue(bundle),
    getFingerprint: jest.fn<() => Promise<string | null>>().mockResolvedValue(bundle.fingerprint),
    clearCache: jest.fn(),
  } as unknown as BundleResolver;
}

function makeControlPlaneClient(): ControlPlaneClient {
  return {
    publish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    unpublish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

/**
 * The reconciler calls deleteS3Bucket via a duck-typed stub that checks for the method
 * at runtime. Build a fake InfraProvisioner that exposes deleteS3Bucket directly.
 */
function makeInfraProvisioner(opts: { failDeleteS3Bucket?: boolean } = {}): InfraProvisioner & {
  ensureS3Bucket: ReturnType<typeof jest.fn>;
  deleteS3Bucket: ReturnType<typeof jest.fn>;
} {
  const deleteS3BucketFn = opts.failDeleteS3Bucket
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('S3 DeleteBucket denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

  return {
    ensureDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureS3Bucket: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteS3Bucket: deleteS3BucketFn,
  } as unknown as InfraProvisioner & {
    ensureS3Bucket: ReturnType<typeof jest.fn>;
    deleteS3Bucket: ReturnType<typeof jest.fn>;
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function finalizerRemoved(applier: InMemoryObjectApplier): boolean {
  return applier.applied.some(
    (o: K8sObject) =>
      o.kind === 'FileUploadEndpoint' &&
      Array.isArray(o.metadata.finalizers) &&
      !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('FileUploadEndpointReconciler — finalizer audit', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let infra: ReturnType<typeof makeInfraProvisioner>;
  let reconciler: FileUploadEndpointReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    infra = makeInfraProvisioner();
    reconciler = new FileUploadEndpointReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
  });

  // 1. Finalizer add on first reconcile
  test('first reconcile: FEATURE_FINALIZER added; no bundle resolution or bucket work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const patch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'FileUploadEndpoint' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(patch).toBeDefined();
    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(infra.ensureS3Bucket).not.toHaveBeenCalled();
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // 2. retain=false: main bucket deleted; finalizer removed
  test('retain=false: ControlPlane unpublished; main bucket deleted; finalizer removed', async () => {
    const cr = makeDeletingCR({ retainOnDelete: false, bucketNameInStatus: 'audit-bucket' });
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('FileUploadEndpoint/audit-ns/audit-uploads');
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('audit-bucket');
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 3. retain=false + scan.enabled: BOTH main and quarantine buckets deleted
  test('retain=false + scan.enabled: main bucket AND quarantine bucket deleted', async () => {
    const cr = makeDeletingCR({
      retainOnDelete: false,
      scanEnabled: true,
      quarantineBucketName: 'audit-quarantine',
      bucketNameInStatus: 'audit-bucket',
    });
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('FileUploadEndpoint/audit-ns/audit-uploads');
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('audit-bucket');
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('audit-quarantine');
    expect(infra.deleteS3Bucket).toHaveBeenCalledTimes(2);
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 4. retain=false + scan.enabled, quarantine name derived from spec when not explicit
  test('retain=false + scan.enabled (no explicit quarantine name): derived quarantine name deleted', async () => {
    const cr = makeDeletingCR({
      retainOnDelete: false,
      scanEnabled: true,
      // quarantineBucketName omitted → derived as fileupload-quarantine-{ns}-{name}
      bucketNameInStatus: 'audit-bucket',
    });
    const result = await reconciler.reconcile(cr);

    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('audit-bucket');
    // Derived quarantine name: fileupload-quarantine-audit-ns-audit-uploads
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith(
      'fileupload-quarantine-audit-ns-audit-uploads',
    );
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 5. retain=true: no bucket deletion; finalizer still removed
  test('retain=true: ControlPlane unpublished; NO bucket deleted; finalizer removed', async () => {
    const cr = makeDeletingCR({ retainOnDelete: true });
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('FileUploadEndpoint/audit-ns/audit-uploads');
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 6. InfraProvisioner.deleteS3Bucket throws: finalizer NOT removed; requeue after 30s
  test('deleteS3Bucket throws: finalizer kept; requeue after 30s', async () => {
    infra = makeInfraProvisioner({ failDeleteS3Bucket: true });
    reconciler = new FileUploadEndpointReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
    const cr = makeDeletingCR({ retainOnDelete: false, bucketNameInStatus: 'audit-bucket' });
    const result = await reconciler.reconcile(cr);

    expect(finalizerRemoved(applier)).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });

  // 7. ControlPlane.unpublish always called regardless of retain
  test('ControlPlane.unpublish always called on deletion regardless of retainOnDelete', async () => {
    const cr = makeDeletingCR({ retainOnDelete: true });
    await reconciler.reconcile(cr);
    expect(cp.unpublish).toHaveBeenCalledTimes(1);
    expect(cp.unpublish).toHaveBeenCalledWith('FileUploadEndpoint/audit-ns/audit-uploads');
  });
});
