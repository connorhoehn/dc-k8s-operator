// src/featurecontroller/k8s/videohangout/__tests__/finalizer-audit.test.ts
//
// Finalizer audit for VideoHangoutReconciler (Phase 3 audit pass).
// VideoHangout has no backend resources to clean up on deletion —
// LVS sessions are external and are not owned by this CR.
//
// Verifies:
//   - Finalizer added on first reconcile; normal work skipped.
//   - On deletion: ControlPlane.unpublish called; finalizer removed; requeue=false.
//   - No infra delete methods are invoked (VideoHangout has no owned infra).
//   - ControlPlane.publish error during deletion → finalizer NOT removed; requeue after 30s.

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { VideoHangoutReconciler } from '../VideoHangoutReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { VideoHangoutCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

function makeCRNoFinalizer(): VideoHangoutCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'VideoHangout',
    metadata: {
      name: 'audit-hangout',
      namespace: 'audit-ns',
      uid: 'uid-audit-vh-1',
      generation: 1,
    },
    spec: {
      channel: 'video:audit-hangout',
      eventBundle: 'video-hangout@1.0.0',
      lvsConfig: {
        baseUrl: 'http://lvs.internal',
        sessionType: 'hangout',
        maxParticipants: 10,
      },
      permissions: {
        hosts: ['role:host'],
        participants: ['role:member'],
      },
    },
  };
}

function makeDeletingCR(): VideoHangoutCR {
  return {
    ...makeCRNoFinalizer(),
    metadata: {
      name: 'audit-hangout',
      namespace: 'audit-ns',
      uid: 'uid-audit-vh-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
      deletionTimestamp: '2026-05-22T10:00:00Z',
    },
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeBundleResolver(): BundleResolver {
  const bundle: FeatureBundle = {
    name: 'video-hangout',
    version: '1.0.0',
    fingerprint: 'fp-audit-vh',
    schemaUrls: [],
    declaredEvents: [],
  };
  return {
    resolveBundle: jest.fn<() => Promise<FeatureBundle | null>>().mockResolvedValue(bundle),
    getFingerprint: jest.fn<() => Promise<string | null>>().mockResolvedValue(bundle.fingerprint),
    clearCache: jest.fn(),
  } as unknown as BundleResolver;
}

function makeControlPlaneClient(failUnpublish = false): ControlPlaneClient {
  return {
    publish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    unpublish: failUnpublish
      ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('Redis unavailable'))
      : jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

function makeFetchFn(): (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }> {
  return jest.fn<() => Promise<{ ok: boolean; status: number }>>()
    .mockResolvedValue({ ok: true, status: 200 });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function finalizerRemoved(applier: InMemoryObjectApplier): boolean {
  return applier.applied.some(
    (o: K8sObject) =>
      o.kind === 'VideoHangout' &&
      Array.isArray(o.metadata.finalizers) &&
      !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('VideoHangoutReconciler — finalizer audit', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let fetchFn: ReturnType<typeof makeFetchFn>;
  let reconciler: VideoHangoutReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    fetchFn = makeFetchFn();
    reconciler = new VideoHangoutReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      fetchFn,
    });
  });

  // 1. Finalizer add on first reconcile
  test('first reconcile: FEATURE_FINALIZER added; no bundle resolution or LVS ping', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const patch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'VideoHangout' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(patch).toBeDefined();
    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // 2. Normal deletion: unpublish + finalizer removal; no backend infra delete
  test('deletion: ControlPlane unpublished; finalizer removed; no infra delete calls', async () => {
    const cr = makeDeletingCR();
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('VideoHangout/audit-ns/audit-hangout');
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);

    // VideoHangout owns no backend resources — verify no delete helpers called.
    // (Reconciler does not inject InfraProvisioner; this verifies no side-effects.)
    expect(fetchFn).not.toHaveBeenCalled();
  });

  // 3. ControlPlane.unpublish throws: finalizer NOT removed; requeue after 30s
  test('ControlPlane.unpublish throws: finalizer kept; requeue after 30s', async () => {
    cp = makeControlPlaneClient(/* failUnpublish= */ true);
    reconciler = new VideoHangoutReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      fetchFn,
    });
    const cr = makeDeletingCR();
    const result = await reconciler.reconcile(cr);

    expect(finalizerRemoved(applier)).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });

  // 4. LVS sessions are external — explicitly confirm no LVS teardown on deletion
  test('deletion: LVS health endpoint NOT called (LVS owns its own session lifecycle)', async () => {
    const cr = makeDeletingCR();
    await reconciler.reconcile(cr);

    // fetchFn would be called for LVS health ping during normal reconcile.
    // It must NOT be called during handleDeletion.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  // 5. ControlPlane.unpublish always called on deletion
  test('ControlPlane.unpublish always called on deletion path', async () => {
    const cr = makeDeletingCR();
    await reconciler.reconcile(cr);
    expect(cp.unpublish).toHaveBeenCalledTimes(1);
    expect(cp.unpublish).toHaveBeenCalledWith('VideoHangout/audit-ns/audit-hangout');
  });
});
