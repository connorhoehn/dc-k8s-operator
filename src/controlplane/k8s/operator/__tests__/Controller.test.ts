import { describe, test, expect, afterEach } from '@jest/globals';
import { MetricsRegistry } from 'distributed-core';
import { Controller, ReconcileRequest, ReconcileOutcome } from '../Controller';
import { Informer, type WatchFn, type WatchHandler, type KubeObject } from '../InformerFactory.js';
import { InMemoryObjectApplier } from './testHelpers';

function requeueCount(registry: MetricsRegistry, controller: string, kind: 'immediate' | 'delayed'): number {
  const snap = registry.getSnapshot();
  const sample = snap.metrics.find((m) =>
    m.name === 'dcore_reconcile_requeue_total' &&
    m.labels.controller === controller &&
    m.labels.kind === kind,
  );
  return typeof sample?.value === 'number' ? sample.value : 0;
}

class SuccessController extends Controller {
  readonly calls: ReconcileRequest[] = [];
  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.calls.push(req);
    return { reason: 'ok' };
  }
}

class ErrorController extends Controller {
  callCount = 0;
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.callCount++;
    throw new Error('reconcile failed');
  }
}

class RequeueController extends Controller {
  callCount = 0;
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.callCount++;
    return { reason: 'requeue', requeueAfterMs: 50 };
  }
}

class ImmediateRequeueController extends Controller {
  callCount = 0;
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.callCount++;
    return { reason: 'requeue', requeue: this.callCount < 3 };
  }
}

describe('Controller', () => {
  const applier = new InMemoryObjectApplier();
  let ctrl: Controller;

  afterEach(() => {
    ctrl?.stop();
    applier.reset();
  });

  test('reconcile is called with correct request shape', async () => {
    ctrl = new SuccessController({
      name: 'test-ctrl', applier, apiVersion: 'v1alpha1', kind: 'Foo',
    });
    ctrl.start();
    ctrl.enqueue('ns1', 'obj1');
    await new Promise((r) => setTimeout(r, 20));
    const c = ctrl as SuccessController;
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual({
      namespace: 'ns1', name: 'obj1', apiVersion: 'v1alpha1', kind: 'Foo',
    });
  });

  test('metrics tracks reconcile total and errors', async () => {
    ctrl = new ErrorController({
      name: 'err-ctrl', applier, apiVersion: 'v1', kind: 'Bar',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'fail');
    await new Promise((r) => setTimeout(r, 50));
    const m = ctrl.metrics();
    expect(m.reconcileTotal).toBeGreaterThanOrEqual(1);
    expect(m.reconcileErrors).toBeGreaterThanOrEqual(1);
  });

  test('successful reconcile records duration sample', async () => {
    ctrl = new SuccessController({
      name: 'dur-ctrl', applier, apiVersion: 'v1', kind: 'X',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 20));
    const m = ctrl.metrics();
    expect(m.durationSamples.length).toBeGreaterThanOrEqual(1);
    expect(m.durationSamples[0]).toBeGreaterThanOrEqual(0);
  });

  test('enqueueAfter delays processing', async () => {
    ctrl = new SuccessController({
      name: 'delay-ctrl', applier, apiVersion: 'v1', kind: 'Y',
    });
    ctrl.start();
    ctrl.enqueueAfter('ns', 'delayed', 100);
    await new Promise((r) => setTimeout(r, 30));
    expect((ctrl as SuccessController).calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 120));
    expect((ctrl as SuccessController).calls).toHaveLength(1);
  });

  test('stop prevents processing of subsequently enqueued items', async () => {
    ctrl = new SuccessController({
      name: 'stop-ctrl', applier, apiVersion: 'v1', kind: 'Z',
    });
    ctrl.start();
    // Process one item first so the worker loop is active
    ctrl.enqueue('ns', 'first');
    await new Promise((r) => setTimeout(r, 20));
    expect((ctrl as SuccessController).calls).toHaveLength(1);
    // Stop the controller
    ctrl.stop();
    // After stop, the worker loop exits — new items don't get processed
    // (the running flag is false so runWorker's while-loop exits)
    await new Promise((r) => setTimeout(r, 30));
    const countBefore = (ctrl as SuccessController).calls.length;
    ctrl.enqueue('ns', 'after-stop');
    await new Promise((r) => setTimeout(r, 30));
    expect((ctrl as SuccessController).calls.length).toBe(countBefore);
  });

  test('outcome.requeueAfterMs re-enqueues the item after the delay', async () => {
    ctrl = new RequeueController({
      name: 'requeue-ms-ctrl', applier, apiVersion: 'v1', kind: 'R',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    // Wait > 2× the 50ms requeue delay so at least one re-enqueue fires.
    await new Promise((r) => setTimeout(r, 200));
    expect((ctrl as RequeueController).callCount).toBeGreaterThanOrEqual(2);
  });

  test('outcome.requeue=true triggers immediate re-enqueue', async () => {
    ctrl = new ImmediateRequeueController({
      name: 'requeue-true-ctrl', applier, apiVersion: 'v1', kind: 'I',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    // ImmediateRequeueController sets requeue=true for first 2 calls → called ≥ 3 times.
    await new Promise((r) => setTimeout(r, 100));
    expect((ctrl as ImmediateRequeueController).callCount).toBeGreaterThanOrEqual(3);
  });

  test('dcore_reconcile_requeue_total increments with kind=delayed when outcome.requeueAfterMs is set', async () => {
    const registry = new MetricsRegistry('test-node');
    ctrl = new RequeueController({
      name: 'requeue-metric-delayed', applier, apiVersion: 'v1', kind: 'R', metrics: registry,
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 200));
    ctrl.stop();
    expect(requeueCount(registry, 'requeue-metric-delayed', 'delayed')).toBeGreaterThanOrEqual(1);
    expect(requeueCount(registry, 'requeue-metric-delayed', 'immediate')).toBe(0);
  });

  test('dcore_reconcile_requeue_total increments with kind=immediate when outcome.requeue=true', async () => {
    const registry = new MetricsRegistry('test-node');
    ctrl = new ImmediateRequeueController({
      name: 'requeue-metric-immediate', applier, apiVersion: 'v1', kind: 'I', metrics: registry,
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 100));
    ctrl.stop();
    expect(requeueCount(registry, 'requeue-metric-immediate', 'immediate')).toBeGreaterThanOrEqual(2);
    expect(requeueCount(registry, 'requeue-metric-immediate', 'delayed')).toBe(0);
  });

  test('metrics() exposes requeueDelayed and requeueImmediate counts for scrape consumers', async () => {
    ctrl = new RequeueController({
      name: 'metrics-requeue-delayed', applier, apiVersion: 'v1', kind: 'R',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 200));
    ctrl.stop();
    const m1 = ctrl.metrics();
    expect(m1.requeueDelayed).toBeGreaterThanOrEqual(1);
    expect(m1.requeueImmediate).toBe(0);

    ctrl = new ImmediateRequeueController({
      name: 'metrics-requeue-immediate', applier, apiVersion: 'v1', kind: 'I',
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 100));
    ctrl.stop();
    const m2 = ctrl.metrics();
    expect(m2.requeueImmediate).toBeGreaterThanOrEqual(2);
    expect(m2.requeueDelayed).toBe(0);
  });

  test('dcore_reconcile_requeue_total does NOT increment on the normal done path', async () => {
    const registry = new MetricsRegistry('test-node');
    ctrl = new SuccessController({
      name: 'no-requeue-metric', applier, apiVersion: 'v1', kind: 'X', metrics: registry,
    });
    ctrl.start();
    ctrl.enqueue('ns', 'obj');
    await new Promise((r) => setTimeout(r, 30));
    ctrl.stop();
    expect(requeueCount(registry, 'no-requeue-metric', 'immediate')).toBe(0);
    expect(requeueCount(registry, 'no-requeue-metric', 'delayed')).toBe(0);
  });

  test('start is idempotent', () => {
    ctrl = new SuccessController({
      name: 'idem-ctrl', applier, apiVersion: 'v1', kind: 'W',
    });
    ctrl.start();
    ctrl.start(); // should not throw or double-start
    ctrl.stop();
  });

  test('watchWith enqueues reconciles on ADDED and MODIFIED events', async () => {
    ctrl = new SuccessController({
      name: 'watch-ctrl', applier, apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Workload',
    });

    let triggerEvent: WatchHandler<KubeObject> = () => {};
    const watchFn: WatchFn<KubeObject> = (_path, _ns, onEvent) => {
      triggerEvent = onEvent;
      return { stop: () => {} };
    };
    const informer = new Informer<KubeObject>({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Workload',
      namespace: 'default',
      watchFn,
    });
    informer.start();

    ctrl.watchWith(informer);
    ctrl.start();

    const workload: KubeObject = { metadata: { name: 'my-workload', namespace: 'default' } };
    triggerEvent('ADDED', workload);
    await new Promise((r) => setTimeout(r, 20));
    expect((ctrl as SuccessController).calls).toHaveLength(1);
    expect((ctrl as SuccessController).calls[0]).toMatchObject({ namespace: 'default', name: 'my-workload' });

    triggerEvent('MODIFIED', { metadata: { name: 'my-workload', namespace: 'default' } });
    await new Promise((r) => setTimeout(r, 20));
    expect((ctrl as SuccessController).calls).toHaveLength(2);

    // DELETED events do NOT enqueue a reconcile.
    triggerEvent('DELETED', workload);
    await new Promise((r) => setTimeout(r, 20));
    expect((ctrl as SuccessController).calls).toHaveLength(2);
  });

});
