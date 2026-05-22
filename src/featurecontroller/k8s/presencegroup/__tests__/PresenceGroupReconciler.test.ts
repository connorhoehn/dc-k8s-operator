import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { PresenceGroupReconciler } from '../PresenceGroupReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { PresenceGroupCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

/** CR without finalizer — used for finalizer-add tests. */
function makeCRNoFinalizer(overrides: Partial<PresenceGroupCR['spec']> = {}): PresenceGroupCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'PresenceGroup',
    metadata: {
      name: 'workspace-presence',
      namespace: 'my-app',
      uid: 'uid-pg-1',
      generation: 1,
    },
    spec: {
      channel: 'presence:workspace',
      eventBundle: 'presence@1.0.0',
      ...overrides,
    },
  };
}

/** CR with finalizer already set — used for normal-reconcile and deletion tests. */
function makeCR(overrides: Partial<PresenceGroupCR['spec']> = {}): PresenceGroupCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'workspace-presence',
      namespace: 'my-app',
      uid: 'uid-pg-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeControlPlaneClient(failPublish = false): ControlPlaneClient {
  const publishFn = failPublish
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('ConfigMap quota exceeded'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    publish: publishFn,
    unpublish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

function makeInfraProvisioner(): InfraProvisioner {
  return {
    ensureDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as InfraProvisioner;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function lastStatus(applier: InMemoryObjectApplier): PresenceGroupCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) => o.kind === 'PresenceGroup' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as { status: PresenceGroupCR['status'] }).status;
}

function conditionStatus(
  status: PresenceGroupCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(
  status: PresenceGroupCR['status'],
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
      channelName: 'presence:workspace',
      eventBundle: 'presence@1.0.0',
      permissions: { publishers: ['role:service'], subscribers: ['role:member'] },
    },
    status: { phase: 'Ready' },
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('PresenceGroupReconciler', () => {
  let applier: InMemoryObjectApplier;
  let cp: ControlPlaneClient;
  let reconciler: PresenceGroupReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    cp = makeControlPlaneClient();
    reconciler = new PresenceGroupReconciler({ applier, controlPlaneClient: cp });
  });

  // ── Child RealtimeChannel synthesis ───────────────────────────────────────

  test('synthesizes child RealtimeChannel with correct name and owner reference', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const applied = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RealtimeChannel',
    );
    expect(applied.length).toBeGreaterThanOrEqual(1);
    const child = applied[0] as unknown as {
      metadata: { name: string; namespace: string; ownerReferences?: Array<Record<string, unknown>> };
    };
    expect(child.metadata.name).toBe('workspace-presence-channel');
    expect(child.metadata.namespace).toBe('my-app');
    expect(child.metadata.ownerReferences).toHaveLength(1);
    expect(child.metadata.ownerReferences![0]).toMatchObject({
      apiVersion: 'platform.connorhoehn.dev/v1alpha1',
      kind: 'PresenceGroup',
      name: 'workspace-presence',
      uid: 'uid-pg-1',
      controller: true,
      blockOwnerDeletion: true,
    });
  });

  test('child RealtimeChannel spec inherits channel and eventBundle; permissions default to service/member', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    const child = applier.applied.find(
      (o: K8sObject) => o.kind === 'RealtimeChannel',
    ) as unknown as { spec: { channelName: string; eventBundle: string; permissions: { publishers: string[]; subscribers: string[] } } };
    expect(child.spec.channelName).toBe('presence:workspace');
    expect(child.spec.eventBundle).toBe('presence@1.0.0');
    expect(child.spec.permissions.publishers).toContain('role:service');
    expect(child.spec.permissions.subscribers).toContain('role:member');
  });

  // ── WaitingForChannel ──────────────────────────────────────────────────────

  test('phase=WaitingForChannel when child RealtimeChannel not yet Ready', async () => {
    applier.seed({
      apiVersion: 'platform.connorhoehn.dev/v1alpha1',
      kind: 'RealtimeChannel',
      metadata: { name: 'workspace-presence-channel', namespace: 'my-app' },
      spec: {
        channelName: 'presence:workspace',
        eventBundle: 'presence@1.0.0',
        permissions: { publishers: [], subscribers: [] },
      },
      status: { phase: 'Provisioning' },
    });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('WaitingForChannel');
    expect(conditionReason(status, 'Ready')).toBe('WaitingForChannel');
    expect(conditionReason(status, 'ChildChannelReady')).toBe('NotYetReady');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  test('phase=WaitingForChannel when child does not exist yet', async () => {
    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('WaitingForChannel');
  });

  // ── Happy path ─────────────────────────────────────────────────────────────

  test('happy path: status Ready, all conditions True', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(conditionStatus(status, 'PresenceConfigPublished')).toBe('True');
    expect(status?.resources?.realtimeChannelRef).toEqual({
      name: 'workspace-presence-channel',
      namespace: 'my-app',
    });
    expect(status?.resources?.presenceConfigKey).toBe('feature.presence-group.my-app.workspace-presence');
    expect(status?.observedGeneration).toBe(1);
  });

  test('defaults heartbeatInterval and staleTimeout when not specified', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    expect(cp.publish).toHaveBeenCalledWith(
      'feature.presence-group.my-app.workspace-presence',
      expect.objectContaining({
        spec: expect.objectContaining({
          heartbeatInterval: 15_000,
          staleTimeout: 45_000,
        }),
      }),
    );
  });

  test('uses custom heartbeatInterval and staleTimeout from spec', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR({ heartbeatInterval: 10_000, staleTimeout: 30_000 }));

    expect(cp.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        spec: expect.objectContaining({
          heartbeatInterval: 10_000,
          staleTimeout: 30_000,
        }),
      }),
    );
  });

  test('maxMembers forwarded in control-plane manifest when specified', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR({ maxMembers: 500 }));

    expect(cp.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        spec: expect.objectContaining({ maxMembers: 500 }),
      }),
    );
  });

  test('childRealtimeChannel name forwarded in control-plane manifest', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    expect(cp.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        spec: expect.objectContaining({ childRealtimeChannel: 'workspace-presence-channel' }),
      }),
    );
  });

  // ── Error paths ────────────────────────────────────────────────────────────

  test('ControlPlane publish fails: status Failed, resources still set', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    cp = makeControlPlaneClient(true);
    reconciler = new PresenceGroupReconciler({ applier, controlPlaneClient: cp });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('ControlPlanePublishFailed');
    expect(conditionReason(status, 'PresenceConfigPublished')).toBe('PublishFailed');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(status?.resources?.realtimeChannelRef?.name).toBe('workspace-presence-channel');
  });

  // ── Status patching ────────────────────────────────────────────────────────

  test('first status patch is Provisioning before any async work', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    const patches = applier.applied.filter(
      (o: K8sObject) => o.kind === 'PresenceGroup' && (o as unknown as { status?: unknown }).status,
    );
    const firstPhase = (patches[0] as unknown as { status: PresenceGroupCR['status'] }).status?.phase;
    expect(firstPhase).toBe('Provisioning');
  });

  // ── Finalizer — first reconcile ───────────────────────────────────────────

  test('first reconcile (no finalizer): adds finalizer and returns without normal reconcile work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PresenceGroup' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  test('second reconcile (finalizer present): proceeds to normal reconcile', async () => {
    seedReadyChannel(applier, 'workspace-presence-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    expect(cp.publish).toHaveBeenCalled();
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
  });

  // ── Deletion — unpublish + keyspace cleanup + finalizer removal ───────────

  test('deletion: unpublishes presence config and removes finalizer', async () => {
    const infra = makeInfraProvisioner();
    reconciler = new PresenceGroupReconciler({ applier, controlPlaneClient: cp, infraProvisioner: infra });

    const cr: PresenceGroupCR = {
      ...makeCR(),
      metadata: {
        name: 'workspace-presence',
        namespace: 'my-app',
        uid: 'uid-pg-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('feature.presence-group.my-app.workspace-presence');
    expect(infra.deleteRedisKeyspace).toHaveBeenCalledWith('presence:my-app:workspace-presence:');

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PresenceGroup' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(result.requeue).toBe(false);
  });

  test('deletion without infraProvisioner: unpublishes and removes finalizer (no Redis call)', async () => {
    // PresenceGroupReconciler with no infraProvisioner — deletion still succeeds.
    const cr: PresenceGroupCR = {
      ...makeCR(),
      metadata: {
        name: 'workspace-presence',
        namespace: 'my-app',
        uid: 'uid-pg-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('feature.presence-group.my-app.workspace-presence');
    expect(result.requeue).toBe(false);
  });

  // ── Deletion — error retries ──────────────────────────────────────────────

  test('deletion error: finalizer not removed, requeue scheduled', async () => {
    const failCp = makeControlPlaneClient(false);
    (failCp.unpublish as ReturnType<typeof jest.fn>).mockRejectedValueOnce(
      new Error('Redis unavailable'),
    );
    reconciler = new PresenceGroupReconciler({ applier, controlPlaneClient: failCp });

    const cr: PresenceGroupCR = {
      ...makeCR(),
      metadata: {
        name: 'workspace-presence',
        namespace: 'my-app',
        uid: 'uid-pg-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
    };

    const result = await reconciler.reconcile(cr);

    const finalizerRemoved = applier.applied.some(
      (o: K8sObject) =>
        o.kind === 'PresenceGroup' &&
        Array.isArray(o.metadata.finalizers) &&
        !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
    );
    expect(finalizerRemoved).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });
});
