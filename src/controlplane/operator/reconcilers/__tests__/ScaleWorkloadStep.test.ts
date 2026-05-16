import { describe, test, expect } from '@jest/globals';
import { KubeConfig } from '@kubernetes/client-node';
import { ScaleWorkloadStep, type WorkloadScaleApi } from '../ScaleWorkloadStep';

function makeApi(overrides: {
  replicas?: number;
  getThrows?: Error;
  patchThrows?: Error;
  readyReplicas?: number;
}): WorkloadScaleApi {
  return {
    getNamespacedCustomObject: async () => {
      if (overrides.getThrows) throw overrides.getThrows;
      return { body: { spec: { replicas: overrides.replicas ?? 2 } } };
    },
    patchNamespacedCustomObject: async () => {
      if (overrides.patchThrows) throw overrides.patchThrows;
      return { body: {} };
    },
  };
}

const noSleep = async (): Promise<void> => {};

describe('ScaleWorkloadStep', () => {
  test('returns failure immediately for negative replicas', async () => {
    const step = new ScaleWorkloadStep(makeApi({}), 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: -1 });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/invalid replicas/i);
  });

  test('returns failure immediately for fractional replicas', async () => {
    const step = new ScaleWorkloadStep(makeApi({}), 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 1.5 });
    expect(result.success).toBe(false);
  });

  test('happy path: scales workload and returns previousReplicas', async () => {
    const step = new ScaleWorkloadStep(makeApi({ replicas: 3 }), 'default', noSleep);
    const result = await step.execute({ workloadName: 'my-app', replicas: 5 });
    expect(result.success).toBe(true);
    expect(result.previousReplicas).toBe(3);
    expect(result.message).toContain('3');
    expect(result.message).toContain('5');
  });

  test('uses provided namespace, not the default', async () => {
    let capturedNs = '';
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async (_g, _v, ns) => {
        capturedNs = ns;
        return { body: { spec: { replicas: 1 } } };
      },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'operator-ns', noSleep);
    await step.execute({ workloadName: 'w', replicas: 2, namespace: 'tenant-ns' });
    expect(capturedNs).toBe('tenant-ns');
  });

  test('returns failure when GET throws (workload not found)', async () => {
    const api = makeApi({ getThrows: new Error('not found') });
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'missing', replicas: 2 });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/not found/i);
  });

  test('returns failure with previousReplicas captured when PATCH throws', async () => {
    const api = makeApi({ replicas: 4, patchThrows: new Error('admission webhook rejected') });
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 6 });
    expect(result.success).toBe(false);
    expect(result.previousReplicas).toBe(4);
    expect(result.message).toMatch(/admission webhook/i);
  });

  test('waitForReady: succeeds when readyReplicas reaches target', async () => {
    let callCount = 0;
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async () => {
        callCount++;
        // First call is the pre-patch GET; second+ are the readiness polls.
        const readyReplicas = callCount > 1 ? 3 : undefined;
        return { body: { spec: { replicas: 1 }, status: { readyReplicas } } };
      },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 3, waitForReady: true, waitTimeoutSeconds: 10 });
    expect(result.success).toBe(true);
  });

  test('waitForReady: returns timeout failure when replicas never become ready', async () => {
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async () => ({
        body: { spec: { replicas: 1 }, status: { readyReplicas: 0 } },
      }),
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({
      workloadName: 'app', replicas: 3,
      waitForReady: true,
      // Zero timeout means one check then timeout.
      waitTimeoutSeconds: 0,
    });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/timed out/i);
  });

  test('waitForReady: swallows transient GET error and succeeds on retry', async () => {
    let callCount = 0;
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async () => {
        callCount++;
        if (callCount === 1) return { body: { spec: { replicas: 1 } } }; // pre-patch GET
        if (callCount === 2) throw new Error('transient network error');  // first poll — swallowed
        return { body: { spec: { replicas: 1 }, status: { readyReplicas: 3 } } }; // second poll
      },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({
      workloadName: 'app', replicas: 3,
      waitForReady: true,
      waitTimeoutSeconds: 1,
    });
    expect(result.success).toBe(true);
  });

  test('constructor without sleepFn uses built-in sleep (covers ?? sleep branch)', () => {
    const step = new ScaleWorkloadStep(makeApi({}));
    expect(step).toBeInstanceOf(ScaleWorkloadStep);
  });

  test('returns failure when GET throws a non-Error value (String(err) branch)', async () => {
    const api: WorkloadScaleApi = {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      getNamespacedCustomObject: async () => { throw 'quota exceeded'; },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 2 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('quota exceeded');
  });

  test('returns failure when PATCH throws a non-Error value (String(err) branch)', async () => {
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async () => ({ body: { spec: { replicas: 1 } } }),
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      patchNamespacedCustomObject: async () => { throw 'admission denied'; },
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 2 });
    expect(result.success).toBe(false);
    expect(result.message).toContain('admission denied');
  });

  test('waitForReady without waitTimeoutSeconds uses default 120s (covers ?? 120 branch)', async () => {
    let callCount = 0;
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async () => {
        callCount++;
        const readyReplicas = callCount > 1 ? 2 : undefined;
        return { body: { spec: { replicas: 1 }, status: { readyReplicas } } };
      },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 2, waitForReady: true });
    expect(result.success).toBe(true);
  });

  test('waitForReady treats absent status as readyReplicas=0, succeeds on next poll', async () => {
    let callCount = 0;
    const api: WorkloadScaleApi = {
      getNamespacedCustomObject: async () => {
        callCount++;
        if (callCount <= 2) return { body: { spec: { replicas: 1 } } }; // no status → ?? 0
        return { body: { spec: { replicas: 1 }, status: { readyReplicas: 2 } } };
      },
      patchNamespacedCustomObject: async () => ({ body: {} }),
    };
    const step = new ScaleWorkloadStep(api, 'default', noSleep);
    const result = await step.execute({ workloadName: 'app', replicas: 2, waitForReady: true, waitTimeoutSeconds: 10 });
    expect(result.success).toBe(true);
  });
});

describe('ScaleWorkloadStep.fromKubeConfig', () => {
  test('returns a ScaleWorkloadStep instance wired to the given KubeConfig', () => {
    // Covers ScaleWorkloadStep.ts line 78: new ScaleWorkloadStep(kc.makeApiClient(...), ...).
    // A minimal cluster config is loaded so makeApiClient() can build the client object
    // without connecting to a real cluster.
    const kc = new KubeConfig();
    kc.loadFromString(`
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
    const step = ScaleWorkloadStep.fromKubeConfig(kc, 'my-ns');
    expect(step).toBeInstanceOf(ScaleWorkloadStep);
    expect((step as unknown as { defaultNamespace: string }).defaultNamespace).toBe('my-ns');
  });

  test('uses default namespace "distributed-core" when no namespace arg is passed', () => {
    const kc = new KubeConfig();
    kc.loadFromString(`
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
    const step = ScaleWorkloadStep.fromKubeConfig(kc);
    expect((step as unknown as { defaultNamespace: string }).defaultNamespace).toBe('distributed-core');
  });
});
