import { describe, test, expect, beforeEach } from '@jest/globals';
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
});
