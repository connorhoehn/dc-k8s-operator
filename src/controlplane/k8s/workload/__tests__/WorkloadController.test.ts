import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { WorkloadController } from '../WorkloadController';
import { CrdMetricEmitter } from '../../metrics/CrdMetricEmitter';
import { MetricsRegistry } from 'distributed-core';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject, Workload } from '../types';

const API = 'distributed-core.dev/v1alpha1';

function makeWorkload(name: string, extra: Partial<Workload['spec']> = {}): Workload {
  return {
    apiVersion: API,
    kind: 'Workload',
    metadata: { name, namespace: 'default', uid: `uid-${name}`, generation: 1 },
    spec: { image: 'app:latest', replicas: 1, ...extra },
  };
}

const REQ = (name: string) => ({ apiVersion: API, kind: 'Workload', namespace: 'default', name });

function readyCondition(o: K8sObject): { status: string; reason: string } | undefined {
  const conditions = (o.status as { conditions?: Array<{ type: string; status: string; reason: string }> })?.conditions;
  return conditions?.find((c) => c.type === 'Ready');
}

describe('WorkloadController', () => {
  let applier: InMemoryObjectApplier;
  let controller: WorkloadController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    controller = new WorkloadController({ name: 'workload', applier });
  });

  test('returns not-found outcome and makes no apply calls when Workload is deleted', async () => {
    const outcome = await controller.reconcile(REQ('missing'));
    expect(outcome.reason).toContain('not found');
    expect(applier.applied).toHaveLength(0);
  });

  test('applies Deployment + Service and writes Ready=True for a stateless Workload', async () => {
    applier.seed(makeWorkload('my-app'));

    const outcome = await controller.reconcile(REQ('my-app'));

    expect(outcome.reason).toContain('Deployment');
    const deployment = applier.applied.find((o: K8sObject) => o.kind === 'Deployment');
    expect(deployment).toBeDefined();
    const service = applier.applied.find((o: K8sObject) => o.kind === 'Service');
    expect(service).toBeDefined();
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect(statusPatch).toBeDefined();
    expect(readyCondition(statusPatch!)).toMatchObject({ status: 'True', reason: 'Reconciled' });
  });

  test('applies StatefulSet when spec.stateful=true and writes Ready=True', async () => {
    applier.seed(makeWorkload('my-stateful', { stateful: true }));

    const outcome = await controller.reconcile(REQ('my-stateful'));

    expect(outcome.reason).toContain('StatefulSet');
    const sts = applier.applied.find((o: K8sObject) => o.kind === 'StatefulSet');
    expect(sts).toBeDefined();
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect(readyCondition(statusPatch!)).toMatchObject({ status: 'True' });
  });

  test('applies StatefulSet when spec.kind=StatefulSet (preferred over legacy boolean)', async () => {
    applier.seed(makeWorkload('kind-stateful', { kind: 'StatefulSet' }));

    const outcome = await controller.reconcile(REQ('kind-stateful'));

    expect(outcome.reason).toContain('StatefulSet');
    expect(applier.applied.find((o: K8sObject) => o.kind === 'StatefulSet')).toBeDefined();
    expect(applier.applied.find((o: K8sObject) => o.kind === 'Service')).toBeDefined();
  });

  test('applies batch/v1.Job for spec.kind=Job and skips Service provisioning', async () => {
    applier.seed(makeWorkload('migrate', { kind: 'Job' }));

    const outcome = await controller.reconcile(REQ('migrate'));

    expect(outcome.reason).toContain('Job');
    expect(outcome.reason).not.toContain('Service');
    const job = applier.applied.find((o: K8sObject) => o.kind === 'Job');
    expect(job).toBeDefined();
    expect(job!.apiVersion).toBe('batch/v1');
    expect(job!.metadata.ownerReferences).toHaveLength(1);
    expect(job!.metadata.ownerReferences![0].uid).toBe('uid-migrate');
    expect(applier.applied.find((o: K8sObject) => o.kind === 'Service')).toBeUndefined();
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect(readyCondition(statusPatch!)).toMatchObject({ status: 'True', reason: 'Reconciled' });
    expect((statusPatch as { status?: { childRef?: { kind: string; name: string } } }).status?.childRef)
      .toEqual({ kind: 'Job', name: 'migrate' });
  });

  test('applies batch/v1.CronJob for spec.kind=CronJob with schedule and skips Service', async () => {
    applier.seed(makeWorkload('nightly', { kind: 'CronJob', schedule: '0 2 * * *' }));

    const outcome = await controller.reconcile(REQ('nightly'));

    expect(outcome.reason).toContain('CronJob');
    expect(outcome.reason).not.toContain('Service');
    const cron = applier.applied.find((o: K8sObject) => o.kind === 'CronJob');
    expect(cron).toBeDefined();
    expect(cron!.apiVersion).toBe('batch/v1');
    expect(cron!.metadata.ownerReferences![0].uid).toBe('uid-nightly');
    expect(applier.applied.find((o: K8sObject) => o.kind === 'Service')).toBeUndefined();
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect((statusPatch as { status?: { childRef?: { kind: string } } }).status?.childRef?.kind).toBe('CronJob');
  });

  test('CronJob without schedule fails reconcile with explicit error', async () => {
    applier.seed(makeWorkload('nightly-noschedule', { kind: 'CronJob' }));

    const outcome = await controller.reconcile(REQ('nightly-noschedule'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    expect(outcome.reason).toContain('schedule is required');
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect(readyCondition(statusPatch!)).toMatchObject({ status: 'False', reason: 'ReconcileFailed' });
  });

  test('child Deployment carries Workload uid as ownerReference', async () => {
    applier.seed(makeWorkload('owned-app')); // uid = 'uid-owned-app'

    await controller.reconcile(REQ('owned-app'));

    const deployment = applier.applied.find((o: K8sObject) => o.kind === 'Deployment');
    expect(deployment?.metadata.ownerReferences).toHaveLength(1);
    expect(deployment?.metadata.ownerReferences![0].uid).toBe('uid-owned-app');
    expect(deployment?.metadata.ownerReferences![0].kind).toBe('Workload');
    expect(deployment?.metadata.ownerReferences![0].controller).toBe(true);
  });

  test('ownerReferences is empty when Workload has no uid', async () => {
    const workloadNoUid = {
      ...makeWorkload('no-uid-app'),
      metadata: { name: 'no-uid-app', namespace: 'default' }, // no uid field
    };
    applier.seed(workloadNoUid);

    await controller.reconcile(REQ('no-uid-app'));

    const deployment = applier.applied.find((o: K8sObject) => o.kind === 'Deployment');
    expect(deployment?.metadata.ownerReferences).toEqual([]);
  });

  test('writes Ready=False and requeues when applier.apply throws', async () => {
    applier.seed(makeWorkload('fail-app'));
    // Override apply to throw after seeding so the reconcile hits an error.
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Deployment' || obj.kind === 'StatefulSet') {
        throw new Error('admission webhook rejected');
      }
      return originalApply(obj);
    };

    const outcome = await controller.reconcile(REQ('fail-app'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    expect(outcome.reason).toContain('reconcile failed');
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect(readyCondition(statusPatch!)).toMatchObject({ status: 'False', reason: 'ReconcileFailed' });
  });

  test('stringifies non-Error thrown value in catch (line 64 false-branch)', async () => {
    // Covers the `String(err)` branch when a non-Error value is thrown.
    applier.seed(makeWorkload('string-throw-app'));
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Deployment') throw 'quota exceeded';  // thrown string, not Error
      return originalApply(obj);
    };

    const outcome = await controller.reconcile(REQ('string-throw-app'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    expect(outcome.reason).toContain('quota exceeded');
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Workload' && (o as { status?: unknown }).status,
    );
    expect(readyCondition(statusPatch!)).toMatchObject({ status: 'False', reason: 'ReconcileFailed', message: 'quota exceeded' });
  });

  test('patchStatus failure logs to console.error and does not throw out of reconcile', async () => {
    applier.seed(makeWorkload('status-fail'));
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Workload' && (obj as { status?: unknown }).status) {
        throw new Error('status subresource RBAC denied');
      }
      return originalApply(obj);
    };
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const outcome = await controller.reconcile(REQ('status-fail'));

    expect(outcome.reason).toContain('Deployment');
    expect(errSpy).toHaveBeenCalledWith(
      '[WorkloadController] patchStatus failed',
      expect.objectContaining({ message: 'status subresource RBAC denied' }),
    );
    errSpy.mockRestore();
  });

  test('String(err) branch: catch uses String(err) when a non-Error is thrown (line 64 false branch)', async () => {
    applier.seed(makeWorkload('string-throw'));
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Deployment') throw 'raw string error' as unknown as Error;
      return originalApply(obj);
    };

    const outcome = await controller.reconcile(REQ('string-throw'));

    expect(outcome.requeueAfterMs).toBe(15_000);
    expect(outcome.reason).toContain('raw string error');
  });

  describe('CrdMetricEmitter integration', () => {
    let emitter: CrdMetricEmitter;
    let onWorkloadSpy: jest.SpiedFunction<CrdMetricEmitter['onWorkload']>;
    let clearWorkloadSpy: jest.SpiedFunction<CrdMetricEmitter['clearWorkload']>;
    let emittingController: WorkloadController;

    beforeEach(() => {
      emitter = new CrdMetricEmitter(new MetricsRegistry('test', { namespace: 'dcore' }));
      onWorkloadSpy = jest.spyOn(emitter, 'onWorkload');
      clearWorkloadSpy = jest.spyOn(emitter, 'clearWorkload');
      emittingController = new WorkloadController({ name: 'workload', applier, emitter });
    });

    test('emits phase=Running on successful reconcile', async () => {
      applier.seed(makeWorkload('emit-ok'));
      await emittingController.reconcile(REQ('emit-ok'));
      expect(onWorkloadSpy).toHaveBeenCalledWith({ name: 'emit-ok', namespace: 'default', phase: 'Running' });
    });

    test('emits phase=Failed when reconcile throws', async () => {
      applier.seed(makeWorkload('emit-fail'));
      const originalApply = applier.apply.bind(applier);
      applier.apply = async (obj: K8sObject) => {
        if (obj.kind === 'Deployment') throw new Error('boom');
        return originalApply(obj);
      };
      await emittingController.reconcile(REQ('emit-fail'));
      expect(onWorkloadSpy).toHaveBeenCalledWith({ name: 'emit-fail', namespace: 'default', phase: 'Failed' });
    });

    test('emits phase=Terminating when Workload has deletionTimestamp', async () => {
      const deletingWorkload: Workload = {
        ...makeWorkload('emit-term'),
        metadata: { ...makeWorkload('emit-term').metadata, deletionTimestamp: '2026-05-17T09:00:00Z' },
      };
      applier.seed(deletingWorkload);
      await emittingController.reconcile(REQ('emit-term'));
      expect(onWorkloadSpy).toHaveBeenCalledWith({ name: 'emit-term', namespace: 'default', phase: 'Terminating' });
    });

    test('clears gauges when Workload is absent (deleted)', async () => {
      await emittingController.reconcile(REQ('emit-gone'));
      expect(clearWorkloadSpy).toHaveBeenCalledWith('emit-gone', 'default');
      expect(onWorkloadSpy).not.toHaveBeenCalled();
    });

    test('emitter is optional — controller behaves identically when omitted', async () => {
      // The default `controller` (built in the outer beforeEach) has no emitter.
      applier.seed(makeWorkload('no-emitter'));
      const outcome = await controller.reconcile(REQ('no-emitter'));
      expect(outcome.reason).toContain('Deployment');
    });
  });
});
