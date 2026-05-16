import { describe, test, expect, beforeEach } from '@jest/globals';
import { ScalingPolicyController } from '../ScalingPolicyController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';
import type { ScalingPolicy } from '../types';

const API = 'distributed-core.dev/v1alpha1';

function makePolicy(name: string, mode: 'manual' | 'hpa', extra: Partial<ScalingPolicy['spec']> = {}): K8sObject {
  return {
    apiVersion: API,
    kind: 'ScalingPolicy',
    metadata: { name, namespace: 'default', uid: `uid-${name}` },
    spec: { workload: 'my-workload', maxReplicas: 5, mode, ...extra },
  };
}

function makeWorkload(name: string, stateful = false): K8sObject {
  return {
    apiVersion: API,
    kind: 'Workload',
    metadata: { name, namespace: 'default' },
    spec: { stateful },
  };
}

const REQ = (name: string) => ({ apiVersion: API, kind: 'ScalingPolicy', namespace: 'default', name });

describe('ScalingPolicyController', () => {
  let applier: InMemoryObjectApplier;
  let controller: ScalingPolicyController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    controller = new ScalingPolicyController({ name: 'scaling-policy', applier });
  });

  test('returns not-found outcome when ScalingPolicy is deleted', async () => {
    const outcome = await controller.reconcile(REQ('missing'));
    expect(outcome.reason).toContain('not found');
  });

  test('manual mode patches Workload replicas and sets Ready=True', async () => {
    applier.seed(makePolicy('manual-pol', 'manual', { replicas: 3 }));
    applier.seed(makeWorkload('my-workload'));

    const outcome = await controller.reconcile(REQ('manual-pol'));

    expect(outcome.reason).toContain('reconciled');
    const workloadPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o.spec as { replicas?: number })?.replicas === 3,
    );
    expect(workloadPatch).toBeDefined();

    const readyPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'ScalingPolicy' &&
        (o.spec as { status?: { conditions?: Array<{ type: string; status: string }> } })
          ?.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'),
    );
    expect(readyPatch).toBeDefined();
  });

  test('manual mode sets Ready=False and requeues when Workload is missing', async () => {
    applier.seed(makePolicy('manual-no-wl', 'manual'));
    // Workload NOT seeded → reconcileManual throws.

    const outcome = await controller.reconcile(REQ('manual-no-wl'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    const failPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'ScalingPolicy' &&
        (o.spec as { status?: { conditions?: Array<{ type: string; status: string }> } })
          ?.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'False'),
    );
    expect(failPatch).toBeDefined();
  });

  test('hpa mode applies HPA and sets Ready=True', async () => {
    applier.seed(makePolicy('hpa-pol', 'hpa'));
    applier.seed(makeWorkload('my-workload', false)); // Deployment target

    const outcome = await controller.reconcile(REQ('hpa-pol'));

    expect(outcome.reason).toContain('reconciled');
    const hpa = applier.applied.find((o: K8sObject) => o.kind === 'HorizontalPodAutoscaler');
    expect(hpa).toBeDefined();

    const readyPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'ScalingPolicy' &&
        (o.spec as { status?: { conditions?: Array<{ type: string; status: string }> } })
          ?.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'),
    );
    expect(readyPatch).toBeDefined();
  });

  test('hpa mode targets StatefulSet when Workload is stateful', async () => {
    applier.seed(makePolicy('hpa-stateful', 'hpa'));
    applier.seed(makeWorkload('my-workload', true)); // StatefulSet target

    await controller.reconcile(REQ('hpa-stateful'));

    const hpa = applier.applied.find((o: K8sObject) => o.kind === 'HorizontalPodAutoscaler');
    expect(hpa).toBeDefined();
    const scaleRef = (hpa?.spec as { scaleTargetRef?: { kind?: string } })?.scaleTargetRef;
    expect(scaleRef?.kind).toBe('StatefulSet');
  });

  test('hpa mode defaults scaleTargetRef to Deployment when Workload is absent', async () => {
    applier.seed(makePolicy('hpa-no-wl', 'hpa'));
    // Workload NOT seeded — applier.get returns null → workloadKind falls back to Deployment

    const outcome = await controller.reconcile(REQ('hpa-no-wl'));

    expect(outcome.reason).toContain('reconciled');
    const hpa = applier.applied.find((o: K8sObject) => o.kind === 'HorizontalPodAutoscaler');
    expect(hpa).toBeDefined();
    const scaleRef = (hpa?.spec as { scaleTargetRef?: { kind?: string } })?.scaleTargetRef;
    expect(scaleRef?.kind).toBe('Deployment');
  });

  test('defaults to hpa mode when spec.mode is undefined', async () => {
    // mode ?? 'hpa' — spec.mode is unset, so the hpa path is taken.
    const policyNoMode: K8sObject = {
      apiVersion: API,
      kind: 'ScalingPolicy',
      metadata: { name: 'no-mode', namespace: 'default' },
      spec: { workload: 'my-workload', maxReplicas: 5 }, // no mode field
    };
    applier.seed(policyNoMode);
    applier.seed(makeWorkload('my-workload'));

    const outcome = await controller.reconcile(REQ('no-mode'));

    expect(outcome.reason).toContain('reconciled');
    const hpa = applier.applied.find((o: K8sObject) => o.kind === 'HorizontalPodAutoscaler');
    expect(hpa).toBeDefined();
  });

  test('hpa mode sets Ready=False and requeues when HPA apply throws', async () => {
    applier.seed(makePolicy('hpa-fail', 'hpa'));
    applier.seed(makeWorkload('my-workload'));
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'HorizontalPodAutoscaler') throw new Error('quota exceeded');
      return originalApply(obj);
    };

    const outcome = await controller.reconcile(REQ('hpa-fail'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    const failPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'ScalingPolicy' &&
        (o.spec as { status?: { conditions?: Array<{ type: string; status: string }> } })
          ?.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'False'),
    );
    expect(failPatch).toBeDefined();
  });

  test('manual mode uses minReplicas when replicas is absent', async () => {
    // targetReplicas = policy.spec.replicas ?? policy.spec.minReplicas ?? 1
    // This exercises the minReplicas fallback branch.
    applier.seed(makePolicy('manual-minreplicas', 'manual', { minReplicas: 2 }));
    applier.seed(makeWorkload('my-workload'));

    const outcome = await controller.reconcile(REQ('manual-minreplicas'));

    expect(outcome.reason).toContain('reconciled');
    const workloadPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o.spec as { replicas?: number })?.replicas === 2,
    );
    expect(workloadPatch).toBeDefined();
  });

  test('patchCondition apply() throws — reconcile still returns correct outcome', async () => {
    applier.seed(makePolicy('patch-throws', 'manual'));
    applier.seed(makeWorkload('my-workload'));
    const original = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'ScalingPolicy') throw new Error('status subresource unavailable');
      return original(obj);
    };

    const outcome = await controller.reconcile(REQ('patch-throws'));

    expect(outcome.reason).toContain('reconciled');
  });

  test('catch block uses String(err) when a non-Error value is thrown (String(err) branch)', async () => {
    applier.seed(makePolicy('non-error-throw', 'hpa'));
    applier.seed(makeWorkload('my-workload'));
    const original = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      if (obj.kind === 'HorizontalPodAutoscaler') throw 'quota string error';
      return original(obj);
    };

    const outcome = await controller.reconcile(REQ('non-error-throw'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    expect(outcome.reason).toContain('quota string error');
  });
});
