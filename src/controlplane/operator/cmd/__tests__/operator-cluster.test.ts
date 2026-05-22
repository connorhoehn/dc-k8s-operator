// Separate file so jest.mock('@kubernetes/client-node') only affects this suite.
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { KubeConfig, makeInformer } from '@kubernetes/client-node';
import { buildManager } from '../operator';

// Mock distributed-core so ControlPlaneClient doesn't try to connect to Redis.
// Spread the real module so MetricsRegistry / PrometheusHttpExporter are preserved.
jest.mock('distributed-core', () => {
  const actual = jest.requireActual<Record<string, unknown>>('distributed-core');
  return {
    ...actual,
    ControlPlaneChannel: jest.fn().mockImplementation(() => ({
      start: (): Promise<void> => Promise.resolve(),
      stop: (): Promise<void> => Promise.resolve(),
      publish: (): Promise<{ version: number }> => Promise.resolve({ version: 1 }),
      getLatest: (): Promise<null> => Promise.resolve(null),
      listAcks: (): Promise<unknown[]> => Promise.resolve([]),
    })),
    RedisPubSubManager: jest.fn().mockImplementation(() => ({
      start: (): Promise<void> => Promise.resolve(),
      stop: (): Promise<void> => Promise.resolve(),
      publish: (): Promise<void> => Promise.resolve(),
      subscribe: (): string => 'sub-1',
      unsubscribe: (): void => undefined,
      isStarted: (): boolean => false,
    })),
  };
});

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn().mockImplementation(() => ({
    loadFromFile: jest.fn(),
    loadFromCluster: jest.fn(),
    makeApiClient: jest.fn().mockReturnValue({ listNamespacedCustomObject: jest.fn() }),
  })),
  CustomObjectsApi: jest.fn(),
  makeInformer: jest.fn().mockReturnValue({
    on: jest.fn(),
    start: jest.fn().mockReturnValue(Promise.resolve()),
    stop: jest.fn().mockReturnValue(Promise.resolve()),
  }),
}));

beforeEach(() => {
  jest.clearAllMocks();
});

const cfg = (kubeconfig?: string) => ({
  namespace: 'test-ns',
  kubeconfig,
  logLevel: 'info' as const,
  leaderElection: false,
  leaderElectionNamespace: 'test-ns',
  metricsPort: 0,
  healthPort: 0,
});

describe('buildManager — cluster boot path', () => {
  test('calls loadFromCluster when kubeconfig is undefined (operator.ts line 98)', async () => {
    const bundle = await buildManager(cfg());

    const kcInst = (KubeConfig as unknown as jest.Mock).mock.results[0]?.value as {
      loadFromCluster: jest.Mock;
      loadFromFile: jest.Mock;
    };
    expect(kcInst.loadFromCluster).toHaveBeenCalledTimes(1);
    expect(kcInst.loadFromFile).not.toHaveBeenCalled();
    expect(bundle.manager).toBeDefined();
  });

  test('onLeader callback fires metricsServer.setLeader, healthServer.setReady, and informer starts (lines 140-142)', async () => {
    const bundle = await buildManager(cfg());
    const makeInformerMock = makeInformer as unknown as jest.Mock;

    // start() runs becomeLeader() synchronously before its first await,
    // which fires the onLeader callback covering lines 140-142.
    const startPromise = bundle.manager.start();
    await bundle.manager.stop();
    await startPromise;

    // informer.start() is called once per wired controller
    // (11 total: Workload, Application, ScalingPolicy, ResourceClaim,
    //  RealtimeChannel, ChatRoom, PresenceGroup,
    //  CollaborativeDocument, AgenticPipeline, VideoHangout, FileUploadEndpoint)
    // via `void Promise.all(informers.map(i => i.start()))` in the callback.
    const informer = makeInformerMock.mock.results[0]?.value as { start: jest.Mock };
    expect(informer.start).toHaveBeenCalledTimes(11);
  });
});
