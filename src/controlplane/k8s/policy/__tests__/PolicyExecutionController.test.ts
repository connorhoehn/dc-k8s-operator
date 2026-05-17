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

  test('spec??{} fallback when execution has no spec (line 56)', async () => {
    applier.seed({
      apiVersion: API, kind: 'PolicyExecution',
      metadata: { name: 'no-spec-exec', namespace: 'default' },
      // no spec field → raw.spec undefined → ?? {} on line 56 → policyRef undefined → missing policyRef
    });
    const outcome = await controller.reconcile(REQ('no-spec-exec'));
    expect(outcome.reason).toContain('missing policyRef');
  });

  test('phase=Running skips Pending→Running transition patch (line 84 false branch)', async () => {
    cache.set('default', 'scale-up', COMPILED);
    applier.seed({
      ...makeExecution('already-running', { spec: { policyRef: { name: 'scale-up' }, metricValue: 95 } }),
      status: { phase: 'Running' },
    });

    const outcome = await controller.reconcile(REQ('already-running'));

    expect(outcome.reason).toContain('Succeeded');
    // No Running patch should have been emitted (phase was already Running)
    const runningPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Running',
    );
    expect(runningPatch).toBeUndefined();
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

  test('resolves policy from policyRef.namespace when it differs from execution namespace', async () => {
    // policyRef.namespace ?? namespace — exercises the explicit-namespace branch of the lookup.
    cache.set('policies', 'shared-policy', {
      namespace: 'policies',
      name: 'shared-policy',
      metric: 'latency',
      operator: '>',
      threshold: 500,
      duration: '1m',
      action: 'alert',
    });
    const execWithCrossNsRef: K8sObject = {
      apiVersion: API,
      kind: 'PolicyExecution',
      metadata: { name: 'cross-ns-exec', namespace: 'default' },
      spec: { policyRef: { name: 'shared-policy', namespace: 'policies' }, metricValue: 600 },
    };
    applier.seed(execWithCrossNsRef);

    const outcome = await controller.reconcile(REQ('cross-ns-exec'));

    expect(outcome.reason).toContain('Succeeded');
    const succeededPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Succeeded',
    );
    expect(succeededPatch).toBeDefined();
  });

  test('patchStatus apply() throws — reconcile still returns correct outcome', async () => {
    applier.seed(makeExecution('patch-throws', { spec: { policyRef: { name: 'scale-up' }, metricValue: 95 } }));
    cache.set('default', 'scale-up', COMPILED);
    const original = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'PolicyExecution') throw new Error('status subresource unavailable');
      return original(obj);
    };

    const outcome = await controller.reconcile(REQ('patch-throws'));

    expect(outcome.reason).toContain('Succeeded');
  });
});

describe('PolicyExecutionController — Ready condition', () => {
  let applier: InMemoryObjectApplier;
  let cache: PolicyCache;
  let controller: PolicyExecutionController;

  type ReadyCondition = { type: string; status: string; reason: string; message: string; lastTransitionTime: string };
  type StatusShape = { phase?: string; conditions?: ReadyCondition[] };

  function readyOf(patch: K8sObject | undefined): ReadyCondition | undefined {
    const status = (patch as { status?: StatusShape } | undefined)?.status;
    return status?.conditions?.find((c) => c.type === 'Ready');
  }

  function lastPatchWithPhase(phase: string): K8sObject | undefined {
    return [...applier.applied].reverse().find(
      (o: K8sObject) =>
        o.kind === 'PolicyExecution' &&
        ((o as { status?: StatusShape }).status?.phase === phase),
    );
  }

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    cache = new PolicyCache();
    controller = new PolicyExecutionController({ name: 'policy-execution', applier }, cache);
  });

  test('Succeeded phase patch carries Ready=True with reason=Succeeded', async () => {
    cache.set('default', 'scale-up', COMPILED);
    applier.seed(makeExecution('ok', { spec: { policyRef: { name: 'scale-up' }, metricValue: 95 } }));

    await controller.reconcile(REQ('ok'));

    const ready = readyOf(lastPatchWithPhase('Succeeded'));
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('True');
    expect(ready!.reason).toBe('Succeeded');
    expect(ready!.message).toContain('Condition met');
    expect(typeof ready!.lastTransitionTime).toBe('string');
  });

  test('Failed phase patch carries Ready=False with reason=Failed', async () => {
    cache.set('default', 'scale-up', COMPILED);
    applier.seed(makeExecution('nope', { spec: { policyRef: { name: 'scale-up' }, metricValue: 10 } }));

    await controller.reconcile(REQ('nope'));

    const ready = readyOf(lastPatchWithPhase('Failed'));
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Failed');
  });

  test('missing policyRef → Failed patch with Ready=False reason=Failed', async () => {
    applier.seed({ ...makeExecution('bad'), spec: {} });
    await controller.reconcile(REQ('bad'));

    const ready = readyOf(lastPatchWithPhase('Failed'));
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Failed');
    expect(ready!.message).toContain('policyRef');
  });

  test('Running transition patch carries Ready=False with reason=Running', async () => {
    cache.set('default', 'scale-up', COMPILED);
    // No metricValue — controller patches Running on first pass, then Succeeded with no metric → Succeeded.
    applier.seed(makeExecution('running-then-done'));

    await controller.reconcile(REQ('running-then-done'));

    const runningPatch = lastPatchWithPhase('Running');
    expect(runningPatch).toBeDefined();
    const ready = readyOf(runningPatch);
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Running');
  });

  test('policy not yet compiled → Pending patch with Ready=False reason=Pending', async () => {
    applier.seed(makeExecution('waiting'));
    // cache empty — falls into "Pending" branch.

    await controller.reconcile(REQ('waiting'));

    const pendingPatch = lastPatchWithPhase('Pending');
    expect(pendingPatch).toBeDefined();
    const ready = readyOf(pendingPatch);
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Pending');
    expect(ready!.message).toContain('Waiting for policy');
  });
});

describe('PolicyExecutionController — evaluate() operator branches', () => {
  let applier: InMemoryObjectApplier;
  let cache: PolicyCache;
  let controller: PolicyExecutionController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    cache = new PolicyCache();
    controller = new PolicyExecutionController({ name: 'policy-execution', applier }, cache);
  });

  type Case = { op: string; value: number; expectedPhase: 'Succeeded' | 'Failed' };
  const CASES: Case[] = [
    { op: '>=', value: 90, expectedPhase: 'Succeeded' },
    { op: '<',  value: 50, expectedPhase: 'Succeeded' },
    { op: '<=', value: 80, expectedPhase: 'Succeeded' },
    { op: '==', value: 80, expectedPhase: 'Succeeded' },
    { op: '!=', value: 81, expectedPhase: 'Succeeded' },
    { op: '???', value: 90, expectedPhase: 'Failed' },
  ];

  test.each(CASES)('operator "$op" with value $value → $expectedPhase', async ({ op, value, expectedPhase }) => {
    const compiled = {
      namespace: 'default', name: 'op-test', metric: 'cpu',
      operator: op, threshold: 80, duration: '0s', action: 'noop',
    } as unknown as CompiledPolicy;
    applier.seed(makeExecution('op-exec', { spec: { policyRef: { name: 'op-test' }, metricValue: value } }));
    cache.set('default', 'op-test', compiled);

    const outcome = await controller.reconcile(REQ('op-exec'));

    expect(outcome.reason).toContain(expectedPhase);
    const patch = applier.applied.find(
      (o: K8sObject) => o.kind === 'PolicyExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === expectedPhase,
    );
    expect(patch).toBeDefined();
  });
});
