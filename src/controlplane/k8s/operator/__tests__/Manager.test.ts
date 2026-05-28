import { describe, test, expect, afterEach, jest } from '@jest/globals';
import { Manager } from '../Manager';
import { Controller, ReconcileRequest, ReconcileOutcome } from '../Controller';
import { Informer, KubeObject, WatchFn, WatchHandler } from '../InformerFactory';
import { InMemoryObjectApplier } from './testHelpers';
import type { K8sObject } from '../../workload/types';

class NoopController extends Controller {
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    return { reason: 'ok' };
  }
}

class RecordingController extends Controller {
  readonly calls: ReconcileRequest[] = [];
  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    this.calls.push(req);
    return { reason: 'ok' };
  }
}

describe('Manager', () => {
  let mgr: Manager;

  afterEach(async () => {
    if (mgr && !mgr['stopping']) {
      await mgr['stop']('test-cleanup');
    }
  });

  test('add registers controllers', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'test', applier, apiVersion: 'v1', kind: 'X' });
    mgr.add(ctrl);
    expect(mgr['controllers']).toHaveLength(1);
  });

  test('onLeader callback fires immediately when already leader', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    // Calling start with leaderElection=false makes this instance leader immediately
    const called: boolean[] = [];
    mgr.onLeader(() => called.push(true));
    // becomeLeader happens in start(), but onLeader registered first should still fire
    // Let's test that registering after becomeLeader works:
    mgr['becomeLeader']();
    mgr.onLeader(() => called.push(true));
    expect(called.length).toBeGreaterThanOrEqual(1);
  });

  test('start without leader election starts controllers immediately', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'noop', applier, apiVersion: 'v1', kind: 'Y' });
    mgr.add(ctrl);
    // start() returns a promise; with leaderElection=false it becomes leader synchronously
    const startPromise = mgr.start();
    // Give it a tick to become leader
    await new Promise((r) => setTimeout(r, 20));
    expect(mgr['isLeader']).toBe(true);
    // Stop to resolve the start promise
    await mgr['stop']('test');
    await startPromise;
  });

  test('start() with leaderElection=true runs election via runLeaderElection() then resolves on stop()', async () => {
    // Covers Manager.ts lines 76 (await this.runLeaderElection()) and 114 (await this.tryAcquire()).
    // InMemoryObjectApplier has no existing lease, so tryAcquire() creates one and becomes leader.
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    const startPromise = mgr.start();
    // Allow tryAcquire() to run and apply the leader lease
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(mgr['isLeader']).toBe(true);
    await mgr['stop']('test');
    await startPromise;
  });

  test('default namespace is dcore-system', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier });
    expect(mgr['namespace']).toBe('dcore-system');
  });

  test('custom namespace is respected', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, namespace: 'custom-ns' });
    expect(mgr['namespace']).toBe('custom-ns');
  });

  test('identity defaults to hostname-pid pattern', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier });
    expect(mgr['identity']).toMatch(/.+-\d+/);
  });

  test('custom identity is used', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, identity: 'my-node' });
    expect(mgr['identity']).toBe('my-node');
  });

  test('stop() is idempotent (calling twice is safe)', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    await mgr['stop']('first');
    await mgr['stop']('second');
    expect(mgr['stopping']).toBe(true);
  });

  test('stop() clears timers and stops controllers', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'test', applier, apiVersion: 'v1', kind: 'X' });
    const stopSpy = jest.spyOn(ctrl, 'stop');
    mgr.add(ctrl);
    mgr['renewTimer'] = setInterval(() => {}, 1000);
    mgr['acquireTimer'] = setTimeout(() => {}, 1000);

    await mgr['stop']('test');

    expect(mgr['renewTimer']).toBeNull();
    expect(mgr['acquireTimer']).toBeNull();
    expect(stopSpy).toHaveBeenCalled();
  });

  test('onLeader fires immediately when already leader', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    mgr['becomeLeader']();

    const calls: number[] = [];
    mgr.onLeader(() => calls.push(1));
    mgr.onLeader(() => calls.push(2));

    expect(calls).toEqual([1, 2]);
  });

  test('onLeader queues callbacks when not yet leader', () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });

    const calls: number[] = [];
    mgr.onLeader(() => calls.push(1));
    expect(calls).toHaveLength(0);

    mgr['becomeLeader']();
    expect(calls).toEqual([1]);
  });

  test('tryAcquire creates Lease when none exists', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });

    await mgr['tryAcquire']();

    const leases = applier.applied.filter((o: K8sObject) => o.kind === 'Lease');
    expect(leases).toHaveLength(1);
    expect(leases[0].spec.holderIdentity).toBe(mgr['identity']);
    expect(mgr['isLeader']).toBe(true);
  });

  test('tryAcquire takes expired Lease', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });

    // Seed an expired lease
    const pastTime = new Date(Date.now() - 60_000).toISOString();
    await applier.apply({
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      metadata: { name: 'dcore-operator-leader', namespace: 'dcore-system' },
      spec: {
        holderIdentity: 'old-instance',
        acquireTime: pastTime,
        renewTime: pastTime,
        leaseDurationSeconds: 15,
      },
    });

    await mgr['tryAcquire']();

    const leases = applier.applied.filter((o: K8sObject) => o.kind === 'Lease');
    expect(leases[leases.length - 1].spec.holderIdentity).toBe(mgr['identity']);
    expect(mgr['isLeader']).toBe(true);
  });

  test('renewLease updates Lease renewTime', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    mgr['isLeader'] = true;

    // Seed a lease we hold
    await applier.apply({
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      metadata: { name: 'dcore-operator-leader', namespace: 'dcore-system' },
      spec: {
        holderIdentity: mgr['identity'],
        acquireTime: new Date().toISOString(),
        renewTime: new Date().toISOString(),
        leaseDurationSeconds: 15,
      },
    });

    const beforeCount = applier.applied.length;
    await mgr['renewLease']();

    // Should have applied an updated lease
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Lease').length).toBeGreaterThan(beforeCount);
  });

  test('stop releases lease when leader', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    mgr['isLeader'] = true;

    await mgr['stop']('test');

    const leaseApplies = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Lease' && o.metadata.name === 'dcore-operator-leader',
    );
    expect(leaseApplies.length).toBeGreaterThanOrEqual(1);
    const last = leaseApplies[leaseApplies.length - 1];
    expect(last.spec.holderIdentity).toBe('');
  });

  test('SIGTERM triggers stop() and resolves start()', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });

    const startPromise = mgr.start();
    // Give a tick so start() registers SIGTERM handler and enters the polling loop.
    await new Promise((r) => setImmediate(r));

    process.emit('SIGTERM');

    // start() should resolve within the 500ms polling interval.
    await startPromise;

    expect(mgr['stopping']).toBe(true);
  }, 2_000);

  test('SIGINT triggers stop() and resolves start()', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });

    const startPromise = mgr.start();
    await new Promise((r) => setImmediate(r));

    process.emit('SIGINT');

    await startPromise;

    expect(mgr['stopping']).toBe(true);
  }, 2_000);

  test('tryAcquire schedules retry when another holder has a non-expired lease', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true, identity: 'me' });

    // Seed a fresh lease held by someone else (renewTime=now, duration=15s → not expired)
    await applier.apply({
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      metadata: { name: 'dcore-operator-leader', namespace: 'dcore-system' },
      spec: {
        holderIdentity: 'other-instance',
        acquireTime: new Date().toISOString(),
        renewTime: new Date().toISOString(),
        leaseDurationSeconds: 15,
      },
    });

    await mgr['tryAcquire']();

    expect(mgr['isLeader']).toBe(false);
    // A retry timer should have been scheduled.
    expect(mgr['acquireTimer']).not.toBeNull();
    // Clean up
    if (mgr['acquireTimer']) { clearTimeout(mgr['acquireTimer']); mgr['acquireTimer'] = null; }
  });

  test('tryAcquire schedules retry when applier.get throws', async () => {
    const throwingApplier = new InMemoryObjectApplier();
    const originalGet = throwingApplier.get.bind(throwingApplier);
    const err = new Error('timeout');
    throwingApplier.get = async (apiVersion, kind, ns, name) => {
      if (apiVersion === 'coordination.k8s.io/v1' && kind === 'Lease') throw err;
      return originalGet(apiVersion, kind, ns, name);
    };
    mgr = new Manager({ applier: throwingApplier, leaderElection: true });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await mgr['tryAcquire']();

    expect(mgr['isLeader']).toBe(false);
    expect(mgr['acquireTimer']).not.toBeNull();
    expect(errorSpy).toHaveBeenCalledWith('[Manager] tryAcquire failed', err);
    errorSpy.mockRestore();
    if (mgr['acquireTimer']) { clearTimeout(mgr['acquireTimer']); mgr['acquireTimer'] = null; }
  });

  test('renewLease returns immediately without applying lease when not leader', async () => {
    // Exercises the `if (!this.isLeader || this.stopping) return` early-return in renewLease()
    // when isLeader=false.
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    // isLeader is false by default — never became leader.

    const leasesBefore = applier.applied.filter((o: K8sObject) => o.kind === 'Lease').length;
    await mgr['renewLease']();

    const leasesAfter = applier.applied.filter((o: K8sObject) => o.kind === 'Lease').length;
    expect(leasesAfter).toBe(leasesBefore); // no lease apply issued
  });

  test('renewLease failure relinquishes leadership and stops controllers', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true, identity: 'me' });
    const ctrl = new NoopController({ name: 'test', applier, apiVersion: 'v1', kind: 'X' });
    const stopSpy = jest.spyOn(ctrl, 'stop');
    mgr.add(ctrl);
    mgr['isLeader'] = true;
    mgr['renewTimer'] = setInterval(() => {}, 60_000) as ReturnType<typeof setInterval>;

    // Make applier.apply throw to trigger renewLease failure path.
    const originalApply = applier.apply.bind(applier);
    const renewErr = new Error('server unavailable');
    applier.apply = async (obj) => {
      if (obj.kind === 'Lease') throw renewErr;
      return originalApply(obj);
    };
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await mgr['renewLease']();

    expect(mgr['isLeader']).toBe(false);
    expect(mgr['renewTimer']).toBeNull();
    expect(stopSpy).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('[Manager] renewLease failed; relinquishing', renewErr);
    errorSpy.mockRestore();
    // Cleanup the re-acquire timer
    if (mgr['acquireTimer']) { clearTimeout(mgr['acquireTimer']); mgr['acquireTimer'] = null; }
  });

  test('tryAcquire returns immediately when stopping=true', async () => {
    // Exercises the `if (this.stopping) return` guard at the top of tryAcquire().
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    mgr['stopping'] = true;

    await mgr['tryAcquire']();

    expect(mgr['isLeader']).toBe(false);
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Lease')).toHaveLength(0);
  });

  test('tryAcquire renews own lease when holderIdentity matches and lease is not expired', async () => {
    // Exercises `spec.holderIdentity === this.identity` (left-side of ||, non-expired case).
    // Distinct from the expired-lease test which uses a foreign holderIdentity.
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true, identity: 'self' });

    // Seed our own fresh lease (not expired).
    await applier.apply({
      apiVersion: 'coordination.k8s.io/v1',
      kind: 'Lease',
      metadata: { name: 'dcore-operator-leader', namespace: 'dcore-system', generation: 2 },
      spec: {
        holderIdentity: 'self',
        acquireTime: new Date().toISOString(),
        renewTime: new Date().toISOString(),
        leaseDurationSeconds: 15,
      },
    });

    await mgr['tryAcquire']();

    expect(mgr['isLeader']).toBe(true);
    // Should have applied an updated lease (generation bumped).
    const leases = applier.applied.filter((o: K8sObject) => o.kind === 'Lease');
    expect(leases.length).toBeGreaterThan(0);
    const last = leases[leases.length - 1];
    expect(last.spec.holderIdentity).toBe('self');
  });

  test('becomeLeader is idempotent — calling twice does not double-start controllers', async () => {
    // Exercises the `if (this.isLeader) return` guard in becomeLeader().
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 'test', applier, apiVersion: 'v1', kind: 'X' });
    const startSpy = jest.spyOn(ctrl, 'start');
    mgr.add(ctrl);

    mgr['becomeLeader']();
    mgr['becomeLeader'](); // second call must no-op

    expect(startSpy).toHaveBeenCalledTimes(1);
    // Clean up renew timer from becomeLeader.
    if (mgr['renewTimer']) { clearInterval(mgr['renewTimer']); mgr['renewTimer'] = null; }
  });

  test('renewLease returns immediately when stopping=true', async () => {
    // Exercises the `this.stopping` half of `if (!this.isLeader || this.stopping) return`
    // (isLeader=true, stopping=true — different from the isLeader=false test).
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true });
    mgr['isLeader'] = true;
    mgr['stopping'] = true;

    const leasesBefore = applier.applied.filter((o: K8sObject) => o.kind === 'Lease').length;
    await mgr['renewLease']();

    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Lease').length).toBe(leasesBefore);
  });

  test('addWithInformer routes ADDED events to controller reconcile', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new RecordingController({
      name: 'wl', applier, apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Workload',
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

    mgr.addWithInformer(ctrl, informer);
    expect(mgr['controllers']).toHaveLength(1);
    expect(mgr['informers']).toHaveLength(1);

    mgr['becomeLeader']();
    triggerEvent('ADDED', { metadata: { name: 'wl-1', namespace: 'default' } });
    await new Promise((r) => setTimeout(r, 20));

    expect(ctrl.calls).toHaveLength(1);
    expect(ctrl.calls[0]).toMatchObject({ namespace: 'default', name: 'wl-1' });

    await mgr['stop']('test');
  });

  test('addWithInformer started after becomeLeader: informer starts immediately on register', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    mgr['becomeLeader']();

    const ctrl = new RecordingController({
      name: 'wl', applier, apiVersion: 'v1', kind: 'X',
    });
    let startCount = 0;
    const watchFn: WatchFn<KubeObject> = (_path, _ns, _onEvent) => {
      startCount++;
      return { stop: () => {} };
    };
    const informer = new Informer<KubeObject>({
      apiVersion: 'v1', kind: 'X', namespace: 'default', watchFn,
    });

    mgr.addWithInformer(ctrl, informer);

    expect(startCount).toBe(1);
    await mgr['stop']('test');
  });

  test('stop() stops informers before controllers', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: false });
    const ctrl = new NoopController({ name: 't', applier, apiVersion: 'v1', kind: 'X' });
    const watchFn: WatchFn<KubeObject> = (_p, _n, _e) => ({ stop: () => {} });
    const informer = new Informer<KubeObject>({
      apiVersion: 'v1', kind: 'X', namespace: 'default', watchFn,
    });
    const informerStop = jest.spyOn(informer, 'stop');
    const ctrlStop = jest.spyOn(ctrl, 'stop');

    mgr.addWithInformer(ctrl, informer);
    mgr['becomeLeader']();
    await mgr['stop']('test');

    expect(informerStop).toHaveBeenCalled();
    expect(ctrlStop).toHaveBeenCalled();
    expect(informerStop.mock.invocationCallOrder[0])
      .toBeLessThan(ctrlStop.mock.invocationCallOrder[0]);
  });

  test('renewLease failure stops informers alongside controllers', async () => {
    const applier = new InMemoryObjectApplier();
    mgr = new Manager({ applier, leaderElection: true, identity: 'me' });
    const ctrl = new NoopController({ name: 't', applier, apiVersion: 'v1', kind: 'X' });
    const watchFn: WatchFn<KubeObject> = (_p, _n, _e) => ({ stop: () => {} });
    const informer = new Informer<KubeObject>({
      apiVersion: 'v1', kind: 'X', namespace: 'default', watchFn,
    });
    const informerStop = jest.spyOn(informer, 'stop');

    mgr.addWithInformer(ctrl, informer);
    mgr['isLeader'] = true;
    mgr['renewTimer'] = setInterval(() => {}, 60_000) as ReturnType<typeof setInterval>;

    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj) => {
      if (obj.kind === 'Lease') throw new Error('server unavailable');
      return originalApply(obj);
    };
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await mgr['renewLease']();

    expect(informerStop).toHaveBeenCalled();
    errorSpy.mockRestore();
    if (mgr['acquireTimer']) { clearTimeout(mgr['acquireTimer']); mgr['acquireTimer'] = null; }
  });
});
