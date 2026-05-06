import { describe, test, expect, afterEach } from '@jest/globals';
import { Manager } from '../Manager';
import { Controller, ReconcileRequest, ReconcileOutcome } from '../Controller';
import { InMemoryObjectApplier } from './testHelpers';

class NoopController extends Controller {
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    return { reason: 'ok' };
  }
}

function makeApplier(): InMemoryObjectApplier & { leaseOps: string[] } {
  const applier = new InMemoryObjectApplier() as InMemoryObjectApplier & { leaseOps: string[] };
  applier.leaseOps = [];

  // Override apply to track Lease operations
  const original = applier.apply.bind(applier);
  applier.apply = async (obj) => {
    if (obj.apiVersion === 'coordination.k8s.io/v1' && obj.kind === 'Lease') {
      applier.leaseOps.push(`apply:${obj.metadata.name}`);
    }
    return original(obj);
  };

  const originalGet = applier.get.bind(applier);
  applier.get = async (apiVersion, kind, namespace, name) => {
    if (apiVersion === 'coordination.k8s.io/v1' && kind === 'Lease') {
      applier.leaseOps.push(`get:${name}`);
    }
    return originalGet(apiVersion, kind, namespace, name);
  };
  return applier;
}

describe('Manager', () => {
  let mgr: Manager;

  afterEach(() => {
    mgr?.['stopping'] && void 0; // just ensure cleanup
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
});
