import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { RunbookExecutionController } from '../RunbookExecutionController';
import { RunbookIndex } from '../RunbookController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import { EventRecorder } from '../../operator/EventRecorder';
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
});
