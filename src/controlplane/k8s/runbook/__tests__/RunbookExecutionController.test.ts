import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { RunbookExecutionController } from '../RunbookExecutionController';
import { RunbookIndex } from '../RunbookController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import { EventRecorder } from '../../operator/EventRecorder';
import { CrdMetricEmitter } from '../../metrics/CrdMetricEmitter';
import { MetricsRegistry } from 'distributed-core';
import type { K8sObject } from '../../workload/types';

const API = 'distributed-core.dev/v1alpha1';

function makeExecution(name: string, extra: Partial<K8sObject> = {}): K8sObject {
  return {
    apiVersion: API,
    kind: 'RunbookExecution',
    metadata: { name, namespace: 'default', uid: `uid-${name}` },
    spec: { runbookRef: { name: 'incident-response' } },
    ...extra,
  };
}

const REQ = (name: string) => ({
  apiVersion: API,
  kind: 'RunbookExecution',
  namespace: 'default',
  name,
});

describe('RunbookExecutionController', () => {
  let applier: InMemoryObjectApplier;
  let index: RunbookIndex;
  let controller: RunbookExecutionController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    index = new RunbookIndex();
    const recorder = new EventRecorder(applier, 'test');
    controller = new RunbookExecutionController({
      name: 'runbook-execution',
      applier,
      index,
      recorder,
    });
  });

  test('returns not-found outcome when RunbookExecution is deleted', async () => {
    const outcome = await controller.reconcile(REQ('missing'));
    expect(outcome.reason).toContain('not found');
  });

  test.each(['Succeeded', 'Failed', 'Aborted'] as const)(
    'no-ops on already-terminal phase %s',
    async (phase) => {
      applier.seed({ ...makeExecution('done'), status: { phase } });
      const outcome = await controller.reconcile(REQ('done'));
      expect(outcome.reason).toContain('terminal');
      expect(applier.applied).toHaveLength(0);
    }
  );

  test('sets phase Failed when runbookRef is missing', async () => {
    applier.seed({ ...makeExecution('no-ref'), spec: {} });
    const outcome = await controller.reconcile(REQ('no-ref'));
    expect(outcome.reason).toContain('missing runbookRef');
    const failPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Failed',
    );
    expect(failPatch).toBeDefined();
  });

  test('requeues when referenced runbook is not yet indexed', async () => {
    applier.seed(makeExecution('exec-pending'));
    const outcome = await controller.reconcile(REQ('exec-pending'));
    expect(outcome.reason).toContain('not indexed');
    expect(outcome.requeueAfterMs).toBeGreaterThan(0);
  });

  test('resolves runbook from runbookRef.namespace when it differs from execution namespace', async () => {
    // runbookRef.namespace ?? namespace — exercises the explicit-namespace branch of the index lookup.
    index.set('ops', 'shared-runbook', {
      name: 'shared-runbook',
      namespace: 'ops',
      steps: [{ type: 'Kubectl', name: 'k', command: 'get pods' }],
      parameters: [],
      timeoutSeconds: 600,
    });
    applier.seed({
      ...makeExecution('cross-ns-exec'),
      spec: { runbookRef: { name: 'shared-runbook', namespace: 'ops' } },
    });

    const outcome = await controller.reconcile(REQ('cross-ns-exec'));

    // Should reach step execution (not the requeue-not-indexed path).
    expect(outcome.reason).not.toContain('not indexed');
    expect(outcome.requeueAfterMs).toBeUndefined();
  });

  test('transitions Pending → Running and requeues for Wait step', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response',
      namespace: 'default',
      steps: [{ type: 'Wait', name: 'pause', durationSeconds: 60 }],
      parameters: [],
      timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-wait'));

    const outcome = await controller.reconcile(REQ('exec-wait'));

    expect(outcome.requeueAfterMs).toBe(60_000);
    const runningPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Running',
    );
    expect(runningPatch).toBeDefined();
  });

  describe('step handlers', () => {
    function setRunbook(steps: Record<string, unknown>[]) {
      index.set('default', 'incident-response', {
        name: 'incident-response', namespace: 'default',
        steps, parameters: [], timeoutSeconds: 600,
      });
    }

    test('Scale step transitions to Failed when targetRef.name is missing', async () => {
      setRunbook([{ type: 'Scale', name: 'scale-bad', targetRef: {}, replicas: 3 }]);
      applier.seed(makeExecution('exec-scale-notarget'));

      const outcome = await controller.reconcile(REQ('exec-scale-notarget'));

      expect(outcome.reason).toContain('failed');
      const failedPatch = applier.applied.find(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          (o as { status?: { phase?: string } }).status?.phase === 'Failed',
      );
      expect(failedPatch).toBeDefined();
    });

    test('Scale step transitions to Failed when Workload does not exist', async () => {
      setRunbook([{ type: 'Scale', name: 'scale-nowl', targetRef: { name: 'ghost' }, replicas: 2 }]);
      applier.seed(makeExecution('exec-scale-nowl'));
      // Workload 'ghost' is not seeded → applier.get returns null.

      const outcome = await controller.reconcile(REQ('exec-scale-nowl'));

      expect(outcome.reason).toContain('failed');
      const failedPatch = applier.applied.find(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          (o as { status?: { phase?: string } }).status?.phase === 'Failed',
      );
      expect(failedPatch).toBeDefined();
    });

    test('Scale step patches Workload.spec.replicas', async () => {
      setRunbook([{ type: 'Scale', name: 'scale-up', targetRef: { name: 'my-app' }, replicas: 3 }]);
      applier.seed({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Workload',
        metadata: { name: 'my-app', namespace: 'default' },
        spec: { image: 'app:latest', replicas: 1 },
      });
      applier.seed(makeExecution('exec-scale'));

      await controller.reconcile(REQ('exec-scale'));

      const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'my-app');
      expect((wl!.spec as Record<string, unknown>)['replicas']).toBe(3);
    });

    test('Scale step uses targetRef.namespace when explicitly set (cross-namespace)', async () => {
      // targetRef.namespace = 'infra' → wlNs = 'infra', not execution namespace 'default'
      setRunbook([{ type: 'Scale', name: 'scale-cross', targetRef: { name: 'shared-svc', namespace: 'infra' }, replicas: 2 }]);
      applier.seed({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Workload',
        metadata: { name: 'shared-svc', namespace: 'infra' },
        spec: { image: 'svc:latest', replicas: 1 },
      });
      applier.seed(makeExecution('exec-cross-ns'));

      await controller.reconcile(REQ('exec-cross-ns'));

      const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'infra', 'shared-svc');
      expect((wl!.spec as Record<string, unknown>)['replicas']).toBe(2);
    });

    test('HTTP step calls fetch with the configured url and method', async () => {
      setRunbook([{ type: 'HTTP', name: 'notify', url: 'http://hook.test/ping', method: 'POST' }]);
      applier.seed(makeExecution('exec-http'));
      const spy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({ status: 200, ok: true } as Response);

      await controller.reconcile(REQ('exec-http'));

      expect(spy).toHaveBeenCalledWith('http://hook.test/ping', expect.objectContaining({ method: 'POST' }));
      spy.mockRestore();
    });

    test('HTTP step with missing url transitions execution to Failed', async () => {
      setRunbook([{ type: 'HTTP', name: 'no-url' }]);
      applier.seed(makeExecution('exec-http-nourl'));

      const outcome = await controller.reconcile(REQ('exec-http-nourl'));

      expect(outcome.reason).toContain('failed');
      const failedPatch = applier.applied.find(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          (o as { status?: { phase?: string } }).status?.phase === 'Failed',
      );
      expect(failedPatch).toBeDefined();
    });

    test('HTTP step defaults to GET when method is not specified', async () => {
      setRunbook([{ type: 'HTTP', name: 'get-default', url: 'http://example.test/status' }]);
      applier.seed(makeExecution('exec-http-get'));
      const spy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({ status: 200, ok: true } as Response);

      await controller.reconcile(REQ('exec-http-get'));

      expect(spy).toHaveBeenCalledWith('http://example.test/status', expect.objectContaining({ method: 'GET' }));
      spy.mockRestore();
    });

    test('Kubectl step with no command uses ?? "" fallback (line 207)', async () => {
      setRunbook([{ type: 'Kubectl', name: 'kubectl-no-cmd' }]); // no command field
      applier.seed(makeExecution('exec-kubectl-nocmd'));

      const outcome = await controller.reconcile(REQ('exec-kubectl-nocmd'));

      const resultsPatch = applier.applied.filter(
        (o: K8sObject) => o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (resultsPatch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      // command='' → output contains 'kubectl' and 'deferred'
      expect(output).toContain('kubectl');
      expect(output).toContain('deferred');
      expect(outcome.requeue).toBe(true);
    });

    test('Kubectl step records deferred output and requeues', async () => {
      setRunbook([{ type: 'Kubectl', name: 'kubectl-step', command: 'rollout status deploy/app' }]);
      applier.seed(makeExecution('exec-kubectl'));

      const outcome = await controller.reconcile(REQ('exec-kubectl'));

      expect(outcome.requeue).toBe(true);
      const resultsPatch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (resultsPatch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('kubectl');
      expect(output).toContain('deferred');
    });

    test('Conditional step takes ifTrue branch when condition matches', async () => {
      setRunbook([{
        type: 'Conditional', name: 'branch', condition: 'env == prod',
        ifTrue:  { type: 'Kubectl', name: 'prod-step', command: 'rollout restart deploy/app' },
        ifFalse: { type: 'Kubectl', name: 'dev-step',  command: 'get pods -n dev' },
      }]);
      applier.seed({ ...makeExecution('exec-true'), spec: { runbookRef: { name: 'incident-response' }, inputs: { env: 'prod' } } });

      await controller.reconcile(REQ('exec-true'));

      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('rollout restart');
    });

    test('Conditional step takes ifFalse branch when condition does not match', async () => {
      setRunbook([{
        type: 'Conditional', name: 'branch', condition: 'env == prod',
        ifTrue:  { type: 'Kubectl', name: 'prod-step', command: 'rollout restart deploy/app' },
        ifFalse: { type: 'Kubectl', name: 'dev-step',  command: 'get pods -n dev' },
      }]);
      applier.seed({ ...makeExecution('exec-false'), spec: { runbookRef: { name: 'incident-response' }, inputs: { env: 'staging' } } });

      await controller.reconcile(REQ('exec-false'));

      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('-n dev');
    });

    test('Conditional step with != operator takes ifFalse when both sides are equal', async () => {
      // evaluateCondition('env != prod', { env: 'prod' }) → neqMatch, 'prod' !== 'prod' = false → ifFalse
      setRunbook([{
        type: 'Conditional', name: 'branch', condition: 'env != prod',
        ifTrue:  { type: 'Kubectl', name: 'non-prod', command: 'deploy-staging' },
        ifFalse: { type: 'Kubectl', name: 'prod',     command: 'deploy-prod' },
      }]);
      applier.seed({ ...makeExecution('exec-neq-false'), spec: { runbookRef: { name: 'incident-response' }, inputs: { env: 'prod' } } });

      await controller.reconcile(REQ('exec-neq-false'));

      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('deploy-prod');
    });

    test('Conditional step with != operator takes ifTrue when condition is true', async () => {
      setRunbook([{
        type: 'Conditional', name: 'branch', condition: 'env != prod',
        ifTrue:  { type: 'Kubectl', name: 'non-prod', command: 'scale deploy/app --replicas=1' },
        ifFalse: { type: 'Kubectl', name: 'prod',     command: 'scale deploy/app --replicas=3' },
      }]);
      applier.seed({ ...makeExecution('exec-neq'), spec: { runbookRef: { name: 'incident-response' }, inputs: { env: 'staging' } } });

      await controller.reconcile(REQ('exec-neq'));

      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('--replicas=1');
    });

    test('Conditional step takes ifTrue via truthy-key fallback when input key is set', async () => {
      setRunbook([{
        type: 'Conditional', name: 'branch', condition: 'debug',
        ifTrue:  { type: 'Kubectl', name: 'debug-on',  command: 'get events --watch' },
        ifFalse: { type: 'Kubectl', name: 'debug-off', command: 'get pods' },
      }]);
      applier.seed({ ...makeExecution('exec-truthy'), spec: { runbookRef: { name: 'incident-response' }, inputs: { debug: 'true' } } });

      await controller.reconcile(REQ('exec-truthy'));

      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('--watch');
    });

    test('HTTP step with missing url throws and transitions execution to Failed', async () => {
      setRunbook([{ type: 'HTTP', name: 'bad-http' /* no url */ }]);
      applier.seed(makeExecution('exec-http-nourl'));

      const outcome = await controller.reconcile(REQ('exec-http-nourl'));

      expect(outcome.reason).toContain('failed');
      const failedPatch = applier.applied.find(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          (o as { status?: { phase?: string } }).status?.phase === 'Failed',
      );
      expect(failedPatch).toBeDefined();
    });

    test('HTTP step with no method field defaults to GET', async () => {
      setRunbook([{ type: 'HTTP', name: 'notify-get', url: 'http://hook.test/status' }]);
      applier.seed(makeExecution('exec-http-get'));
      const spy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({ status: 200, ok: true } as Response);

      await controller.reconcile(REQ('exec-http-get'));

      expect(spy).toHaveBeenCalledWith('http://hook.test/status', expect.objectContaining({ method: 'GET' }));
      spy.mockRestore();
    });

    test('Kubectl step records deferred output in stepResults', async () => {
      setRunbook([{ type: 'Kubectl', name: 'k-step', command: 'get pods -n default' }]);
      applier.seed(makeExecution('exec-kubectl-direct'));

      await controller.reconcile(REQ('exec-kubectl-direct'));

      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('deferred');
      expect(output).toContain('get pods -n default');
    });

    test('Conditional step with false condition and no ifFalse branch succeeds with no-branch output', async () => {
      setRunbook([{
        type: 'Conditional', name: 'branch', condition: 'env == prod',
        ifTrue: { type: 'Kubectl', name: 'prod-step', command: 'rollout restart deploy/app' },
        // no ifFalse defined
      }]);
      applier.seed({ ...makeExecution('exec-no-false'), spec: { runbookRef: { name: 'incident-response' }, inputs: { env: 'staging' } } });

      const outcome = await controller.reconcile(REQ('exec-no-false'));

      expect(outcome.reason).not.toContain('failed');
      const patch = applier.applied.filter(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
      ).at(-1);
      const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
      expect(output).toContain('no branch defined');
    });

    test('unknown step type transitions execution to Failed', async () => {
      setRunbook([{ type: 'Webhook', name: 'bad-step', url: 'http://hook.test' }]);
      applier.seed(makeExecution('exec-unknown-type'));

      const outcome = await controller.reconcile(REQ('exec-unknown-type'));

      expect(outcome.reason).toContain('failed');
      const failedPatch = applier.applied.find(
        (o: K8sObject) =>
          o.kind === 'RunbookExecution' &&
          (o as { status?: { phase?: string } }).status?.phase === 'Failed',
      );
      expect(failedPatch).toBeDefined();
    });
  });

  test('?? {} fallback: execution without spec transitions to Failed (missing runbookRef)', async () => {
    // raw.spec is undefined → ?? {} kicks in (line 74); runbookRef is then also undefined
    applier.seed({
      apiVersion: API, kind: 'RunbookExecution',
      metadata: { name: 'no-spec', namespace: 'default', uid: 'uid-no-spec' },
    });
    const outcome = await controller.reconcile(REQ('no-spec'));
    expect(outcome.reason).toContain('missing runbookRef');
    const failPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Failed',
    );
    expect(failPatch).toBeDefined();
  });

  test('Pending → Succeeded when runbook has 0 steps (empty currentStep via false branch line 103)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [], parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-empty-steps'));

    const outcome = await controller.reconcile(REQ('exec-empty-steps'));

    expect(outcome.reason).toContain('all steps done');
    const succeededPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Succeeded',
    );
    expect(succeededPatch).toBeDefined();
  });

  test('Wait step without durationSeconds defaults secs to 0 (line 175 ?? 0 fallback)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{ type: 'Wait', name: 'no-duration' }], parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-wait-nodur'));

    const outcome = await controller.reconcile(REQ('exec-wait-nodur'));

    // requeueAfterMs = 0 * 1000 = 0; falls through to requeue=true path
    expect(outcome.requeue).toBe(true);
  });

  test('Conditional step ?? {} and ?? "" fallbacks: missing inputs and undefined key (lines 213, 272)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{
        type: 'Conditional', name: 'check',
        condition: 'env == prod',
        ifTrue: { type: 'Kubectl', name: 'prod-cmd', command: 'get pods' },
      }],
      parameters: [], timeoutSeconds: 600,
    });
    // No inputs in spec → execSpec['inputs'] ?? {} kicks in (line 213)
    // inputs['env'] is undefined → ?? '' kicks in on line 272 → '' === 'prod' → false
    applier.seed(makeExecution('exec-no-inputs'));

    const outcome = await controller.reconcile(REQ('exec-no-inputs'));

    // condition is false, no ifFalse branch → 'no branch defined' output
    const resultsPatch = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
    ).at(-1);
    const output = (resultsPatch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
    expect(output).toContain('no branch');
    expect(outcome.requeue).toBe(true);
  });

  test('patchStatus best-effort: status patch failure does not block reconcile (catch {} handler)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{ type: 'Kubectl', name: 'k', command: 'get pods' }], parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-patch-fail'));
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj) => {
      if ((obj as { kind?: string }).kind === 'RunbookExecution') throw new Error('patch refused');
      return originalApply(obj);
    };

    const outcome = await controller.reconcile(REQ('exec-patch-fail'));

    expect(outcome).toBeDefined();
    applier.apply = originalApply;
  });

  test('catch block uses String(err) when thrown value is not an Error instance (line 139 false branch)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{ type: 'Wait', name: 'step', durationSeconds: 10 }], parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-str-throw'));
    // Throw a plain string (not Error) from executeStep to exercise String(err) branch
    jest.spyOn(
      controller as unknown as { executeStep: () => Promise<void> },
      'executeStep',
    ).mockRejectedValueOnce('plain string error' as unknown as Error);

    const outcome = await controller.reconcile(REQ('exec-str-throw'));

    expect(outcome.reason).toContain('failed');
    expect(outcome.reason).toContain('plain string error');
  });

  test('step with no type and no name: stepType=Unknown, stepName=Unknown-0, executeStep type="" → Failed (lines 127,128,171)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{}], parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-no-type-name'));

    const outcome = await controller.reconcile(REQ('exec-no-type-name'));

    // type='' in executeStep → default case → throw → Failed
    expect(outcome.reason).toContain('failed');
    const failedPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Failed',
    );
    expect(failedPatch).toBeDefined();
  });

  test('Pending patch uses "step-0" currentStep when first step has no type (line 103 inner ?? fallback)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{ name: 'no-type-first' }], // step exists but has no type → ['type'] ?? 'step-0'
      parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-first-notype'));

    await controller.reconcile(REQ('exec-first-notype'));

    const runningPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Running',
    );
    expect((runningPatch as { status: { currentStep: string } }).status.currentStep).toBe('step-0');
  });

  describe('Scale step branch gaps', () => {
    function setScaleRunbook(step: Record<string, unknown>) {
      index.set('default', 'incident-response', {
        name: 'incident-response', namespace: 'default',
        steps: [step], parameters: [], timeoutSeconds: 600,
      });
    }

    test('Scale step defaults replicas to 1 when replicas is absent (line 181 ?? 1)', async () => {
      setScaleRunbook({ type: 'Scale', name: 'scale-default', targetRef: { name: 'my-app' } });
      applier.seed({
        apiVersion: API, kind: 'Workload',
        metadata: { name: 'my-app', namespace: 'default' },
        spec: { replicas: 5 },
      });
      applier.seed(makeExecution('exec-scale-noreplicas'));

      await controller.reconcile(REQ('exec-scale-noreplicas'));

      const wl = await applier.get(API, 'Workload', 'default', 'my-app');
      expect((wl!.spec as Record<string, unknown>)['replicas']).toBe(1);
    });

    test('Scale step spreads ?? {} when Workload has no spec (line 186)', async () => {
      setScaleRunbook({ type: 'Scale', name: 'scale-bare', targetRef: { name: 'bare-wl' }, replicas: 3 });
      applier.seed({
        apiVersion: API, kind: 'Workload',
        metadata: { name: 'bare-wl', namespace: 'default' },
        // no spec field → (wl.spec as object) ?? {} → {} spread
      });
      applier.seed(makeExecution('exec-scale-nospec'));

      await controller.reconcile(REQ('exec-scale-nospec'));

      const wl = await applier.get(API, 'Workload', 'default', 'bare-wl');
      expect((wl!.spec as Record<string, unknown>)['replicas']).toBe(3);
    });
  });

  test('Conditional step with no condition field defaults to "" → evaluates false (line 212 ?? "")', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{
        type: 'Conditional', name: 'no-cond',
        // no condition field → step['condition'] ?? '' → ''
        ifTrue: { type: 'Kubectl', name: 'cmd', command: 'get pods' },
      }],
      parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-no-cond'));

    const outcome = await controller.reconcile(REQ('exec-no-cond'));

    const resultsPatch = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
    ).at(-1);
    const output = (resultsPatch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
    expect(output).toContain('no branch');
    expect(outcome.requeue).toBe(true);
  });

  test('!= condition with missing input key uses ?? "" fallback → "" !== value → conditionMet (line 274)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{
        type: 'Conditional', name: 'neq-missing',
        condition: 'env != prod',
        ifTrue:  { type: 'Kubectl', name: 'not-prod', command: 'get pods -n staging' },
        ifFalse: { type: 'Kubectl', name: 'is-prod',  command: 'get pods -n prod' },
      }],
      parameters: [], timeoutSeconds: 600,
    });
    // inputs missing → {} → inputs['env'] ?? '' → '' !== 'prod' → true → ifTrue
    applier.seed(makeExecution('exec-neq-missing'));

    await controller.reconcile(REQ('exec-neq-missing'));

    const patch = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        ((o as { status?: { stepResults?: unknown[] } }).status?.stepResults ?? []).length > 0,
    ).at(-1);
    const output = (patch!.status as { stepResults: Array<{ output?: string }> }).stepResults[0]?.output ?? '';
    expect(output).toContain('-n staging');
  });

  test('next step without type uses ?? "step-N" in advancement patch (line 152 inner fallback)', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [
        { type: 'Wait', name: 'pause', durationSeconds: 0 },
        { name: 'no-type-second' }, // next step has no type → nextStep['type'] ?? 'step-1'
      ],
      parameters: [], timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-next-notype'));

    await controller.reconcile(REQ('exec-next-notype'));

    const statusPatch = applier.applied.filter(
      (o: K8sObject) => o.kind === 'RunbookExecution' &&
        (o as { status?: { currentStepIndex?: number } }).status?.currentStepIndex === 1,
    ).at(-1);
    expect((statusPatch as { status: { currentStep: string } }).status.currentStep).toBe('step-1');
  });

  test('sets phase Failed when execution exceeds timeoutSeconds', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response', namespace: 'default',
      steps: [{ type: 'Kubectl', name: 'k', command: 'get pods' }],
      parameters: [], timeoutSeconds: 600,
    });
    // startedAt 1000s ago — well past the 600s timeout
    const startedAt = new Date(Date.now() - 1_000_000).toISOString();
    applier.seed({
      ...makeExecution('exec-timeout'),
      status: { phase: 'Running', startedAt, currentStepIndex: 0, stepResults: [] },
    });

    const outcome = await controller.reconcile(REQ('exec-timeout'));

    expect(outcome.reason).toContain('timed out');
    const failedPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Failed',
    );
    expect(failedPatch).toBeDefined();
  });

  test('sets phase Succeeded when all steps are complete', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response',
      namespace: 'default',
      steps: [{ type: 'Kubectl', name: 'k', command: 'get pods' }],
      parameters: [],
      timeoutSeconds: 600,
    });
    // Seed with currentStepIndex already at end (1 == steps.length).
    applier.seed({
      ...makeExecution('exec-done'),
      status: {
        phase: 'Running',
        startedAt: new Date().toISOString(),
        currentStepIndex: 1,
        stepResults: [],
      },
    });

    const outcome = await controller.reconcile(REQ('exec-done'));

    expect(outcome.reason).toContain('all steps done');
    const succeededPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'RunbookExecution' &&
        (o as { status?: { phase?: string } }).status?.phase === 'Succeeded',
    );
    expect(succeededPatch).toBeDefined();
  });

  test('patchStatus apply() throws — reconcile still returns step-done outcome', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response',
      namespace: 'default',
      steps: [{ type: 'Kubectl', name: 'cleanup', command: 'delete pods' }],
      parameters: [],
      timeoutSeconds: 600,
    });
    applier.seed(makeExecution('patch-throws'));
    applier.apply = async (_obj: K8sObject) => {
      throw new Error('status subresource unavailable');
    };

    const outcome = await controller.reconcile(REQ('patch-throws'));

    expect(outcome.reason).toContain('advancing');
  });

  describe('CrdMetricEmitter integration', () => {
    let emitter: CrdMetricEmitter;
    let onRunbookExecutionSpy: jest.SpiedFunction<CrdMetricEmitter['onRunbookExecution']>;
    let emittingController: RunbookExecutionController;

    beforeEach(() => {
      emitter = new CrdMetricEmitter(new MetricsRegistry('test', { namespace: 'dcore' }));
      onRunbookExecutionSpy = jest.spyOn(emitter, 'onRunbookExecution');
      const recorder = new EventRecorder(applier, 'test');
      emittingController = new RunbookExecutionController({
        name: 'runbook-execution',
        applier,
        index,
        recorder,
        emitter,
      });
    });

    test('emits result=Succeeded once when all steps complete', async () => {
      index.set('default', 'incident-response', {
        name: 'incident-response',
        namespace: 'default',
        steps: [{ type: 'Kubectl', name: 'cleanup', command: 'delete pods' }],
        parameters: [],
        timeoutSeconds: 600,
      });
      applier.seed({
        ...makeExecution('done'),
        status: {
          phase: 'Running',
          startedAt: new Date().toISOString(),
          currentStepIndex: 1,
          stepResults: [],
        },
      });

      const outcome = await emittingController.reconcile(REQ('done'));

      expect(outcome.reason).toContain('all steps done');
      expect(onRunbookExecutionSpy).toHaveBeenCalledTimes(1);
      expect(onRunbookExecutionSpy).toHaveBeenCalledWith({
        runbook: 'incident-response', namespace: 'default', result: 'Succeeded',
      });
    });

    test('emits result=Failed when a step throws', async () => {
      index.set('default', 'incident-response', {
        name: 'incident-response',
        namespace: 'default',
        // Scale step with no targetRef.name → throws inside executeStep.
        steps: [{ type: 'Scale', name: 'bad-scale' }],
        parameters: [],
        timeoutSeconds: 600,
      });
      applier.seed(makeExecution('failing'));

      const outcome = await emittingController.reconcile(REQ('failing'));

      expect(outcome.reason).toContain('failed');
      expect(onRunbookExecutionSpy).toHaveBeenCalledTimes(1);
      expect(onRunbookExecutionSpy).toHaveBeenCalledWith({
        runbook: 'incident-response', namespace: 'default', result: 'Failed',
      });
    });

    test('emits result=Failed when execution times out', async () => {
      index.set('default', 'incident-response', {
        name: 'incident-response',
        namespace: 'default',
        steps: [{ type: 'Wait', durationSeconds: 1 }],
        parameters: [],
        timeoutSeconds: 0, // any startedAt older than now is past the timeout
      });
      applier.seed({
        ...makeExecution('timeout'),
        status: {
          phase: 'Running',
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          currentStepIndex: 0,
          stepResults: [],
        },
      });

      const outcome = await emittingController.reconcile(REQ('timeout'));

      expect(outcome.reason).toContain('timed out');
      expect(onRunbookExecutionSpy).toHaveBeenCalledTimes(1);
      expect(onRunbookExecutionSpy).toHaveBeenCalledWith({
        runbook: 'incident-response', namespace: 'default', result: 'Failed',
      });
    });

    test('does not emit on Pending → Running transition (only terminal phases counted)', async () => {
      index.set('default', 'incident-response', {
        name: 'incident-response',
        namespace: 'default',
        steps: [{ type: 'Wait', durationSeconds: 5 }],
        parameters: [],
        timeoutSeconds: 600,
      });
      applier.seed(makeExecution('starting'));

      await emittingController.reconcile(REQ('starting'));

      expect(onRunbookExecutionSpy).not.toHaveBeenCalled();
    });

    test('does not re-emit on reconcile of an already-terminal execution', async () => {
      applier.seed({
        ...makeExecution('already-done'),
        status: { phase: 'Succeeded' },
      });

      await emittingController.reconcile(REQ('already-done'));

      expect(onRunbookExecutionSpy).not.toHaveBeenCalled();
    });

    test('does not emit when spec.runbookRef.name is missing (no runbook label available)', async () => {
      applier.seed({ ...makeExecution('no-ref'), spec: {} });

      await emittingController.reconcile(REQ('no-ref'));

      expect(onRunbookExecutionSpy).not.toHaveBeenCalled();
    });
  });
});

describe('RunbookExecutionController — Ready condition', () => {
  let applier: InMemoryObjectApplier;
  let index: RunbookIndex;
  let controller: RunbookExecutionController;

  type ReadyCondition = { type: string; status: string; reason: string; message: string; lastTransitionTime: string };
  type StatusShape = { phase?: string; conditions?: ReadyCondition[] };

  function readyOf(patch: K8sObject | undefined): ReadyCondition | undefined {
    const status = (patch as { status?: StatusShape } | undefined)?.status;
    return status?.conditions?.find((c) => c.type === 'Ready');
  }

  function lastPatchWithPhase(phase: string): K8sObject | undefined {
    return [...applier.applied].reverse().find(
      (o: K8sObject) =>
        o.kind === 'RunbookExecution' &&
        (o as { status?: StatusShape }).status?.phase === phase,
    );
  }

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    index = new RunbookIndex();
    const recorder = new EventRecorder(applier, 'test');
    controller = new RunbookExecutionController({
      name: 'runbook-execution',
      applier,
      index,
      recorder,
    });
  });

  test('Succeeded terminal patch carries Ready=True with reason=Succeeded', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response',
      namespace: 'default',
      steps: [{ type: 'Kubectl', name: 'k', command: 'get pods' }],
      parameters: [],
      timeoutSeconds: 600,
    });
    // Seed with Running phase past the last step so the next reconcile patches Succeeded.
    applier.seed({
      ...makeExecution('exec-ok'),
      status: { phase: 'Running', currentStepIndex: 1, startedAt: new Date().toISOString(), stepResults: [] },
    });

    await controller.reconcile(REQ('exec-ok'));

    const ready = readyOf(lastPatchWithPhase('Succeeded'));
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('True');
    expect(ready!.reason).toBe('Succeeded');
    expect(typeof ready!.lastTransitionTime).toBe('string');
  });

  test('Failed terminal patch (missing runbookRef) carries Ready=False reason=Failed', async () => {
    applier.seed({ ...makeExecution('bad'), spec: {} });
    await controller.reconcile(REQ('bad'));

    const ready = readyOf(lastPatchWithPhase('Failed'));
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Failed');
  });

  test('Running transition patch carries Ready=False with reason=Running', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response',
      namespace: 'default',
      steps: [{ type: 'Wait', name: 'pause', durationSeconds: 60 }],
      parameters: [],
      timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-wait'));

    await controller.reconcile(REQ('exec-wait'));

    const runningPatch = lastPatchWithPhase('Running');
    expect(runningPatch).toBeDefined();
    const ready = readyOf(runningPatch);
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Running');
  });

  test('Pending patch (runbook not indexed) carries Ready=False reason=Pending', async () => {
    applier.seed(makeExecution('waiting'));
    // index empty — controller patches Pending with "Waiting for runbook" message.

    await controller.reconcile(REQ('waiting'));

    const pendingPatch = lastPatchWithPhase('Pending');
    expect(pendingPatch).toBeDefined();
    const ready = readyOf(pendingPatch);
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Pending');
    expect(ready!.message).toContain('Waiting for runbook');
  });

  test('Failed terminal patch (step failure) carries Ready=False reason=Failed with step message', async () => {
    index.set('default', 'incident-response', {
      name: 'incident-response',
      namespace: 'default',
      steps: [{ type: 'Scale', name: 'scale-bad', targetRef: {}, replicas: 3 }],
      parameters: [],
      timeoutSeconds: 600,
    });
    applier.seed(makeExecution('exec-fail-step'));

    await controller.reconcile(REQ('exec-fail-step'));

    const ready = readyOf(lastPatchWithPhase('Failed'));
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('Failed');
  });
});
