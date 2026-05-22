// src/featurecontroller/k8s/collaborativedocument/__tests__/finalizer-audit.test.ts
//
// Finalizer audit for CollaborativeDocumentReconciler (Phase 3 audit pass).
// Verifies:
//   - Finalizer added on first reconcile; normal work skipped.
//   - retain=false + ddb: deleteDdbTable called; finalizer removed.
//   - retain=false + s3: deleteS3Bucket called; finalizer removed.
//   - retain=true: no backend deletion; finalizer still removed.
//   - InfraProvisioner throws → finalizer NOT removed, requeue after 30s.
//   - ControlPlane.unpublish always called on deletion (regardless of retain).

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

function makeCRNoFinalizer(): CollaborativeDocumentCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'CollaborativeDocument',
    metadata: {
      name: 'audit-doc',
      namespace: 'audit-ns',
      uid: 'uid-audit-collab-1',
      generation: 1,
    },
    spec: {
      channel: 'docs:audit-doc',
      eventBundle: 'crdt-document@1.0.0',
      snapshotStore: { backend: 'ddb', tableName: 'audit-snapshots', retainOnDelete: true },
      permissions: { editors: ['role:editor'], viewers: [] },
    },
  };
}

function makeDeletingCR(
  retainOnDelete: boolean,
  backend: 'ddb' | 's3',
): CollaborativeDocumentCR {
  const snapshotStore =
    backend === 'ddb'
      ? { backend: 'ddb' as const, tableName: 'audit-snapshots', retainOnDelete }
      : { backend: 's3' as const, bucketName: 'audit-bucket', retainOnDelete };
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'CollaborativeDocument',
    metadata: {
      name: 'audit-doc',
      namespace: 'audit-ns',
      uid: 'uid-audit-collab-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
      deletionTimestamp: '2026-05-22T10:00:00Z',
    },
    spec: {
      channel: 'docs:audit-doc',
      eventBundle: 'crdt-document@1.0.0',
      snapshotStore,
      permissions: { editors: ['role:editor'], viewers: [] },
    },
    status: {
      resources: {
        snapshotTable: backend === 'ddb' ? 'audit-snapshots' : undefined,
        snapshotBucket: backend === 's3' ? 'audit-bucket' : undefined,
      },
    },
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeBundleResolver(): BundleResolver {
  const bundle: FeatureBundle = {
    name: 'crdt-document',
    version: '1.0.0',
    fingerprint: 'fp-audit-abc',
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

function makeInfraProvisioner(opts: { failDdb?: boolean; failS3?: boolean } = {}): InfraProvisioner {
  return {
    ensureDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureS3Bucket: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: opts.failDdb
      ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('DDB DeleteTable denied'))
      : jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteS3Bucket: opts.failS3
      ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('S3 DeleteBucket denied'))
      : jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as InfraProvisioner;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function finalizerRemoved(applier: InMemoryObjectApplier): boolean {
  return applier.applied.some(
    (o: K8sObject) =>
      o.kind === 'CollaborativeDocument' &&
      Array.isArray(o.metadata.finalizers) &&
      !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('CollaborativeDocumentReconciler — finalizer audit', () => {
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

  // 1. Finalizer add on first reconcile
  test('first reconcile: FEATURE_FINALIZER added; no backend work performed', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const patch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'CollaborativeDocument' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(patch).toBeDefined();
    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(infra.ensureS3Bucket).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // 2. retain=false + ddb backend: deleteDdbTable called
  test('retain=false (ddb): ControlPlane unpublished; DDB table deleted; finalizer removed', async () => {
    const cr = makeDeletingCR(false, 'ddb');
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('CollaborativeDocument/audit-ns/audit-doc');
    expect(infra.deleteDdbTable).toHaveBeenCalledWith('audit-snapshots');
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 3. retain=false + s3 backend: deleteS3Bucket called
  test('retain=false (s3): ControlPlane unpublished; S3 bucket deleted; finalizer removed', async () => {
    const cr = makeDeletingCR(false, 's3');
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('CollaborativeDocument/audit-ns/audit-doc');
    expect(infra.deleteS3Bucket).toHaveBeenCalledWith('audit-bucket');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 4. retain=true: no backend deletion; unpublish still called; finalizer removed
  test('retain=true (ddb): ControlPlane unpublished; DDB table NOT deleted; finalizer removed', async () => {
    const cr = makeDeletingCR(true, 'ddb');
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('CollaborativeDocument/audit-ns/audit-doc');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(infra.deleteS3Bucket).not.toHaveBeenCalled();
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 5. InfraProvisioner throws: finalizer NOT removed; requeue after 30s
  test('InfraProvisioner.deleteDdbTable throws: finalizer kept; requeue after 30s', async () => {
    infra = makeInfraProvisioner({ failDdb: true });
    reconciler = new CollaborativeDocumentReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
    const cr = makeDeletingCR(false, 'ddb');
    const result = await reconciler.reconcile(cr);

    expect(finalizerRemoved(applier)).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });

  // 6. ControlPlane.unpublish always called — even when retain=true (no backend deletion)
  test('ControlPlane.unpublish always called regardless of retainOnDelete', async () => {
    const retainTrue = makeDeletingCR(true, 's3');
    await reconciler.reconcile(retainTrue);
    expect(cp.unpublish).toHaveBeenCalledTimes(1);
    expect(cp.unpublish).toHaveBeenCalledWith('CollaborativeDocument/audit-ns/audit-doc');
  });
});
