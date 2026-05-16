import { describe, test, expect } from '@jest/globals';
import { createControllers } from '../cmd/operator';
import { InMemoryObjectApplier } from '../../k8s/operator/__tests__/testHelpers';
import { EventRecorder } from '../../k8s/operator/EventRecorder';

const EXPECTED_CONTROLLER_NAMES = [
  'workload',
  'application',
  'alert-rule',
  'anomaly-rule',
  'policy',
  'policy-execution',
  'runbook',
  'runbook-execution',
  'scaling-policy',
  'resource-claim',
];

describe('createControllers', () => {
  function makeControllers() {
    const applier = new InMemoryObjectApplier();
    const recorder = new EventRecorder(applier, 'test');
    return createControllers(applier, recorder);
  }

  test('returns exactly 10 controllers', () => {
    const controllers = makeControllers();
    expect(Object.keys(controllers)).toHaveLength(10);
  });

  test('all expected operational names are present', () => {
    const controllers = makeControllers();
    const names = Object.values(controllers).map((c) => c.name);
    for (const expected of EXPECTED_CONTROLLER_NAMES) {
      expect(names).toContain(expected);
    }
  });

  test('every controller has a reconcile method', () => {
    const controllers = makeControllers();
    for (const ctrl of Object.values(controllers)) {
      expect(typeof ctrl.reconcile).toBe('function');
    }
  });

  test('controllers are distinct instances', () => {
    const controllers = makeControllers();
    const instances = Object.values(controllers);
    const unique = new Set(instances);
    expect(unique.size).toBe(instances.length);
  });

  test('two calls return independent controller sets', () => {
    const a = Object.values(makeControllers());
    const b = Object.values(makeControllers());
    for (let i = 0; i < a.length; i++) {
      expect(a[i]).not.toBe(b[i]);
    }
  });
});
