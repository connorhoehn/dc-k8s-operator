import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { RealtimeChannelReconciler } from '../RealtimeChannelReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { RealtimeChannelCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';

// ── Factories ─────────────────────────────────────────────────────────────────

function makeCR(overrides: Partial<RealtimeChannelCR['spec']> = {}): RealtimeChannelCR {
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
      'RealtimeChannel/my-app/chat-general',
      expect.objectContaining({
        kind: 'RealtimeChannel',
        namespace: 'my-app',
        name: 'chat-general',
        schemaFingerprint: 'fp-abc123',
      }),
    );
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
});
