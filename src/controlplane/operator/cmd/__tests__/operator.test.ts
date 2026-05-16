import { describe, test, expect } from '@jest/globals';
import { createControllers } from '../operator';
import { InMemoryObjectApplier } from '../../../k8s/operator/__tests__/testHelpers';
import { EventRecorder } from '../../../k8s/operator/EventRecorder';

describe('createControllers', () => {
  test('returns all expected controller keys', () => {
    const applier = new InMemoryObjectApplier();
    const recorder = new EventRecorder(applier, 'test');

    const controllers = createControllers(applier, recorder);

    const expectedKeys = [
      'workload', 'application', 'alertRule', 'anomalyRule',
      'policy', 'policyExecution', 'runbook', 'runbookExecution',
      'scalingPolicy', 'resourceClaim',
    ];
    expect(Object.keys(controllers).sort()).toEqual(expectedKeys.sort());
  });
});
