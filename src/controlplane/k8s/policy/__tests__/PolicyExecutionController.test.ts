import { describe, test, expect, beforeEach } from '@jest/globals';
import { PolicyExecutionController } from '../PolicyExecutionController';
import { PolicyCache, type CompiledPolicy } from '../PolicyController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';

const API = 'distributed-core.dev/v1alpha1';

const COMPILED: CompiledPolicy = {
  namespace: 'default',
  name: 'scale-up',
  metric: 'cpu_usage',
  operator: '>',
  threshold: 80,
  duration: '1m',
  action: 'scaleUp',
};

function makeExecution(name: string, extra: Partial<K8sObject> = {}): K8sObject {
  return {
    apiVersion: API,
    kind: 'PolicyExecution',
    metadata: { name, namespace: 'default' },
    spec: { policyRef: { name: 'scale-up' } },
    ...extra,
  };
}

const REQ = (name: string) => ({ apiVersion: API, kind: 'PolicyExecution', namespace: 'default', name });

describe('PolicyExecutionController', () => {
  let applier: InMemoryObjectApplier;
  let cache: PolicyCache;
  let controller: PolicyExecutionController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    cache = new PolicyCache();
    controller = new PolicyExecutionController({ name: 'policy-execution', applier }, cache);
  });

  test('returns not-found outcome when PolicyExecution is deleted', async () => {
    const outcome = await controller.reconcile(REQ('missing'));
    expect(outcome.reason).toContain('not found');
  });

  test.each(['Succeeded', 'Failed'] as const)(
    'no-ops on already-terminal phase %s',
    async (phase) => {
      applier.seed({ ...makeExecution('done'), status: { phase } });
      const outcome = await controller.reconcile(REQ('done'));
      expect(outcome.reason).toContain(phase);
      expect(applier.applied).toHaveLength(0);
    },
  );

  test('sets phase=Failed when policyRef is missing', async () => {
    applier.seed({ ...makeExecution('no-ref'), spec: {} });
    const outcome = await controller.reconcile(REQ('no-ref'));
    expect(outcome.reason).toContain('missing policyRef');
    const failPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Failed',
    );
    expect(failPatch).toBeDefined();
  });

  test('requeues when policy is not yet in cache', async () => {
    applier.seed(makeExecution('cache-miss'));
    // cache is empty — policy not compiled yet.
    const outcome = await controller.reconcile(REQ('cache-miss'));
    expect(outcome.reason).toContain('not in cache');
    expect(outcome.requeueAfterMs).toBeGreaterThan(0);
  });

  test('transitions Pending → Running → Succeeded when metric value passes condition', async () => {
    cache.set('default', 'scale-up', COMPILED);
    applier.seed(makeExecution('exec-pass', { spec: { policyRef: { name: 'scale-up' }, metricValue: 95 } }));

    const outcome = await controller.reconcile(REQ('exec-pass'));

    expect(outcome.reason).toContain('Succeeded');
    const succeededPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Succeeded',
    );
    expect(succeededPatch).toBeDefined();
  });

  test('transitions Pending → Running → Failed when metric value fails condition', async () => {
    cache.set('default', 'scale-up', COMPILED);
    applier.seed(makeExecution('exec-fail', { spec: { policyRef: { name: 'scale-up' }, metricValue: 50 } }));

    const outcome = await controller.reconcile(REQ('exec-fail'));

    expect(outcome.reason).toContain('Failed');
    const failedPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Failed',
    );
    expect(failedPatch).toBeDefined();
  });

  test('transitions to Succeeded when no metricValue is provided (event-only path)', async () => {
    cache.set('default', 'scale-up', COMPILED);
    // No metricValue in spec — exercises the event-only branch.
    applier.seed(makeExecution('exec-event-only'));

    const outcome = await controller.reconcile(REQ('exec-event-only'));

    expect(outcome.reason).toContain('completed');
    const succeededPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Succeeded',
    );
    expect(succeededPatch).toBeDefined();
  });
});
