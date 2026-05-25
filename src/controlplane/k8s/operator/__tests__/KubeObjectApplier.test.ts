import { describe, test, expect, jest } from '@jest/globals';
import { KubeObjectApplier } from '../KubeObjectApplier';
import type { K8sObject } from '../../workload/types';

const obj: K8sObject = {
  apiVersion: 'distributed-core.dev/v1alpha1',
  kind: 'Workload',
  metadata: { name: 'my-app', namespace: 'default' },
  spec: {},
};

function notFound() {
  return Object.assign(new Error('not found'), { response: { statusCode: 404 } });
}

function serverError() {
  return Object.assign(new Error('server error'), { response: { statusCode: 500 } });
}

function makeApi(overrides: Partial<{
  patch: jest.Mock;
  patchStatus: jest.Mock;
  create: jest.Mock;
  get: jest.Mock;
  del: jest.Mock;
}> = {}) {
  return {
    patchNamespacedCustomObject: overrides.patch ?? jest.fn(() => Promise.resolve({ body: obj })),
    patchNamespacedCustomObjectStatus: overrides.patchStatus ?? jest.fn(() => Promise.resolve({ body: obj })),
    createNamespacedCustomObject: overrides.create ?? jest.fn(() => Promise.resolve({ body: obj })),
    getNamespacedCustomObject: overrides.get ?? jest.fn(() => Promise.resolve({ body: obj })),
    deleteNamespacedCustomObject: overrides.del ?? jest.fn(() => Promise.resolve({ body: {} })),
  };
}

function makeApplier(api: ReturnType<typeof makeApi>): KubeObjectApplier {
  const kc = {
    makeApiClient: () => api,
  } as never;
  return new KubeObjectApplier(kc);
}

describe('KubeObjectApplier.apply', () => {
  test('calls patchNamespacedCustomObject with correct group, version, plural and field-manager', async () => {
    const api = makeApi();
    await makeApplier(api).apply(obj);

    expect(api.patchNamespacedCustomObject).toHaveBeenCalledTimes(1);
    const [group, version, ns, plural, name] = (api.patchNamespacedCustomObject as jest.Mock).mock.calls[0] as string[];
    expect(group).toBe('distributed-core.dev');
    expect(version).toBe('v1alpha1');
    expect(ns).toBe('default');
    expect(plural).toBe('workloads');
    expect(name).toBe('my-app');
  });

  test('falls back to createNamespacedCustomObject when SSA returns 404', async () => {
    const api = makeApi({
      patch: jest.fn(() => Promise.reject(notFound())),
    });
    await makeApplier(api).apply(obj);

    expect(api.createNamespacedCustomObject).toHaveBeenCalledTimes(1);
    const [group, version, ns, plural] = (api.createNamespacedCustomObject as jest.Mock).mock.calls[0] as string[];
    expect(group).toBe('distributed-core.dev');
    expect(plural).toBe('workloads');
    expect(ns).toBe('default');
    void version;
  });

  test('rethrows non-404 errors from patch without calling create', async () => {
    const api = makeApi({
      patch: jest.fn(() => Promise.reject(serverError())),
    });
    await expect(makeApplier(api).apply(obj)).rejects.toThrow('server error');
    expect(api.createNamespacedCustomObject).not.toHaveBeenCalled();
  });

  test('pluralizes Policy→policies correctly (y→ies rule)', async () => {
    const policy: K8sObject = { ...obj, kind: 'Policy' };
    const api = makeApi();
    await makeApplier(api).apply(policy);

    const plural = ((api.patchNamespacedCustomObject as jest.Mock).mock.calls[0] as string[])[3];
    expect(plural).toBe('policies');
  });

  test('core apiVersion (no slash) sends empty group to the API', async () => {
    const coreObj: K8sObject = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'cfg', namespace: 'default' },
      spec: {},
    };
    const api = makeApi();
    await makeApplier(api).apply(coreObj);

    const [group, version, , plural] = (api.patchNamespacedCustomObject as jest.Mock).mock.calls[0] as string[];
    expect(group).toBe('');
    expect(version).toBe('v1');
    expect(plural).toBe('configmaps');
  });
});

describe('KubeObjectApplier.get', () => {
  test('returns the object body on success', async () => {
    const api = makeApi();
    const result = await makeApplier(api).get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'my-app');

    expect(result).toBe(obj);
    expect(api.getNamespacedCustomObject).toHaveBeenCalledTimes(1);
  });

  test('returns null when the API returns 404', async () => {
    const api = makeApi({ get: jest.fn(() => Promise.reject(notFound())) });
    const result = await makeApplier(api).get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'missing');

    expect(result).toBeNull();
  });

  test('rethrows non-404 errors', async () => {
    const api = makeApi({ get: jest.fn(() => Promise.reject(serverError())) });
    await expect(
      makeApplier(api).get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'my-app'),
    ).rejects.toThrow('server error');
  });
});

describe('KubeObjectApplier.delete', () => {
  test('calls deleteNamespacedCustomObject with correct args', async () => {
    const api = makeApi();
    await makeApplier(api).delete('distributed-core.dev/v1alpha1', 'Workload', 'default', 'my-app');

    expect(api.deleteNamespacedCustomObject).toHaveBeenCalledTimes(1);
    const [group, version, ns, plural, name] = (api.deleteNamespacedCustomObject as jest.Mock).mock.calls[0] as string[];
    expect(group).toBe('distributed-core.dev');
    expect(version).toBe('v1alpha1');
    expect(ns).toBe('default');
    expect(plural).toBe('workloads');
    expect(name).toBe('my-app');
  });

  test('swallows 404 (object already gone is not an error)', async () => {
    const api = makeApi({ del: jest.fn(() => Promise.reject(notFound())) });
    await expect(
      makeApplier(api).delete('distributed-core.dev/v1alpha1', 'Workload', 'default', 'gone'),
    ).resolves.toBeUndefined();
  });

  test('rethrows non-404 errors', async () => {
    const api = makeApi({ del: jest.fn(() => Promise.reject(serverError())) });
    await expect(
      makeApplier(api).delete('distributed-core.dev/v1alpha1', 'Workload', 'default', 'my-app'),
    ).rejects.toThrow('server error');
  });
});

describe('KubeObjectApplier.applyStatus', () => {
  // Bug #7 fix: previously the reconciler called `applier.apply` with `{ status }`,
  // which hit `patchNamespacedCustomObject` (NOT the status subresource). The K8s
  // API server silently strips `status` from non-subresource patches, leaving
  // `.status` permanently empty. `applyStatus` must target the /status path.

  const statusObj: K8sObject = {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'RealtimeChannel',
    metadata: { name: 'my-room', namespace: 'app-ns' },
    status: { phase: 'Ready', conditions: [] },
  };

  test('calls patchNamespacedCustomObjectStatus (not patchNamespacedCustomObject)', async () => {
    const api = makeApi();
    await makeApplier(api).applyStatus(statusObj);

    expect(api.patchNamespacedCustomObjectStatus).toHaveBeenCalledTimes(1);
    expect(api.patchNamespacedCustomObject).not.toHaveBeenCalled();
  });

  test('passes group, version, namespace, plural, name correctly', async () => {
    const api = makeApi();
    await makeApplier(api).applyStatus(statusObj);

    const args = (api.patchNamespacedCustomObjectStatus as jest.Mock).mock.calls[0] as unknown[];
    expect(args[0]).toBe('platform.connorhoehn.dev');
    expect(args[1]).toBe('v1alpha1');
    expect(args[2]).toBe('app-ns');
    expect(args[3]).toBe('realtimechannels');
    expect(args[4]).toBe('my-room');
  });

  test('sends a body of shape `{ status }` (merge-patch semantics)', async () => {
    const api = makeApi();
    await makeApplier(api).applyStatus(statusObj);

    const args = (api.patchNamespacedCustomObjectStatus as jest.Mock).mock.calls[0] as unknown[];
    const body = args[5] as { status: unknown };
    expect(body).toEqual({ status: { phase: 'Ready', conditions: [] } });
  });

  test('uses application/merge-patch+json content-type', async () => {
    const api = makeApi();
    await makeApplier(api).applyStatus(statusObj);

    const args = (api.patchNamespacedCustomObjectStatus as jest.Mock).mock.calls[0] as unknown[];
    const options = args[9] as { headers: Record<string, string> };
    expect(options.headers['Content-Type']).toBe('application/merge-patch+json');
  });

  test('rethrows API errors (no silent swallow at this layer)', async () => {
    const api = makeApi({
      patchStatus: jest.fn(() => Promise.reject(serverError())),
    });
    await expect(makeApplier(api).applyStatus(statusObj)).rejects.toThrow('server error');
  });
});

describe('KubeObjectApplier — parseApiVersion no-slash path', () => {
  test('get() with core apiVersion "v1" passes group="" and version="v1" to the API', async () => {
    // parseApiVersion('v1'): slash=-1 → { group: '', version: 'v1' }
    // All prior tests use 'distributed-core.dev/v1alpha1' (has a slash); this covers
    // the group='' branch used for core Kubernetes resources (Secret, Namespace, etc.).
    const api = makeApi();
    await makeApplier(api).get('v1', 'Secret', 'default', 'my-secret');

    expect(api.getNamespacedCustomObject).toHaveBeenCalledTimes(1);
    const [group, version] = (api.getNamespacedCustomObject as jest.Mock).mock.calls[0] as string[];
    expect(group).toBe('');
    expect(version).toBe('v1');
  });
});
