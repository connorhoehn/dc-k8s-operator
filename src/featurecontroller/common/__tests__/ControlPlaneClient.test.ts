import { describe, test, expect, jest, beforeEach } from '@jest/globals';

// ---------------------------------------------------------------------------
// Mock DC ControlPlaneChannel + RedisPubSubManager before importing subject
// ---------------------------------------------------------------------------

const mockChannelPublish = jest.fn<(channel: string, config: unknown) => Promise<{ version: number }>>()
  .mockResolvedValue({ version: 1 });
const mockChannelStart = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
const mockChannelStop = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
const mockGetLatest = jest.fn<(channel: string) => Promise<unknown>>().mockResolvedValue(null);
const mockListAcks = jest.fn<(channel: string) => Promise<unknown[]>>().mockResolvedValue([]);

jest.mock('distributed-core', () => ({
  ControlPlaneChannel: jest.fn().mockImplementation(() => ({
    start: mockChannelStart,
    stop: mockChannelStop,
    publish: mockChannelPublish,
    getLatest: mockGetLatest,
    listAcks: mockListAcks,
  })),
  RedisPubSubManager: jest.fn().mockImplementation(() => ({
    start: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    stop: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    publish: jest.fn(),
    subscribe: jest.fn().mockReturnValue('sub-1'),
    unsubscribe: jest.fn(),
    isStarted: jest.fn().mockReturnValue(false),
  })),
}));

// Import subject AFTER mock registration.
import { ControlPlaneClient, type FeatureManifest } from '../ControlPlaneClient';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManifest(overrides: Partial<FeatureManifest> = {}): FeatureManifest {
  return {
    kind: 'RealtimeChannel',
    namespace: 'my-app',
    name: 'chat-general',
    spec: { channelName: 'chat:general' },
    schemaFingerprint: 'fp-abc123',
    ...overrides,
  };
}

function makeApplier(): { applied: K8sObject[]; deleted: string[]; apply: jest.Mock; delete: jest.Mock; get: jest.Mock } {
  const applied: K8sObject[] = [];
  const deleted: string[] = [];
  return {
    applied,
    deleted,
    apply: jest.fn<(obj: K8sObject) => Promise<void>>().mockImplementation(async (obj) => {
      applied.push(obj);
    }),
    delete: jest.fn<(...args: unknown[]) => Promise<void>>().mockImplementation(async (...args) => {
      deleted.push(args.join('/'));
    }),
    get: jest.fn<() => Promise<K8sObject | null>>().mockResolvedValue(null),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ControlPlaneClient', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockChannelPublish.mockResolvedValue({ version: 1 });
    mockChannelStart.mockResolvedValue(undefined);
    mockChannelStop.mockResolvedValue(undefined);
    mockGetLatest.mockResolvedValue(null);
    mockListAcks.mockResolvedValue([]);
  });

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  test('start() delegates to ControlPlaneChannel.start()', async () => {
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    await client.start();
    expect(mockChannelStart).toHaveBeenCalledTimes(1);
  });

  test('stop() delegates to ControlPlaneChannel.stop()', async () => {
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    await client.stop();
    expect(mockChannelStop).toHaveBeenCalledTimes(1);
  });

  // ── publish() ─────────────────────────────────────────────────────────────

  test('publish() delegates to channel.publish with key and manifest', async () => {
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    const manifest = makeManifest();
    await client.publish('RealtimeChannel/my-app/chat-general', manifest);

    expect(mockChannelPublish).toHaveBeenCalledWith(
      'RealtimeChannel/my-app/chat-general',
      manifest,
    );
  });

  test('publish() throws if channel.publish fails and no fallback configured', async () => {
    mockChannelPublish.mockRejectedValue(new Error('Redis unavailable'));
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    await expect(client.publish('RealtimeChannel/my-app/chat-general', makeManifest()))
      .rejects.toThrow('Redis unavailable');
  });

  test('publish() falls back to ConfigMap when channel fails and fallbackToConfigMap=true', async () => {
    mockChannelPublish.mockRejectedValue(new Error('Redis unavailable'));
    const applier = makeApplier();
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
      fallbackToConfigMap: true,
      applier: applier as unknown as ObjectApplier,
      namespace: 'distributed-core',
    });

    const manifest = makeManifest();
    await client.publish('RealtimeChannel/my-app/chat-general', manifest);

    // ConfigMap fallback should have fired.
    expect(applier.apply).toHaveBeenCalledTimes(1);
    const configMap = applier.applied[0];
    expect(configMap.kind).toBe('ConfigMap');
    expect(configMap.metadata?.name).toBe('cp-realtimechannel-my-app-chat-general');
  });

  // Bug #9 fix: silent ConfigMap fallback hid Redis publish failures, so the
  // runtime tier (gateway) never received CRD config. Verify the fallback
  // now logs at WARN with the original error message so operators can see
  // the underlying Redis failure in their logs.
  test('publish() logs a WARN to stderr when falling back to ConfigMap', async () => {
    mockChannelPublish.mockRejectedValue(new Error('Redis unreachable'));
    const applier = makeApplier();
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
      fallbackToConfigMap: true,
      applier: applier as unknown as ObjectApplier,
      namespace: 'distributed-core',
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await client.publish('feature.realtime-channel.my-app.chat-general', makeManifest());

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logLine = warnSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(logLine) as Record<string, unknown>;
      expect(parsed.level).toBe('warn');
      expect(parsed.component).toBe('control-plane-client');
      expect(parsed.msg).toContain('falling back to ConfigMap');
      expect(parsed.err).toContain('Redis unreachable');
      expect(parsed.key).toBe('feature.realtime-channel.my-app.chat-general');
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Bug #9 fix: when fallbackToConfigMap=false (production-ready setup),
  // a Redis publish failure should rethrow loudly so the reconciler observes
  // the error, marks the CR as Failed, and surfaces a Ready=False condition.
  test('publish() rethrows when fallbackToConfigMap=false (no silent swallow)', async () => {
    mockChannelPublish.mockRejectedValue(new Error('Redis unreachable'));
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
      fallbackToConfigMap: false,
    });

    await expect(
      client.publish('feature.realtime-channel.my-app.chat-general', makeManifest()),
    ).rejects.toThrow('Redis unreachable');
  });

  // Bug #9 visibility: when channel.publish succeeds, NO warn log is emitted
  // (avoid noise on the happy path).
  test('publish() does NOT log on success', async () => {
    const applier = makeApplier();
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
      fallbackToConfigMap: true,
      applier: applier as unknown as ObjectApplier,
      namespace: 'distributed-core',
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await client.publish('feature.realtime-channel.my-app.chat-general', makeManifest());
      expect(warnSpy).not.toHaveBeenCalled();
      expect(applier.apply).not.toHaveBeenCalled();
      expect(mockChannelPublish).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // ── unpublish() ───────────────────────────────────────────────────────────

  test('unpublish() publishes a deletion manifest via channel', async () => {
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    await client.unpublish('RealtimeChannel/my-app/chat-general');

    expect(mockChannelPublish).toHaveBeenCalledWith(
      'RealtimeChannel/my-app/chat-general',
      expect.objectContaining({ deletedAt: expect.any(String) }),
    );
  });

  test('unpublish() falls back to ConfigMap delete when channel fails and fallbackToConfigMap=true', async () => {
    mockChannelPublish.mockRejectedValue(new Error('Redis unavailable'));
    const applier = makeApplier();
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
      fallbackToConfigMap: true,
      applier: applier as unknown as ObjectApplier,
      namespace: 'distributed-core',
    });

    await client.unpublish('RealtimeChannel/my-app/chat-general');

    expect(applier.delete).toHaveBeenCalledWith(
      'v1', 'ConfigMap', 'distributed-core', 'cp-realtimechannel-my-app-chat-general',
    );
  });

  // ── Extended interface ────────────────────────────────────────────────────

  test('publishConfig() delegates to channel.publish and returns { version }', async () => {
    mockChannelPublish.mockResolvedValue({ version: 42 });
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    const result = await client.publishConfig('some-channel', { foo: 'bar' });
    expect(result).toEqual({ version: 42 });
    expect(mockChannelPublish).toHaveBeenCalledWith('some-channel', { foo: 'bar' });
  });

  test('getLatest() delegates to channel.getLatest', async () => {
    const snapshot = { version: 5, config: { channelName: 'chat:general' } };
    mockGetLatest.mockResolvedValue(snapshot);
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    const result = await client.getLatest('RealtimeChannel/my-app/chat-general');
    expect(result).toEqual(snapshot);
    expect(mockGetLatest).toHaveBeenCalledWith('RealtimeChannel/my-app/chat-general');
  });

  test('listAcks() delegates to channel.listAcks', async () => {
    const acks = [{ channel: 'x', appliedVersion: 1, status: 'applied' }];
    mockListAcks.mockResolvedValue(acks);
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379',
      localNodeId: 'operator-test',
    });
    const result = await client.listAcks('RealtimeChannel/my-app/chat-general');
    expect(result).toEqual(acks);
  });
});

describe('ControlPlaneClient without Redis', () => {
  const build = (fallbackToConfigMap: boolean) => {
    const applier = makeApplier();
    const client = new ControlPlaneClient({
      redisUrl: 'redis://localhost:6379', localNodeId: 'op', namespace: 'op-ns',
      fallbackToConfigMap, applier: applier as unknown as ObjectApplier, startTimeoutMs: 20,
    });
    return { client, applier };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  test('start() returns, manifests go to ConfigMaps, and to Redis once it connects', async () => {
    let connect!: () => void;
    mockChannelStart.mockReturnValueOnce(new Promise<void>((resolve) => { connect = resolve; }));
    const { client, applier } = build(true);

    await client.start();
    await client.publish('feature.chat-room.a.b', makeManifest());
    expect(mockChannelPublish).not.toHaveBeenCalled();
    expect(applier.applied.map((o) => o.kind)).toEqual(['ConfigMap']);

    connect();
    await new Promise((resolve) => setImmediate(resolve));
    await client.publish('feature.chat-room.a.b', makeManifest());
    expect(mockChannelPublish).toHaveBeenCalledTimes(1);
    expect(applier.applied).toHaveLength(1);
  });

  test('without the fallback a failed connection is an error', async () => {
    mockChannelStart.mockRejectedValueOnce(new Error('refused'));
    await expect(build(false).client.start()).rejects.toThrow('refused');
  });
});
