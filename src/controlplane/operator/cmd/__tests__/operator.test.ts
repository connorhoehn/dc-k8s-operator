import { describe, test, expect, afterEach } from '@jest/globals';
import { createControllers, loadConfig } from '../operator';
import { InMemoryObjectApplier } from '../../../k8s/operator/__tests__/testHelpers';
import { EventRecorder } from '../../../k8s/operator/EventRecorder';

describe('loadConfig', () => {
  const saved: Record<string, string | undefined> = {};
  const vars = ['OPERATOR_NAMESPACE', 'KUBECONFIG', 'LOG_LEVEL', 'LEADER_ELECTION',
                 'LEADER_ELECTION_NAMESPACE', 'METRICS_PORT', 'HEALTH_PORT'];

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
});

describe('createControllers', () => {
  test('returns all expected controller keys', () => {
    const applier = new InMemoryObjectApplier();
    const recorder = new EventRecorder(applier, 'test');

    const controllers = createControllers(applier, recorder);

    const expectedKeys = [
      'workload', 'application', 'alertRule', 'anomalyRule',
      'policy', 'policyExecution', 'runbook', 'runbookExecution',
      'scalingPolicy', 'resourceClaim',
    ];
    expect(Object.keys(controllers).sort()).toEqual(expectedKeys.sort());
  });
});
