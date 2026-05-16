import { describe, test, expect, beforeEach } from '@jest/globals';
import { PolicyController, PolicyCache } from '../PolicyController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';

describe('PolicyController', () => {
  let applier: InMemoryObjectApplier;
  let cache: PolicyCache;
  let controller: PolicyController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    cache = new PolicyCache();
    controller = new PolicyController(
      {
        name: 'policy',
        applier,
      },
      cache
    );
  });

  test('reconcile compiles valid Policy and adds to cache', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: {
        name: 'scale-up-on-high-cpu',
        namespace: 'default',
      },
      spec: {
        metric: 'cpu_usage',
        operator: '>',
        threshold: 80,
        action: 'scale',
        actionParams: { replicas: 5 },
        duration: '5m',
      },
    };
    applier.seed(policy);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'scale-up-on-high-cpu',
    });

    expect(outcome.reason).toContain('compiled');
    const compiled = cache.get('default', 'scale-up-on-high-cpu');
    expect(compiled).toBeDefined();
    expect(compiled?.metric).toBe('cpu_usage');
    expect(compiled?.operator).toBe('>');
    expect(compiled?.threshold).toBe(80);
    expect(compiled?.action).toBe('scale');
    expect(compiled?.actionParams).toEqual({ replicas: 5 });
    expect(compiled?.duration).toBe('5m');
  });

  test('reconcile sets Ready condition when valid', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: {
        name: 'valid-policy',
        namespace: 'default',
      },
      spec: {
        metric: 'memory_usage',
        operator: '>=',
        threshold: 90,
        action: 'alert',
      },
    };
    applier.seed(policy);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'valid-policy',
    });

    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Policy' && (o as { spec: { status?: unknown } }).spec?.status
    );
    expect(statusUpdates.length).toBeGreaterThan(0);
  });

  test('reconcile rejects invalid operator', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: {
        name: 'invalid-operator',
        namespace: 'default',
      },
      spec: {
        metric: 'error_rate',
        operator: '~=',
        threshold: 5,
        action: 'alert',
      },
    };
    applier.seed(policy);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'invalid-operator',
    });

    expect(outcome.reason).toContain('invalid');
    expect(cache.get('default', 'invalid-operator')).toBeUndefined();
  });

  test('reconcile rejects missing required fields', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: {
        name: 'missing-fields',
        namespace: 'default',
      },
      spec: {
        metric: 'cpu_usage',
        // Missing operator, threshold, action
      },
    };
    applier.seed(policy);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'missing-fields',
    });

    expect(outcome.reason).toContain('invalid');
    expect(cache.get('default', 'missing-fields')).toBeUndefined();
  });

  test('reconcile evicts deleted Policy from cache', async () => {
    cache.set('default', 'to-delete', {
      namespace: 'default',
      name: 'to-delete',
      metric: 'test',
      operator: '>',
      threshold: 50,
      action: 'scale',
      duration: '0s',
    });

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'to-delete',
    });

    expect(outcome.reason).toContain('not found');
    expect(cache.get('default', 'to-delete')).toBeUndefined();
  });

  test('reconcile preserves alertRuleRef in compiled policy', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'with-alert-ref', namespace: 'default' },
      spec: {
        metric: 'cpu_usage',
        operator: '>',
        threshold: 80,
        action: 'scale',
        alertRuleRef: { name: 'high-cpu-rule', namespace: 'monitoring' },
      },
    };
    applier.seed(policy);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'with-alert-ref',
    });

    const compiled = cache.get('default', 'with-alert-ref');
    expect(compiled?.alertRuleRef).toEqual({ name: 'high-cpu-rule', namespace: 'monitoring' });
  });

  test('reconcile rejects Policy with missing metric', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-metric', namespace: 'default' },
      spec: { operator: '>', threshold: 80, action: 'scale' },
    };
    applier.seed(policy);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'no-metric',
    });

    expect(outcome.reason).toContain('invalid');
    expect(outcome.reason).toContain('metric');
    expect(cache.get('default', 'no-metric')).toBeUndefined();
  });

  test('reconcile rejects Policy with missing action', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-action', namespace: 'default' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80 },
    };
    applier.seed(policy);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'no-action',
    });

    expect(outcome.reason).toContain('invalid');
    expect(outcome.reason).toContain('action');
    expect(cache.get('default', 'no-action')).toBeUndefined();
  });

  test('reconcile rejects Policy with missing threshold', async () => {
    // Prior missing-field tests fail before threshold (at !operator).
    // This test reaches the `threshold == null` branch in compilePolicy.
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-threshold', namespace: 'default' },
      spec: { metric: 'cpu_usage', operator: '>', action: 'scale' }, // threshold omitted
    };
    applier.seed(policy);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'no-threshold',
    });

    expect(outcome.reason).toContain('invalid');
    expect(outcome.reason).toContain('threshold');
    expect(cache.get('default', 'no-threshold')).toBeUndefined();
  });

  test('patchCondition apply() throws — reconcile still compiles and caches policy', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'patch-throws', namespace: 'default' },
      spec: { metric: 'cpu', operator: '>', threshold: 80, action: 'scale' },
    };
    applier.seed(policy);
    const original = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Policy') throw new Error('status subresource unavailable');
      return original(obj);
    };

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'patch-throws',
    });

    expect(outcome.reason).toContain('compiled');
    expect(cache.get('default', 'patch-throws')).toBeDefined();
  });

  test('PolicyCache forMetric returns policies matching metric', () => {
    cache.set('default', 'p1', {
      namespace: 'default',
      name: 'p1',
      metric: 'cpu',
      operator: '>',
      threshold: 80,
      action: 'scale',
      duration: '0s',
    });
    cache.set('default', 'p2', {
      namespace: 'default',
      name: 'p2',
      metric: 'memory',
      operator: '>',
      threshold: 90,
      action: 'alert',
      duration: '0s',
    });
    cache.set('default', 'p3', {
      namespace: 'default',
      name: 'p3',
      metric: 'cpu',
      operator: '<',
      threshold: 20,
      action: 'scale-down',
      duration: '0s',
    });

    const cpuPolicies = cache.forMetric('cpu');
    expect(cpuPolicies).toHaveLength(2);
    expect(cpuPolicies.map((p) => p.name)).toEqual(['p1', 'p3']);
  });

  test('alertRuleRef is included in compiled policy when specified', async () => {
    const policy: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'alert-ref-policy', namespace: 'default' },
      spec: {
        metric: 'error_rate',
        operator: '>',
        threshold: 5,
        action: 'alert',
        alertRuleRef: { name: 'high-errors', namespace: 'monitoring' },
      },
    };
    applier.seed(policy);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      namespace: 'default',
      name: 'alert-ref-policy',
    });

    const compiled = cache.get('default', 'alert-ref-policy');
    expect(compiled?.alertRuleRef).toEqual({ name: 'high-errors', namespace: 'monitoring' });
  });

  test('PolicyCache all returns all policies', () => {
    cache.set('ns1', 'p1', {
      namespace: 'ns1',
      name: 'p1',
      metric: 'cpu',
      operator: '>',
      threshold: 80,
      action: 'scale',
      duration: '0s',
    });
    cache.set('ns2', 'p2', {
      namespace: 'ns2',
      name: 'p2',
      metric: 'memory',
      operator: '>',
      threshold: 90,
      action: 'alert',
      duration: '0s',
    });

    expect(cache.all()).toHaveLength(2);
  });

  test('compilePolicy rejects missing metric field', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-metric', namespace: 'default' },
      spec: { operator: '>', threshold: 80, action: 'scale' },
    });
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Policy', namespace: 'default', name: 'no-metric',
    });
    expect(outcome.reason).toContain('invalid');
    expect(cache.get('default', 'no-metric')).toBeUndefined();
  });

  test('compilePolicy rejects null/undefined threshold when metric and operator are valid', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-threshold', namespace: 'default' },
      spec: { metric: 'cpu_usage', operator: '>', action: 'scale' },
    });
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Policy', namespace: 'default', name: 'no-threshold',
    });
    expect(outcome.reason).toContain('invalid');
    expect(cache.get('default', 'no-threshold')).toBeUndefined();
  });

  test('compilePolicy rejects missing action when metric, operator, and threshold are valid', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-action', namespace: 'default' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80 },
    });
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Policy', namespace: 'default', name: 'no-action',
    });
    expect(outcome.reason).toContain('invalid');
    expect(cache.get('default', 'no-action')).toBeUndefined();
  });

  test('reconcile handles Policy with no spec field via ?? {} fallback', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Policy',
      metadata: { name: 'no-spec', namespace: 'default' },
    } as K8sObject);
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Policy', namespace: 'default', name: 'no-spec',
    });
    expect(outcome.reason).toContain('invalid');
    expect(cache.get('default', 'no-spec')).toBeUndefined();
  });
});
