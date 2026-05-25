import { describe, test, expect, afterEach } from '@jest/globals';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

// wireInformer is mocked so the `main()` test does not need a real apiserver:
// real informers happy-eyeballs against the fake kubeconfig and reject with
// AggregateError on each .start() call.
jest.mock('../../../k8s/operator/KubeInformer', () => ({
  wireInformer: jest.fn(() => ({
    start: (): Promise<void> => Promise.resolve(),
    stop: (): Promise<void> => Promise.resolve(),
  })),
}));

// Mock distributed-core so ControlPlaneClient doesn't try to connect to Redis
// in unit tests (buildManager + main tests run without a real Redis instance).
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

import { buildManager, createControllers, loadConfig, main, parseWatchNamespaces } from '../operator';
import { InMemoryObjectApplier } from '../../../k8s/operator/__tests__/testHelpers';
import { EventRecorder } from '../../../k8s/operator/EventRecorder';

describe('loadConfig', () => {
  const saved: Record<string, string | undefined> = {};
  const vars = ['OPERATOR_NAMESPACE', 'KUBECONFIG', 'LOG_LEVEL', 'LEADER_ELECTION',
                 'LEADER_ELECTION_NAMESPACE', 'METRICS_PORT', 'HEALTH_PORT',
                 'WATCH_NAMESPACES'];

  afterEach(() => {
    for (const v of vars) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  function setEnv(overrides: Partial<Record<(typeof vars)[number], string>>): void {
    for (const v of vars) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
    for (const [k, val] of Object.entries(overrides)) {
      process.env[k] = val;
    }
  }

  test('defaults: namespace=distributed-core, leaderElection=true, ports 8080/8081', () => {
    setEnv({});
    const cfg = loadConfig();
    expect(cfg.namespace).toBe('distributed-core');
    expect(cfg.leaderElection).toBe(true);
    expect(cfg.metricsPort).toBe(8080);
    expect(cfg.healthPort).toBe(8081);
    expect(cfg.logLevel).toBe('info');
    expect(cfg.kubeconfig).toBeUndefined();
  });

  test('OPERATOR_NAMESPACE overrides default namespace', () => {
    setEnv({ OPERATOR_NAMESPACE: 'my-ns' });
    expect(loadConfig().namespace).toBe('my-ns');
  });

  test('LEADER_ELECTION=false disables leader election', () => {
    setEnv({ LEADER_ELECTION: 'false' });
    expect(loadConfig().leaderElection).toBe(false);
  });

  test('LEADER_ELECTION_NAMESPACE overrides lease namespace independently from operator namespace', () => {
    setEnv({ OPERATOR_NAMESPACE: 'app-ns', LEADER_ELECTION_NAMESPACE: 'infra-ns' });
    const cfg = loadConfig();
    expect(cfg.namespace).toBe('app-ns');
    expect(cfg.leaderElectionNamespace).toBe('infra-ns');
  });

  test('METRICS_PORT and HEALTH_PORT override defaults', () => {
    setEnv({ METRICS_PORT: '9090', HEALTH_PORT: '9091' });
    const cfg = loadConfig();
    expect(cfg.metricsPort).toBe(9090);
    expect(cfg.healthPort).toBe(9091);
  });

  // Bug #4 fix: feature CRD informers used to be scoped to OPERATOR_NAMESPACE,
  // so a CR in any other namespace was silently ignored. `watchNamespaces`
  // defaults to [''] (cluster-wide watch) so application teams can put CRs
  // alongside their workloads.
  test('watchNamespaces defaults to [""] when WATCH_NAMESPACES unset (cluster-wide)', () => {
    setEnv({});
    expect(loadConfig().watchNamespaces).toEqual(['']);
  });

  test('WATCH_NAMESPACES=* parses to [""] (cluster-wide watch)', () => {
    setEnv({ WATCH_NAMESPACES: '*' });
    expect(loadConfig().watchNamespaces).toEqual(['']);
  });

  test('WATCH_NAMESPACES with single namespace parses to single-element array', () => {
    setEnv({ WATCH_NAMESPACES: 'app-team' });
    expect(loadConfig().watchNamespaces).toEqual(['app-team']);
  });

  test('WATCH_NAMESPACES with comma-separated list parses to array', () => {
    setEnv({ WATCH_NAMESPACES: 'app-team,billing,shared' });
    expect(loadConfig().watchNamespaces).toEqual(['app-team', 'billing', 'shared']);
  });

  test('WATCH_NAMESPACES trims whitespace and dedupes', () => {
    setEnv({ WATCH_NAMESPACES: 'a, b , a ,  c' });
    expect(loadConfig().watchNamespaces).toEqual(['a', 'b', 'c']);
  });
});

describe('parseWatchNamespaces', () => {
  // Direct unit tests for the env-var parser.
  test('returns [""] for undefined input', () => {
    expect(parseWatchNamespaces(undefined)).toEqual(['']);
  });
  test('returns [""] for empty string', () => {
    expect(parseWatchNamespaces('')).toEqual(['']);
  });
  test('returns [""] for whitespace-only', () => {
    expect(parseWatchNamespaces('   ')).toEqual(['']);
  });
  test('returns [""] for "*"', () => {
    expect(parseWatchNamespaces('*')).toEqual(['']);
  });
  test('returns single-element array for one namespace', () => {
    expect(parseWatchNamespaces('only-one')).toEqual(['only-one']);
  });
  test('returns deduped array for repeated namespaces', () => {
    expect(parseWatchNamespaces('a,a,b,b,c')).toEqual(['a', 'b', 'c']);
  });
});

describe('createControllers', () => {
  test('returns all expected controller keys', () => {
    const applier = new InMemoryObjectApplier();
    const recorder = new EventRecorder(applier, 'test');

    const controllers = createControllers(applier, recorder);

    const expectedKeys = [
      'workload', 'application', 'scalingPolicy', 'resourceClaim',
    ];
    expect(Object.keys(controllers).sort()).toEqual(expectedKeys.sort());
  });
});

describe('main', () => {
  // Covers operator.ts lines 149-156: the bootstrap entry point composes
  // loadConfig() → buildManager() → metrics/health start → mgr.start() and
  // resolves only once SIGTERM/SIGINT triggers Manager.stop(). With
  // LEADER_ELECTION=false the Manager becomes leader synchronously, so the
  // test does not need a real apiserver — it only needs the bootstrap to
  // reach the block-until-stopped loop and unwind cleanly.
  const savedEnv: Record<string, string | undefined> = {};
  const envVars = ['OPERATOR_NAMESPACE', 'KUBECONFIG', 'LEADER_ELECTION',
                   'LEADER_ELECTION_NAMESPACE', 'METRICS_PORT', 'HEALTH_PORT'];
  let kubeconfigPath: string;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    for (const v of envVars) { savedEnv[v] = process.env[v]; delete process.env[v]; }
    kubeconfigPath = path.join(os.tmpdir(), `dc-k8s-operator-main-test-${process.pid}-${Date.now()}.yaml`);
    fs.writeFileSync(kubeconfigPath, `
apiVersion: v1
kind: Config
clusters:
- cluster: { server: https://localhost:6443 }
  name: test
contexts:
- context: { cluster: test, user: test }
  name: test
current-context: test
users:
- name: test
  user: {}
`);
    process.env.KUBECONFIG = kubeconfigPath;
    process.env.LEADER_ELECTION = 'false';
    process.env.OPERATOR_NAMESPACE = 'test-ns';
    process.env.METRICS_PORT = '0';
    process.env.HEALTH_PORT = '0';
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    try { fs.unlinkSync(kubeconfigPath); } catch { /* ignore */ }
    for (const v of envVars) {
      if (savedEnv[v] === undefined) delete process.env[v]; else process.env[v] = savedEnv[v];
    }
  });

  test('boots, becomes leader without election, and resolves on SIGTERM', async () => {
    const swallow = (): void => undefined;
    process.on('unhandledRejection', swallow);
    try {
      let mainErr: unknown = null;
      const done = main().catch((e) => { mainErr = e; });
      await new Promise((r) => setTimeout(r, 200));
      process.emit('SIGTERM' as NodeJS.Signals);
      // Block-until-stopped loop ticks every 500ms; wait long enough to drain.
      await done;
      if (mainErr) throw mainErr;
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('"msg":"operator starting"'));
    } finally {
      process.removeListener('unhandledRejection', swallow);
    }
  }, 10000);
});

describe('buildManager', () => {
  test('wires all controllers and returns Manager+servers when a kubeconfig file is provided', async () => {
    // Covers operator.ts lines 94-146: buildManager() with config.kubeconfig set.
    // A minimal kubeconfig file is written to a temp path so loadFromFile() succeeds
    // and makeApiClient() can create API clients without a real cluster connection.
    const kubeconfigPath = path.join(os.tmpdir(), `dc-k8s-operator-test-${process.pid}.yaml`);
    fs.writeFileSync(kubeconfigPath, `
apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://localhost:6443
  name: test
contexts:
- context:
    cluster: test
    user: test
  name: test
current-context: test
users:
- name: test
  user: {}
`);
    try {
      const bundle = await buildManager({
        namespace: 'test-ns',
        kubeconfig: kubeconfigPath,
        logLevel: 'info',
        leaderElection: false,
        leaderElectionNamespace: 'test-ns',
        metricsPort: 0,
        healthPort: 0,
      });
      expect(bundle.manager).toBeDefined();
      expect(bundle.metricsServer).toBeDefined();
      expect(bundle.healthServer).toBeDefined();
    } finally {
      fs.unlinkSync(kubeconfigPath);
    }
  });
});
