import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { RealtimeChannelReconciler } from '../RealtimeChannelReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { RealtimeChannelCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

/** CR without finalizer — used for finalizer-add tests. */
function makeCRNoFinalizer(overrides: Partial<RealtimeChannelCR['spec']> = {}): RealtimeChannelCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'RealtimeChannel',
    metadata: { name: 'chat-general', namespace: 'my-app', uid: 'uid-1', generation: 1 },
    spec: {
      channelName: 'chat:general',
      permissions: { publishers: ['role:member'], subscribers: ['role:member'] },
      eventBundle: 'realtime@1.0.0',
      ...overrides,
    },
  };
}

/** CR with finalizer already set — used for normal-reconcile and deletion tests. */
function makeCR(overrides: Partial<RealtimeChannelCR['spec']> = {}): RealtimeChannelCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'chat-general',
      namespace: 'my-app',
      uid: 'uid-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'realtime',
    version: '1.0.0',
    fingerprint: 'fp-abc123',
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

function makeInfraProvisioner(failTable = false): InfraProvisioner {
  const ensureFn = failTable
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('DDB CreateTable denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    ensureDdbTable: ensureFn,
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as InfraProvisioner;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function lastStatus(applier: InMemoryObjectApplier): RealtimeChannelCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) => o.kind === 'RealtimeChannel' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as { status: RealtimeChannelCR['status'] }).status;
}

function conditionStatus(
  status: RealtimeChannelCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(
  status: RealtimeChannelCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.reason;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('RealtimeChannelReconciler', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let infra: InfraProvisioner;
  let reconciler: RealtimeChannelReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    infra = makeInfraProvisioner();
    reconciler = new RealtimeChannelReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
  });

  // ── Happy path ─────────────────────────────────────────────────────────────

  test('happy path: status Ready, all conditions True, schemaFingerprint set', async () => {
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(conditionStatus(status, 'InfraProvisioned')).toBe('True');
    expect(conditionStatus(status, 'ControlPlanePublished')).toBe('True');
    expect(status?.resources?.schemaFingerprint).toBe('fp-abc123');
    expect(status?.resources?.gatewayChannelId).toBe('chat:general');
    expect(status?.observedGeneration).toBe(1);
  });

  test('happy path with DDB persistence: ensureDdbTable called, tableName in resources', async () => {
    const cr = makeCR({
      persistence: { enabled: true, backend: 'ddb', tableName: 'my-events', retentionDays: 90, retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-events', partitionKey: 'pk', ttlAttribute: 'ttl' }),
    );
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(status?.resources?.tableName).toBe('my-events');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('DdbTableReady');
  });

  test('no persistence: ensureDdbTable NOT called, InfraProvisioned=True/NoPersistence', async () => {
    const cr = makeCR({ persistence: { enabled: false, backend: 'none', retainOnDelete: true } });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('NoPersistence');
    expect(status?.resources?.tableName).toBeUndefined();
  });

  test('ControlPlaneClient.publish is called with correct key and manifest fields', async () => {
    const cr = makeCR();
    await reconciler.reconcile(cr);

    expect(cp.publish).toHaveBeenCalledWith(
      'feature.realtime-channel.my-app.chat-general',
      expect.objectContaining({
        kind: 'RealtimeChannel',
        namespace: 'my-app',
        name: 'chat-general',
        schemaFingerprint: 'fp-abc123',
      }),
    );
  });

  // ── Bug #9 fix: publish path observability ────────────────────────────────
  //
  // Before: in real cluster, ~500 reconciles ran but ZERO Redis publishes
  // landed. The reconciler had no logging at the publish call site, making
  // triage impossible. This regression test ensures that on a successful
  // happy-path reconcile, cp.publish IS invoked exactly once with the right
  // manifest — and would catch any future refactor that drops/no-ops the
  // publish call.

  test('publish path: cp.publish called exactly once per reconcile, with full manifest', async () => {
    const cr = makeCR();
    await reconciler.reconcile(cr);

    expect(cp.publish).toHaveBeenCalledTimes(1);
    const [topic, manifest] = (cp.publish as ReturnType<typeof jest.fn>).mock.calls[0] as [string, Record<string, unknown>];
    expect(topic).toBe('feature.realtime-channel.my-app.chat-general');
    expect(manifest.kind).toBe('RealtimeChannel');
    expect(manifest.schemaFingerprint).toBe('fp-abc123');
    expect((manifest.spec as { channelName: string }).channelName).toBe('chat:general');
  });

  // ── Bug #7 fix: status updates target /status subresource via applyStatus ─
  //
  // Before: patchStatus called `applier.apply({ ..., status })`, which routes
  // to patchNamespacedCustomObject — the K8s API silently strips `status`
  // from non-status patches. Now patchStatus must call `applier.applyStatus`.

  test('status updates call applier.applyStatus (not applier.apply) on the happy path', async () => {
    const applyStatusSpy = jest.spyOn(applier, 'applyStatus');
    const applySpy = jest.spyOn(applier, 'apply');

    await reconciler.reconcile(makeCR());

    // applyStatus must be called for each status transition (Provisioning + Ready).
    expect(applyStatusSpy).toHaveBeenCalled();
    const statusCalls = applyStatusSpy.mock.calls.length;
    expect(statusCalls).toBeGreaterThanOrEqual(2);

    // applier.apply must NOT be called for status patches (only finalizer-add path
    // uses apply, and the test CR already has the finalizer, so apply should be 0).
    expect(applySpy).not.toHaveBeenCalled();
  });

  // ── Bundle not found ───────────────────────────────────────────────────────

  test('bundle not found (404): status Failed, BundleNotFound condition', async () => {
    bundleResolver = makeBundleResolver(null);
    reconciler = new RealtimeChannelReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionStatus(status, 'Ready')).toBe('False');
    expect(conditionReason(status, 'Ready')).toBe('BundleNotFound');
    expect(conditionReason(status, 'BundleResolved')).toBe('BundleNotFound');
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
  });

  test('bundle resolver throws: status Failed, BundleResolutionError condition', async () => {
    bundleResolver = {
      resolveBundle: jest.fn<() => Promise<FeatureBundle | null>>().mockRejectedValue(new Error('event-catalog unavailable')),
      getFingerprint: jest.fn(),
      clearCache: jest.fn(),
    } as unknown as BundleResolver;
    reconciler = new RealtimeChannelReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('BundleResolutionError');
    expect(conditionReason(status, 'BundleResolved')).toBe('BundleResolutionError');
    const msg = status?.conditions?.find((c) => c.type === 'Ready')?.message ?? '';
    expect(msg).toContain('event-catalog unavailable');
  });

  // ── DDB provisioning failure ───────────────────────────────────────────────

  test('DDB provisioning fails: status Failed, InfraProvisionFailed condition', async () => {
    infra = makeInfraProvisioner(true);
    reconciler = new RealtimeChannelReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    const cr = makeCR({
      persistence: { enabled: true, backend: 'ddb', tableName: 'my-events', retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('InfraProvisionFailed');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('DdbProvisionFailed');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── ControlPlane publish failure ───────────────────────────────────────────

  test('ControlPlane publish fails: status Failed with ControlPlanePublishFailed, resources still set', async () => {
    cp = makeControlPlaneClient(true);
    reconciler = new RealtimeChannelReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('ControlPlanePublishFailed');
    expect(conditionReason(status, 'ControlPlanePublished')).toBe('PublishFailed');
    // schemaFingerprint should still be set (bundle was resolved OK)
    expect(status?.resources?.schemaFingerprint).toBe('fp-abc123');
    expect(status?.resources?.gatewayChannelId).toBe('chat:general');
  });

  // ── Status patching ────────────────────────────────────────────────────────

  test('first status patch is Provisioning before any async work', async () => {
    // The first applied RealtimeChannel status patch should be Provisioning.
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const patches = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RealtimeChannel' && (o as unknown as { status?: unknown }).status,
    );
    // First patch = Provisioning; last = Ready.
    const firstPhase = (patches[0] as unknown as { status: RealtimeChannelCR['status'] }).status?.phase;
    expect(firstPhase).toBe('Provisioning');
  });

  test('DDB table name defaults to rtc-{namespace}-{name} when tableName not specified', async () => {
    const cr = makeCR({
      persistence: { enabled: true, backend: 'ddb', retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'rtc-my-app-chat-general' }),
    );
  });

  // ── Finalizer — first reconcile ───────────────────────────────────────────

  test('first reconcile (no finalizer): adds finalizer and returns without doing normal reconcile work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    // Finalizer patch applied
    const finalizerPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'RealtimeChannel' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();

    // No normal reconcile work should have happened
    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();

    // Returns requeue: false (wait for next event with finalizer)
    expect(result.requeue).toBe(false);
  });

  test('second reconcile (finalizer present): proceeds to normal reconcile', async () => {
    const cr = makeCR(); // finalizer already set
    await reconciler.reconcile(cr);

    expect(bundleResolver.resolveBundle).toHaveBeenCalled();
    expect(cp.publish).toHaveBeenCalled();
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
  });

  // ── Deletion — retainOnDelete=true (default) ──────────────────────────────

  test('deletion with retainOnDelete=true: unpublishes, preserves table, removes finalizer', async () => {
    const cr: RealtimeChannelCR = {
      ...makeCR({ persistence: { enabled: true, backend: 'ddb', tableName: 'rtc-events', retainOnDelete: true } }),
      metadata: {
        name: 'chat-general',
        namespace: 'my-app',
        uid: 'uid-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { tableName: 'rtc-events', gatewayChannelId: 'chat:general' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('feature.realtime-channel.my-app.chat-general');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();

    // Finalizer removed
    const finalizerPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'RealtimeChannel' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(result.requeue).toBe(false);
  });

  // ── Deletion — retainOnDelete=false ──────────────────────────────────────

  test('deletion with retainOnDelete=false: unpublishes and deletes DDB table', async () => {
    const cr: RealtimeChannelCR = {
      ...makeCR({ persistence: { enabled: true, backend: 'ddb', tableName: 'rtc-events', retainOnDelete: false } }),
      metadata: {
        name: 'chat-general',
        namespace: 'my-app',
        uid: 'uid-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { tableName: 'rtc-events', gatewayChannelId: 'chat:general' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('feature.realtime-channel.my-app.chat-general');
    expect(infra.deleteDdbTable).toHaveBeenCalledWith('rtc-events');
    expect(result.requeue).toBe(false);
  });

  // ── Deletion — error retries ──────────────────────────────────────────────

  test('deletion error: finalizer not removed, requeue scheduled', async () => {
    (infra.deleteDdbTable as ReturnType<typeof jest.fn>).mockRejectedValueOnce(
      new Error('DDB delete denied'),
    );

    const cr: RealtimeChannelCR = {
      ...makeCR({ persistence: { enabled: true, backend: 'ddb', tableName: 'rtc-events', retainOnDelete: false } }),
      metadata: {
        name: 'chat-general',
        namespace: 'my-app',
        uid: 'uid-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { tableName: 'rtc-events' } },
    };

    const result = await reconciler.reconcile(cr);

    // Finalizer must not be removed on error
    const finalizerRemoved = applier.applied.some(
      (o: K8sObject) =>
        o.kind === 'RealtimeChannel' &&
        Array.isArray(o.metadata.finalizers) &&
        !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
    );
    expect(finalizerRemoved).toBe(false);

    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });
});
