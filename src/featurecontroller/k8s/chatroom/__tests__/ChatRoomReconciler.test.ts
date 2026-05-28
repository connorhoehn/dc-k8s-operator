import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { ChatRoomReconciler } from '../ChatRoomReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { ChatRoomCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

/** CR without finalizer — used for finalizer-add tests. */
function makeCRNoFinalizer(overrides: Partial<ChatRoomCR['spec']> = {}): ChatRoomCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'ChatRoom',
    metadata: {
      name: 'engineering-general',
      namespace: 'my-app',
      uid: 'uid-chatroom-1',
      generation: 1,
    },
    spec: {
      channel: 'chat:engineering-general',
      eventBundle: 'chat@1.0.0',
      permissions: { publishers: ['role:member'], subscribers: ['role:member'] },
      ...overrides,
    },
  };
}

/** CR with finalizer already set — used for normal-reconcile and deletion tests. */
function makeCR(overrides: Partial<ChatRoomCR['spec']> = {}): ChatRoomCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'engineering-general',
      namespace: 'my-app',
      uid: 'uid-chatroom-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'chat',
    version: '1.0.0',
    fingerprint: 'fp-chat-abc123',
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

function lastStatus(applier: InMemoryObjectApplier): ChatRoomCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) => o.kind === 'ChatRoom' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as { status: ChatRoomCR['status'] }).status;
}

function conditionStatus(
  status: ChatRoomCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(
  status: ChatRoomCR['status'],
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
      channelName: 'chat:engineering-general',
      eventBundle: 'chat@1.0.0',
      permissions: { publishers: ['role:member'], subscribers: ['role:member'] },
    },
    status: { phase: 'Ready' },
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ChatRoomReconciler', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let infra: InfraProvisioner;
  let reconciler: ChatRoomReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    infra = makeInfraProvisioner();
    reconciler = new ChatRoomReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
  });

  // ── Child RealtimeChannel synthesis ───────────────────────────────────────

  test('synthesizes child RealtimeChannel with correct name and owner reference', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const applied = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RealtimeChannel',
    );
    expect(applied.length).toBeGreaterThanOrEqual(1);
    const child = applied[0] as unknown as {
      metadata: { name: string; namespace: string; ownerReferences?: Array<Record<string, unknown>> };
    };
    expect(child.metadata.name).toBe('engineering-general-channel');
    expect(child.metadata.namespace).toBe('my-app');
    expect(child.metadata.ownerReferences).toHaveLength(1);
    expect(child.metadata.ownerReferences![0]).toMatchObject({
      apiVersion: 'platform.connorhoehn.dev/v1alpha1',
      kind: 'ChatRoom',
      name: 'engineering-general',
      uid: 'uid-chatroom-1',
      controller: true,
      blockOwnerDeletion: true,
    });
  });

  test('child RealtimeChannel spec inherits channel, eventBundle, and permissions', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const child = applier.applied.find(
      (o: K8sObject) => o.kind === 'RealtimeChannel',
    ) as unknown as { spec: { channelName: string; eventBundle: string; permissions: unknown } };
    expect(child.spec.channelName).toBe('chat:engineering-general');
    expect(child.spec.eventBundle).toBe('chat@1.0.0');
    expect(child.spec.permissions).toEqual({ publishers: ['role:member'], subscribers: ['role:member'] });
  });

  // ── WaitingForChannel ──────────────────────────────────────────────────────

  test('phase=WaitingForChannel when child RealtimeChannel not yet Ready', async () => {
    applier.seed({
      apiVersion: 'platform.connorhoehn.dev/v1alpha1',
      kind: 'RealtimeChannel',
      metadata: { name: 'engineering-general-channel', namespace: 'my-app' },
      spec: {
        channelName: 'chat:engineering-general',
        eventBundle: 'chat@1.0.0',
        permissions: { publishers: [], subscribers: [] },
      },
      status: { phase: 'Provisioning' },
    });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('WaitingForChannel');
    expect(conditionStatus(status, 'Ready')).toBe('False');
    expect(conditionReason(status, 'Ready')).toBe('WaitingForChannel');
    expect(conditionReason(status, 'ChildChannelReady')).toBe('NotYetReady');
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
  });

  test('phase=WaitingForChannel when child RealtimeChannel does not exist yet', async () => {
    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('WaitingForChannel');
    expect(conditionReason(status, 'Ready')).toBe('WaitingForChannel');
  });

  // ── Happy path ─────────────────────────────────────────────────────────────

  test('happy path: status Ready, all conditions True', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(conditionStatus(status, 'InfraProvisioned')).toBe('True');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(conditionStatus(status, 'ControlPlanePublished')).toBe('True');
    expect(status?.resources?.realtimeChannelRef).toEqual({
      name: 'engineering-general-channel',
      namespace: 'my-app',
    });
    expect(status?.resources?.schemaFingerprint).toBe('fp-chat-abc123');
    expect(status?.observedGeneration).toBe(1);
  });

  test('happy path with DDB persistence: ensureDdbTable called with channelId+messageId keys', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR({
      persistence: { backend: 'ddb', tableName: 'chat-messages-eng', retentionDays: 90, retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'chat-messages-eng',
        partitionKey: 'channelId',
        sortKey: 'messageId',
        ttlAttribute: 'ttl',
      }),
    );
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(status?.resources?.messagesTable).toBe('chat-messages-eng');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('DdbTableReady');
  });

  test('DDB table name defaults to chatroom-{namespace}-{name} when not specified', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR({
      persistence: { backend: 'ddb', retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'chatroom-my-app-engineering-general' }),
    );
  });

  test('no persistence: ensureDdbTable NOT called, InfraProvisioned=NoPersistence', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR({ persistence: { backend: 'none', retainOnDelete: true } });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('NoPersistence');
    expect(status?.resources?.messagesTable).toBeUndefined();
  });

  test('ControlPlaneClient.publish called with correct key and spec including childRealtimeChannel', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    expect(cp.publish).toHaveBeenCalledWith(
      'feature.chat-room.my-app.engineering-general',
      expect.objectContaining({
        kind: 'ChatRoom',
        namespace: 'my-app',
        name: 'engineering-general',
        schemaFingerprint: 'fp-chat-abc123',
        spec: expect.objectContaining({ childRealtimeChannel: 'engineering-general-channel' }),
      }),
    );
  });

  // ── Error paths ────────────────────────────────────────────────────────────

  test('DDB provisioning fails: status Failed, InfraProvisionFailed, ChildChannelReady still True', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    infra = makeInfraProvisioner(true);
    reconciler = new ChatRoomReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    const cr = makeCR({
      persistence: { backend: 'ddb', tableName: 'chat-msgs', retainOnDelete: true },
    });
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('InfraProvisionFailed');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(conditionReason(status, 'InfraProvisioned')).toBe('DdbProvisionFailed');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  test('bundle not found: status Failed, BundleNotFound, ChildChannelReady True', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    bundleResolver = makeBundleResolver(null);
    reconciler = new ChatRoomReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('BundleNotFound');
    expect(conditionStatus(status, 'ChildChannelReady')).toBe('True');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  test('ControlPlane publish fails: status Failed, resources still set with schemaFingerprint', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    cp = makeControlPlaneClient(true);
    reconciler = new ChatRoomReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('ControlPlanePublishFailed');
    expect(conditionReason(status, 'ControlPlanePublished')).toBe('PublishFailed');
    expect(status?.resources?.schemaFingerprint).toBe('fp-chat-abc123');
    expect(status?.resources?.realtimeChannelRef?.name).toBe('engineering-general-channel');
  });

  // ── Status patching ────────────────────────────────────────────────────────

  test('first status patch is Provisioning before any async work', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    await reconciler.reconcile(makeCR());

    const patches = applier.applied.filter(
      (o: K8sObject) => o.kind === 'ChatRoom' && (o as unknown as { status?: unknown }).status,
    );
    const firstPhase = (patches[0] as unknown as { status: ChatRoomCR['status'] }).status?.phase;
    expect(firstPhase).toBe('Provisioning');
  });

  // ── Moderation spec forwarded ──────────────────────────────────────────────

  test('moderation spec is forwarded in the control-plane manifest', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR({
      moderation: { maxMessageLength: 4000, deleteRole: 'role:moderator' },
    });
    await reconciler.reconcile(cr);

    expect(cp.publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        spec: expect.objectContaining({
          moderation: { maxMessageLength: 4000, deleteRole: 'role:moderator' },
        }),
      }),
    );
  });

  // ── Finalizer — first reconcile ───────────────────────────────────────────

  test('first reconcile (no finalizer): adds finalizer and returns without doing normal reconcile work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'ChatRoom' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();

    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  test('second reconcile (finalizer present): proceeds to normal reconcile', async () => {
    seedReadyChannel(applier, 'engineering-general-channel', 'my-app');
    const cr = makeCR();
    await reconciler.reconcile(cr);

    expect(cp.publish).toHaveBeenCalled();
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
  });

  // ── Deletion — retainOnDelete=true (default) ──────────────────────────────

  test('deletion with retainOnDelete=true: unpublishes, preserves messages table, removes finalizer', async () => {
    const cr: ChatRoomCR = {
      ...makeCR({ persistence: { backend: 'ddb', tableName: 'chat-msgs', retainOnDelete: true } }),
      metadata: {
        name: 'engineering-general',
        namespace: 'my-app',
        uid: 'uid-chatroom-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { messagesTable: 'chat-msgs' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('feature.chat-room.my-app.engineering-general');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'ChatRoom' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(result.requeue).toBe(false);
  });

  // ── Deletion — retainOnDelete=false ──────────────────────────────────────

  test('deletion with retainOnDelete=false: unpublishes and deletes messages table', async () => {
    const cr: ChatRoomCR = {
      ...makeCR({ persistence: { backend: 'ddb', tableName: 'chat-msgs', retainOnDelete: false } }),
      metadata: {
        name: 'engineering-general',
        namespace: 'my-app',
        uid: 'uid-chatroom-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { messagesTable: 'chat-msgs' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('feature.chat-room.my-app.engineering-general');
    expect(infra.deleteDdbTable).toHaveBeenCalledWith('chat-msgs');
    expect(result.requeue).toBe(false);
  });

  // ── Deletion — error retries ──────────────────────────────────────────────

  test('deletion error: finalizer not removed, requeue scheduled, error logged', async () => {
    const err = new Error('DDB delete denied');
    (infra.deleteDdbTable as ReturnType<typeof jest.fn>).mockRejectedValueOnce(err);
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const cr: ChatRoomCR = {
      ...makeCR({ persistence: { backend: 'ddb', tableName: 'chat-msgs', retainOnDelete: false } }),
      metadata: {
        name: 'engineering-general',
        namespace: 'my-app',
        uid: 'uid-chatroom-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { resources: { messagesTable: 'chat-msgs' } },
    };

    const result = await reconciler.reconcile(cr);

    const finalizerRemoved = applier.applied.some(
      (o: K8sObject) =>
        o.kind === 'ChatRoom' &&
        Array.isArray(o.metadata.finalizers) &&
        !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
    );
    expect(finalizerRemoved).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
    expect(errSpy).toHaveBeenCalledWith(
      '[ChatRoomReconciler] delete-finalizer-removal failed',
      err,
    );
    errSpy.mockRestore();
  });
});
