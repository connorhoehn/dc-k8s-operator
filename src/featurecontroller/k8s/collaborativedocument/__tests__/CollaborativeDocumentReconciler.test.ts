import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { CollaborativeDocumentReconciler } from '../CollaborativeDocumentReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { CollaborativeDocumentCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

/** CR without finalizer — used for finalizer-add tests. */
function makeCRNoFinalizer(overrides: Partial<CollaborativeDocumentCR['spec']> = {}): CollaborativeDocumentCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'CollaborativeDocument',
    metadata: {
      name: 'product-roadmap',
      namespace: 'docs-app',
      uid: 'uid-collab-doc-1',
      generation: 1,
    },
    spec: {
      channel: 'docs:product-roadmap',
      eventBundle: 'crdt-document@1.0.0',
      snapshotStore: {
        backend: 'ddb',
        tableName: 'collab-snapshots',
        retainOnDelete: true,
      },
      permissions: {
        editors: ['role:editor'],
        viewers: ['role:viewer'],
      },
      ...overrides,
    },
  };
}

/** CR with finalizer already set — used for normal-reconcile and deletion tests. */
function makeCR(overrides: Partial<CollaborativeDocumentCR['spec']> = {}): CollaborativeDocumentCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'product-roadmap',
      namespace: 'docs-app',
      uid: 'uid-collab-doc-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'crdt-document',
    version: '1.0.0',
    fingerprint: 'fp-crdt-abc123',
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
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('ConfigMap quota exceeded'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    publish: publishFn,
    unpublish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

function makeInfraProvisioner(opts: {
  failDdb?: boolean;
  failS3?: boolean;
} = {}): InfraProvisioner {
  const ensureDdbFn = opts.failDdb
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('DDB CreateTable denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const ensureS3Fn = opts.failS3
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('S3 CreateBucket denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    ensureDdbTable: ensureDdbFn,
    ensureS3Bucket: ensureS3Fn,
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteS3Bucket: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as InfraProvisioner;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function lastStatus(applier: InMemoryObjectApplier): CollaborativeDocumentCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) =>
      o.kind === 'CollaborativeDocument' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as {
    status: CollaborativeDocumentCR['status'];
  }).status;
}

function conditionStatus(
  status: CollaborativeDocumentCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(
  status: CollaborativeDocumentCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.reason;
}

/** Seed a Ready child RealtimeChannel into the applier's store. */
function seedReadyChannel(applier: InMemoryObjectApplier, name: string, namespace: string): void {
  applier.seed({
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'RealtimeChannel',
    metadata: { name, namespace },
    spec: {
      channelName: 'docs:product-roadmap',
      eventBundle: 'crdt-document@1.0.0',
      permissions: { publishers: ['role:editor'], subscribers: ['role:viewer'] },
    },
    status: { phase: 'Ready' },
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('CollaborativeDocumentReconciler', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let infra: InfraProvisioner;
  let reconciler: CollaborativeDocumentReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    infra = makeInfraProvisioner();
    reconciler = new CollaborativeDocumentReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
  });

  // ── Finalizer — first reconcile ───────────────────────────────────────────

  test('first reconcile (no finalizer): adds finalizer and returns without doing normal reconcile work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'CollaborativeDocument' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();

    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(infra.ensureS3Bucket).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // ── Happy path — DDB backend ──────────────────────────────────────────────

  test('happy path (ddb): phase Ready, snapshotTable provisioned, ControlPlane published', async () => {
    seedReadyChannel(applier, 'product-roadmap-channel', 'docs-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(conditionStatus(status, 'InfraProvisioned')).toBe('True');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('DdbTableReady');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(conditionStatus(status, 'ControlPlanePublished')).toBe('True');
    expect(status?.resources?.snapshotTable).toBe('collab-snapshots');
    expect(status?.resources?.snapshotBucket).toBeUndefined();
    expect(status?.resources?.realtimeChannelRef).toEqual({
      name: 'product-roadmap-channel',
      namespace: 'docs-app',
    });
    expect(status?.resources?.schemaFingerprint).toBe('fp-crdt-abc123');

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'collab-snapshots',
        partitionKey: 'docId',
        sortKey: 'timestamp',
      }),
    );

    expect(cp.publish).toHaveBeenCalledWith(
      'CollaborativeDocument/docs-app/product-roadmap',
      expect.objectContaining({
        kind: 'CollaborativeDocument',
        namespace: 'docs-app',
        name: 'product-roadmap',
        schemaFingerprint: 'fp-crdt-abc123',
        spec: expect.objectContaining({ childRealtimeChannel: 'product-roadmap-channel' }),
      }),
    );
  });

  // ── Happy path — S3 backend ───────────────────────────────────────────────

  test('happy path (s3): snapshotBucket provisioned, ControlPlane published', async () => {
    seedReadyChannel(applier, 'product-roadmap-channel', 'docs-app');
    const cr = makeCR({
      snapshotStore: {
        backend: 's3',
        bucketName: 'my-crdt-snapshots',
        retainOnDelete: true,
      },
    });
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('S3BucketReady');
    expect(status?.resources?.snapshotBucket).toBe('my-crdt-snapshots');
    expect(status?.resources?.snapshotTable).toBeUndefined();

    expect(infra.ensureS3Bucket).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-crdt-snapshots' }),
    );
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(cp.publish).toHaveBeenCalled();
  });

  // ── WaitingForChannel ──────────────────────────────────────────────────────

  test('child channel not Ready: phase WaitingForChannel, infra not called', async () => {
    applier.seed({
      apiVersion: 'platform.connorhoehn.dev/v1alpha1',
      kind: 'RealtimeChannel',
      metadata: { name: 'product-roadmap-channel', namespace: 'docs-app' },
      spec: { channelName: 'docs:product-roadmap', eventBundle: 'crdt-document@1.0.0', permissions: {} },
      status: { phase: 'Provisioning' },
    });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('WaitingForChannel');
    expect(conditionStatus(status, 'Ready')).toBe('False');
    expect(conditionReason(status, 'Ready')).toBe('WaitingForChannel');
    expect(conditionReason(status, 'ChildChannelReady')).toBe('NotYetReady');
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(infra.ensureS3Bucket).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── Bundle not found ──────────────────────────────────────────────────────

  test('bundle not found: phase Failed with BundleNotFound condition', async () => {
    seedReadyChannel(applier, 'product-roadmap-channel', 'docs-app');
    bundleResolver = makeBundleResolver(null);
    reconciler = new CollaborativeDocumentReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('BundleNotFound');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── DDB provisioning failure ──────────────────────────────────────────────

  test('DDB provision failure: phase Failed, InfraProvisionFailed, ChildChannelReady still True', async () => {
    seedReadyChannel(applier, 'product-roadmap-channel', 'docs-app');
    infra = makeInfraProvisioner({ failDdb: true });
    reconciler = new CollaborativeDocumentReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('InfraProvisionFailed');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('DdbProvisionFailed');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── Cascade delete — retain=true ──────────────────────────────────────────

  test('deletion with retainOnDelete=true: unpublishes, table preserved, finalizer removed', async () => {
    const cr: CollaborativeDocumentCR = {
      ...makeCR(),
      metadata: {
        name: 'product-roadmap',
        namespace: 'docs-app',
        uid: 'uid-collab-doc-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { snapshotTable: 'collab-snapshots' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith(
      'CollaborativeDocument/docs-app/product-roadmap',
    );
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'CollaborativeDocument' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(result.requeue).toBe(false);
  });

  // ── Cascade delete — retain=false (DDB) ───────────────────────────────────

  test('deletion with retainOnDelete=false (ddb): unpublishes and deletes DDB table', async () => {
    const cr: CollaborativeDocumentCR = {
      ...makeCR({ snapshotStore: { backend: 'ddb', tableName: 'collab-snapshots', retainOnDelete: false } }),
      metadata: {
        name: 'product-roadmap',
        namespace: 'docs-app',
        uid: 'uid-collab-doc-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { snapshotTable: 'collab-snapshots' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith(
      'CollaborativeDocument/docs-app/product-roadmap',
    );
    expect(infra.deleteDdbTable).toHaveBeenCalledWith('collab-snapshots');
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // ── Cascade delete — retain=false (S3) ───────────────────────────────────

  test('deletion with retainOnDelete=false (s3): unpublishes and deletes S3 bucket', async () => {
    const cr: CollaborativeDocumentCR = {
      ...makeCR({
        snapshotStore: { backend: 's3', bucketName: 'my-crdt-snapshots', retainOnDelete: false },
      }),
      metadata: {
        name: 'product-roadmap',
        namespace: 'docs-app',
        uid: 'uid-collab-doc-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { snapshotBucket: 'my-crdt-snapshots' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith(
      'CollaborativeDocument/docs-app/product-roadmap',
    );
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('my-crdt-snapshots');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // ── Deletion error → requeue ──────────────────────────────────────────────

  test('deletion error: finalizer not removed, requeue scheduled after 30s', async () => {
    (infra.deleteDdbTable as ReturnType<typeof jest.fn>).mockRejectedValueOnce(
      new Error('DDB delete denied'),
    );

    const cr: CollaborativeDocumentCR = {
      ...makeCR({ snapshotStore: { backend: 'ddb', tableName: 'collab-snapshots', retainOnDelete: false } }),
      metadata: {
        name: 'product-roadmap',
        namespace: 'docs-app',
        uid: 'uid-collab-doc-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { snapshotTable: 'collab-snapshots' } },
    };

    const result = await reconciler.reconcile(cr);

    const finalizerRemoved = applier.applied.some(
      (o: K8sObject) =>
        o.kind === 'CollaborativeDocument' &&
        Array.isArray(o.metadata.finalizers) &&
        !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
    );
    expect(finalizerRemoved).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });

  // ── First status patch is Provisioning ────────────────────────────────────

  test('first status patch is Provisioning before any async work', async () => {
    seedReadyChannel(applier, 'product-roadmap-channel', 'docs-app');
    await reconciler.reconcile(makeCR());

    const patches = applier.applied.filter(
      (o: K8sObject) =>
        o.kind === 'CollaborativeDocument' &&
        (o as unknown as { status?: unknown }).status,
    );
    const firstPhase = (patches[0] as unknown as {
      status: CollaborativeDocumentCR['status'];
    }).status?.phase;
    expect(firstPhase).toBe('Provisioning');
  });

  // ── DDB table name default ────────────────────────────────────────────────

  test('DDB table name defaults to collab-doc-{namespace}-{name} when not specified', async () => {
    seedReadyChannel(applier, 'product-roadmap-channel', 'docs-app');
    const cr = makeCR({
      snapshotStore: { backend: 'ddb', retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'collab-doc-docs-app-product-roadmap' }),
    );
  });
});
