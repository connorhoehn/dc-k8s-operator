import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { VideoHangoutReconciler } from '../VideoHangoutReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { VideoHangoutCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

function makeCRNoFinalizer(overrides: Partial<VideoHangoutCR['spec']> = {}): VideoHangoutCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'VideoHangout',
    metadata: {
      name: 'team-standup',
      namespace: 'my-app',
      uid: 'uid-vh-1',
      generation: 1,
    },
    spec: {
      channel: 'video:team-standup',
      eventBundle: 'video-hangout@1.0.0',
      lvsConfig: {
        baseUrl: 'http://lvs.internal',
        sessionType: 'hangout',
        maxParticipants: 20,
      },
      permissions: {
        hosts: ['role:moderator'],
        participants: ['role:member'],
        viewers: ['role:guest'],
      },
      ...overrides,
    },
  };
}

function makeCR(overrides: Partial<VideoHangoutCR['spec']> = {}): VideoHangoutCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'team-standup',
      namespace: 'my-app',
      uid: 'uid-vh-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'video-hangout',
    version: '1.0.0',
    fingerprint: 'fp-vh-abc123',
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

function makeFetchFn(ok = true): (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }> {
  return jest.fn<() => Promise<{ ok: boolean; status: number }>>()
    .mockResolvedValue({ ok, status: ok ? 200 : 503 });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function lastStatus(applier: InMemoryObjectApplier): VideoHangoutCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) => o.kind === 'VideoHangout' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as { status: VideoHangoutCR['status'] }).status;
}

function conditionStatus(status: VideoHangoutCR['status'], type: string): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(status: VideoHangoutCR['status'], type: string): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.reason;
}

function seedReadyChannel(applier: InMemoryObjectApplier, name: string, namespace: string): void {
  applier.seed({
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'RealtimeChannel',
    metadata: { name, namespace },
    spec: {
      channelName: 'video:team-standup',
      eventBundle: 'video-hangout@1.0.0',
      permissions: { publishers: ['role:moderator'], subscribers: ['role:member', 'role:guest'] },
    },
    status: { phase: 'Ready' },
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('VideoHangoutReconciler', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let fetchFn: ReturnType<typeof makeFetchFn>;
  let reconciler: VideoHangoutReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    fetchFn = makeFetchFn(true);
    reconciler = new VideoHangoutReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      fetchFn,
    });
  });

  // ── Happy path ─────────────────────────────────────────────────────────────

  test('happy path: phase=Ready, child channel synthesized, LVS health checked, ControlPlane published', async () => {
    seedReadyChannel(applier, 'team-standup-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(conditionStatus(status, 'ControlPlanePublished')).toBe('True');
    expect(conditionStatus(status, 'LvsHealthy')).toBe('True');

    // Child channel synthesized.
    const childApplied = applier.applied.filter((o: K8sObject) => o.kind === 'RealtimeChannel');
    expect(childApplied.length).toBeGreaterThanOrEqual(1);
    const child = childApplied[0] as unknown as { metadata: { name: string; ownerReferences?: Array<Record<string, unknown>> } };
    expect(child.metadata.name).toBe('team-standup-channel');
    expect(child.metadata.ownerReferences?.[0]).toMatchObject({
      kind: 'VideoHangout',
      name: 'team-standup',
      uid: 'uid-vh-1',
      controller: true,
    });

    // LVS health endpoint pinged.
    expect(fetchFn).toHaveBeenCalledWith(
      'http://lvs.internal/health',
      expect.anything(),
    );

    // ControlPlane published with channel + lvsConfig.
    expect(cp.publish).toHaveBeenCalledWith(
      'VideoHangout/my-app/team-standup',
      expect.objectContaining({
        kind: 'VideoHangout',
        namespace: 'my-app',
        name: 'team-standup',
        schemaFingerprint: 'fp-vh-abc123',
        spec: expect.objectContaining({
          channel: 'video:team-standup',
          childRealtimeChannel: 'team-standup-channel',
          lvsHealthOk: true,
        }),
      }),
    );

    expect(status?.resources?.realtimeChannelRef).toEqual({
      name: 'team-standup-channel',
      namespace: 'my-app',
    });
    expect(status?.resources?.lvsHealthOk).toBe(true);
    expect(status?.resources?.schemaFingerprint).toBe('fp-vh-abc123');
  });

  // ── LVS health unreachable ─────────────────────────────────────────────────

  test('LVS health unreachable: phase=Ready with LvsUnreachable condition (Degraded but not Fatal)', async () => {
    fetchFn = makeFetchFn(false);
    reconciler = new VideoHangoutReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      fetchFn,
    });
    seedReadyChannel(applier, 'team-standup-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    // Still Ready — LVS health failure is not fatal.
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'LvsHealthy')).toBe('False');
    expect(conditionReason(status, 'LvsHealthy')).toBe('LvsUnreachable');
    expect(status?.resources?.lvsHealthOk).toBe(false);

    // Config was still published to gateway.
    expect(cp.publish).toHaveBeenCalled();
  });

  // ── Bundle not found ───────────────────────────────────────────────────────

  test('bundle not found: phase=Failed, BundleNotFound condition, ControlPlane NOT published', async () => {
    bundleResolver = makeBundleResolver(null);
    reconciler = new VideoHangoutReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      fetchFn,
    });
    seedReadyChannel(applier, 'team-standup-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('BundleNotFound');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── Cascade delete ─────────────────────────────────────────────────────────

  test('cascade delete: unpublishes, removes finalizer, child channel GC via owner ref', async () => {
    const cr: VideoHangoutCR = {
      ...makeCR(),
      metadata: {
        name: 'team-standup',
        namespace: 'my-app',
        uid: 'uid-vh-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('VideoHangout/my-app/team-standup');

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'VideoHangout' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(result.requeue).toBe(false);
  });
});
