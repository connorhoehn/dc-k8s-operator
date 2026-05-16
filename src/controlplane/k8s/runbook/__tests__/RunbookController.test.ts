import { describe, test, expect, beforeEach } from '@jest/globals';
import { RunbookController, RunbookIndex } from '../RunbookController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';

describe('RunbookController', () => {
  let applier: InMemoryObjectApplier;
  let index: RunbookIndex;
  let controller: RunbookController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    index = new RunbookIndex();
    controller = new RunbookController(
      {
        name: 'runbook',
        applier,
      },
      index
    );
  });

  test('reconcile validates and indexes valid Runbook', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: {
        name: 'incident-response',
        namespace: 'default',
      },
      spec: {
        steps: [
          {
            type: 'Wait',
            name: 'pause',
            durationSeconds: 30,
          },
          {
            type: 'Scale',
            name: 'scale-up',
            targetRef: { kind: 'Deployment', name: 'web' },
            replicas: 5,
          },
        ],
        timeoutSeconds: 300,
      },
    };
    applier.seed(runbook);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'incident-response',
    });

    expect(outcome.reason).toContain('indexed 2 steps');
    const parsed = index.get('default', 'incident-response');
    expect(parsed).toBeDefined();
    expect(parsed?.steps).toHaveLength(2);
    expect(parsed?.timeoutSeconds).toBe(300);
  });

  test('reconcile rejects Runbook with unknown step type', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: {
        name: 'bad-type',
        namespace: 'default',
      },
      spec: {
        steps: [
          {
            type: 'UnknownStepType',
            name: 'mystery-step',
          },
        ],
      },
    };
    applier.seed(runbook);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'bad-type',
    });

    expect(outcome.reason).toContain('validation failed');
    expect(index.get('default', 'bad-type')).toBeUndefined();
  });

  test('reconcile rejects Runbook with missing required fields', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: {
        name: 'missing-fields',
        namespace: 'default',
      },
      spec: {
        steps: [
          {
            type: 'HTTP',
            name: 'webhook',
            // Missing required 'url' field
          },
        ],
      },
    };
    applier.seed(runbook);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'missing-fields',
    });

    expect(outcome.reason).toContain('validation failed');
    expect(index.get('default', 'missing-fields')).toBeUndefined();
  });

  test('reconcile rejects Runbook when step has no type field', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: { name: 'no-type', namespace: 'default' },
      spec: { steps: [{ name: 'mystery-step' }] }, // no 'type' key
    });

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Runbook', namespace: 'default', name: 'no-type',
    });

    expect(outcome.reason).toContain('validation failed');
    expect(index.get('default', 'no-type')).toBeUndefined();
  });

  test('reconcile evicts deleted Runbook from index', async () => {
    index.set('default', 'to-delete', {
      name: 'to-delete',
      namespace: 'default',
      steps: [{ type: 'Wait', name: 'wait', durationSeconds: 10 }],
      parameters: [],
      timeoutSeconds: 600,
    });

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'to-delete',
    });

    expect(outcome.reason).toContain('not found');
    expect(index.get('default', 'to-delete')).toBeUndefined();
  });

  test('reconcile handles all step types correctly', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: {
        name: 'all-steps',
        namespace: 'default',
      },
      spec: {
        steps: [
          { type: 'Wait', name: 'wait', durationSeconds: 5 },
          { type: 'Scale', name: 'scale', targetRef: { kind: 'Deployment', name: 'api' }, replicas: 3 },
          { type: 'HTTP', name: 'webhook', url: 'https://example.com/hook' },
          { type: 'Kubectl', name: 'kubectl', command: 'get pods' },
          { type: 'Conditional', name: 'if-check', condition: 'true', ifTrue: ['step1'] },
        ],
      },
    };
    applier.seed(runbook);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'all-steps',
    });

    expect(outcome.reason).toContain('indexed 5 steps');
    const parsed = index.get('default', 'all-steps');
    expect(parsed?.steps).toHaveLength(5);
  });

  test('reconcile sets Ready condition when valid', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: {
        name: 'valid-runbook',
        namespace: 'default',
      },
      spec: {
        steps: [
          { type: 'Wait', name: 'pause', durationSeconds: 10 },
        ],
      },
    };
    applier.seed(runbook);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'valid-runbook',
    });

    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Runbook' && (o as { spec: { status?: unknown } }).spec?.status
    );
    expect(statusUpdates.length).toBeGreaterThan(0);
  });

  test('reconcile with 0 steps indexes runbook successfully', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: { name: 'empty-runbook', namespace: 'default' },
      spec: { steps: [] },
    });

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'empty-runbook',
    });

    expect(outcome.reason).toContain('indexed 0 steps');
    const parsed = index.get('default', 'empty-runbook');
    expect(parsed).toBeDefined();
    expect(parsed?.steps).toHaveLength(0);
  });

  test('runbook without spec falls back to {} and [] (lines 95-96 spec??{} steps??[])', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: { name: 'no-spec-runbook', namespace: 'default' },
      // no spec field → raw.spec undefined → ?? {} on line 95; steps undefined → ?? [] on line 96
    });

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'no-spec-runbook',
    });

    expect(outcome.reason).toContain('indexed 0 steps');
    const parsed = index.get('default', 'no-spec-runbook');
    expect(parsed).toBeDefined();
    expect(parsed?.steps).toHaveLength(0);
  });

  test('reconcile handles parameters and uses default timeout', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: {
        name: 'with-params',
        namespace: 'default',
      },
      spec: {
        parameters: [
          { name: 'replicas', type: 'integer', default: 3 },
        ],
        steps: [
          { type: 'Wait', name: 'wait', durationSeconds: 5 },
        ],
      },
    };
    applier.seed(runbook);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'with-params',
    });

    const parsed = index.get('default', 'with-params');
    expect(parsed?.parameters).toHaveLength(1);
    expect(parsed?.timeoutSeconds).toBe(600); // default
  });

  test('patchCondition apply() throws — reconcile still indexes runbook', async () => {
    const runbook: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      metadata: { name: 'patch-throws', namespace: 'default' },
      spec: {
        steps: [{ type: 'Wait', name: 'pause', durationSeconds: 5 }],
      },
    };
    applier.seed(runbook);
    const original = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Runbook') throw new Error('status subresource unavailable');
      return original(obj);
    };

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Runbook',
      namespace: 'default',
      name: 'patch-throws',
    });

    expect(outcome.reason).toContain('indexed');
    expect(index.get('default', 'patch-throws')).toBeDefined();
  });
});
