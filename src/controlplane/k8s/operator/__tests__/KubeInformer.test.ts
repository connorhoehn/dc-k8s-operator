import { describe, test, expect, beforeEach } from '@jest/globals';
import { KubeConfig } from '@kubernetes/client-node';
import { wireInformer, type InformerLike, type InformerCreator } from '../KubeInformer';
import { Controller, type ReconcileRequest, type ReconcileOutcome } from '../Controller';
import { InMemoryObjectApplier } from './testHelpers';

// Minimal concrete Controller for testing — records enqueue calls.
class SpyController extends Controller {
  readonly enqueued: Array<{ namespace: string; name: string }> = [];

  override enqueue(namespace: string, name: string): void {
    this.enqueued.push({ namespace, name });
  }

  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    return { reason: 'ok' };
  }
}

// Fake InformerLike that lets tests fire events directly.
class FakeInformer implements InformerLike {
  private readonly handlers = new Map<string, Array<(obj: unknown) => void>>();
  started = false;
  stopped = false;

  on(event: 'add' | 'update' | 'delete' | 'error', handler: (obj: unknown) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  fire(event: 'add' | 'update' | 'delete' | 'error', obj: unknown): void {
    for (const h of this.handlers.get(event) ?? []) h(obj);
  }

  async start(): Promise<void> { this.started = true; }
  async stop(): Promise<void>  { this.stopped = true; }
}

function makeSetup(namespace = 'default'): {
  ctrl: SpyController;
  fake: FakeInformer;
  handle: ReturnType<typeof wireInformer>;
} {
  const applier = new InMemoryObjectApplier();
  const ctrl = new SpyController({ name: 'test', applier, apiVersion: 'v1alpha1', kind: 'Workload' });
  const fake = new FakeInformer();
  const creator: InformerCreator = () => fake;
  const kc = new KubeConfig();
  const handle = wireInformer(kc, ctrl, 'Workload', namespace, creator);
  return { ctrl, fake, handle };
}

describe('wireInformer', () => {
  let ctrl: SpyController;
  let fake: FakeInformer;

  beforeEach(() => {
    ({ ctrl, fake } = makeSetup('default'));
  });

  test('ADD event enqueues namespace/name from object metadata', () => {
    fake.fire('add', { metadata: { namespace: 'prod', name: 'my-workload' } });
    expect(ctrl.enqueued).toEqual([{ namespace: 'prod', name: 'my-workload' }]);
  });

  test('UPDATE event enqueues namespace/name from object metadata', () => {
    fake.fire('update', { metadata: { namespace: 'staging', name: 'updated-obj' } });
    expect(ctrl.enqueued).toEqual([{ namespace: 'staging', name: 'updated-obj' }]);
  });

  test('DELETE event enqueues namespace/name from object metadata', () => {
    fake.fire('delete', { metadata: { namespace: 'default', name: 'gone-obj' } });
    expect(ctrl.enqueued).toEqual([{ namespace: 'default', name: 'gone-obj' }]);
  });

  test('object without namespace falls back to the namespace argument', () => {
    const { ctrl: c, fake: f } = makeSetup('fallback-ns');
    f.fire('add', { metadata: { name: 'no-ns-obj' } });
    expect(c.enqueued).toEqual([{ namespace: 'fallback-ns', name: 'no-ns-obj' }]);
  });

  test('object without name is silently skipped', () => {
    fake.fire('add', { metadata: { namespace: 'default' } });
    expect(ctrl.enqueued).toHaveLength(0);
  });

  test('error event does not throw and does not enqueue', () => {
    expect(() => fake.fire('error', new Error('watch broken'))).not.toThrow();
    expect(ctrl.enqueued).toHaveLength(0);
  });

  test('returned handle delegates start/stop to the informer', async () => {
    const { fake: f, handle } = makeSetup();
    await handle.start();
    expect(f.started).toBe(true);
    await handle.stop();
    expect(f.stopped).toBe(true);
  });

  test('production path (no createInformer) returns a handle with start/stop', () => {
    // Covers KubeInformer.ts lines 61-65: the else-branch that calls kc.makeApiClient()
    // and makeInformer(). A minimal kubeconfig is loaded so makeApiClient() succeeds.
    // makeInformer() creates the ListWatch object without connecting; start() is never called.
    const applier = new InMemoryObjectApplier();
    const prodCtrl = new SpyController({ name: 'prod', applier, apiVersion: 'v1alpha1', kind: 'Workload' });
    const kc = new KubeConfig();
    kc.loadFromString(`
apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://localhost:6443
  name: test
contexts:
- context:
    cluster: test
    user: test
  name: test
current-context: test
users:
- name: test
  user: {}
`);
    const handle = wireInformer(kc, prodCtrl, 'Workload', 'default');  // no createInformer
    expect(typeof handle.start).toBe('function');
    expect(typeof handle.stop).toBe('function');
  });
});
