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

function makeCRNoFinalizer(overrides: Partial<FileUploadEndpointCR['spec']> = {}): FileUploadEndpointCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'FileUploadEndpoint',
    metadata: {
      name: 'user-avatars',
      namespace: 'my-app',
      uid: 'uid-fue-1',
      generation: 1,
    },
    spec: {
      name: 'user-avatars',
      eventBundle: 'file-upload@1.0.0',
      storage: {
        backend: 's3',
        bucketName: 'my-app-user-avatars',
        region: 'us-east-1',
      },
      presignedUrl: {
        expiresSec: 3600,
        maxSizeBytes: 5_000_000,
        allowedContentTypes: ['image/jpeg', 'image/png'],
      },
      permissions: {
        uploaders: ['role:member'],
        downloaders: ['role:member', 'role:guest'],
      },
      ...overrides,
    },
  };
}

function makeCR(overrides: Partial<FileUploadEndpointCR['spec']> = {}): FileUploadEndpointCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'user-avatars',
      namespace: 'my-app',
      uid: 'uid-fue-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'file-upload',
    version: '1.0.0',
    fingerprint: 'fp-fue-xyz789',
    schemaUrls: [],
    declaredEvents: [],
    ...overrides,
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeBundleResolver(bundle: FeatureBundle | null = makeBundle()): BundleResolver {
  return {
    resolveBundle: jest.fn<() => Promise<FeatureBundle | null>>().mockResolvedValue(bundle),
    getFingerprint: jest.fn<() => Promise<string | null>>().mockResolvedValue(bundle?.fingerprint ?? null),
    clearCache: jest.fn(),
  } as unknown as BundleResolver;
}

function makeControlPlaneClient(failPublish = false): ControlPlaneClient {
  const publishFn = failPublish
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('Redis unavailable'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    publish: publishFn,
    unpublish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

/**
 * Build a fake InfraProvisioner with optional ensureS3Bucket / deleteS3Bucket stubs.
 * The reconciler duck-types these methods, so we add them directly to the mock object.
 */
function makeInfraProvisioner(opts: {
  failEnsureS3Bucket?: boolean;
  failDeleteS3Bucket?: boolean;
} = {}): InfraProvisioner & {
  ensureS3Bucket: ReturnType<typeof jest.fn>;
  deleteS3Bucket: ReturnType<typeof jest.fn>;
} {
  const ensureS3BucketFn = opts.failEnsureS3Bucket
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('S3 CreateBucket denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

  const deleteS3BucketFn = opts.failDeleteS3Bucket
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('S3 DeleteBucket denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);

  return {
    ensureDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureS3Bucket: ensureS3BucketFn,
    deleteS3Bucket: deleteS3BucketFn,
  } as unknown as InfraProvisioner & {
    ensureS3Bucket: ReturnType<typeof jest.fn>;
    deleteS3Bucket: ReturnType<typeof jest.fn>;
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function lastStatus(applier: InMemoryObjectApplier): FileUploadEndpointCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) => o.kind === 'FileUploadEndpoint' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as { status: FileUploadEndpointCR['status'] }).status;
}

function conditionStatus(status: FileUploadEndpointCR['status'], type: string): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(status: FileUploadEndpointCR['status'], type: string): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.reason;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('FileUploadEndpointReconciler', () => {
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

  // ── Happy path (S3) ────────────────────────────────────────────────────────

  test('happy path (S3): phase=Ready, bucket provisioned, config published to ControlPlane', async () => {
    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(conditionStatus(status, 'StorageProvisioned')).toBe('True');
    expect(conditionStatus(status, 'ControlPlanePublished')).toBe('True');

    // Bucket provisioned with the spec-provided name.
    expect(infra.ensureS3Bucket).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-app-user-avatars' }),
    );

    // Config published to ControlPlane.
    expect(cp.publish).toHaveBeenCalledWith(
      'FileUploadEndpoint/my-app/user-avatars',
      expect.objectContaining({
        kind: 'FileUploadEndpoint',
        namespace: 'my-app',
        name: 'user-avatars',
        schemaFingerprint: 'fp-fue-xyz789',
        spec: expect.objectContaining({
          storage: expect.objectContaining({ bucketName: 'my-app-user-avatars' }),
        }),
      }),
    );

    expect(status?.resources?.bucketName).toBe('my-app-user-avatars');
    expect(status?.resources?.schemaFingerprint).toBe('fp-fue-xyz789');
  });

  // ── Scan enabled → quarantine bucket ──────────────────────────────────────

  test('scan enabled: quarantine bucket also provisioned', async () => {
    const cr = makeCR({
      scan: { enabled: true, quarantineBucketName: 'my-app-quarantine' },
    });
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');

    // Both buckets provisioned.
    expect(infra.ensureS3Bucket).toHaveBeenCalledTimes(2);
    expect(infra.ensureS3Bucket).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-app-user-avatars' }),
    );
    expect(infra.ensureS3Bucket).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-app-quarantine' }),
    );

    // Published spec includes quarantine bucket name.
    expect(cp.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        spec: expect.objectContaining({
          storage: expect.objectContaining({ quarantineBucketName: 'my-app-quarantine' }),
        }),
      }),
    );
  });

  // ── Bundle not found ───────────────────────────────────────────────────────

  test('bundle not found: phase=Failed, BundleNotFound condition, bucket NOT provisioned', async () => {
    bundleResolver = makeBundleResolver(null);
    reconciler = new FileUploadEndpointReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('BundleNotFound');
    expect(infra.ensureS3Bucket).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── Cascade delete with retain=true ───────────────────────────────────────

  test('cascade delete with retain=true: unpublishes, finalizer removed, buckets preserved', async () => {
    const cr: FileUploadEndpointCR = {
      ...makeCR({ persistence: { retainOnDelete: true } }),
      metadata: {
        name: 'user-avatars',
        namespace: 'my-app',
        uid: 'uid-fue-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { bucketName: 'my-app-user-avatars' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('FileUploadEndpoint/my-app/user-avatars');
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'FileUploadEndpoint' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(result.requeue).toBe(false);
  });

  // ── Cascade delete with retain=false ──────────────────────────────────────

  test('cascade delete with retain=false: unpublishes and deletes bucket', async () => {
    const cr: FileUploadEndpointCR = {
      ...makeCR({ persistence: { retainOnDelete: false } }),
      metadata: {
        name: 'user-avatars',
        namespace: 'my-app',
        uid: 'uid-fue-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { bucketName: 'my-app-user-avatars' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('FileUploadEndpoint/my-app/user-avatars');
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('my-app-user-avatars');
    expect(result.requeue).toBe(false);
  });
});
