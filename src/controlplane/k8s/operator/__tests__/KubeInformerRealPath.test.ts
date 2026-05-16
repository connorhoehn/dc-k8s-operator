// Separate file so jest.mock('@kubernetes/client-node') only affects this suite.
import { describe, test, expect, jest } from '@jest/globals';
import { KubeConfig, makeInformer } from '@kubernetes/client-node';
import { wireInformer } from '../KubeInformer';
import { Controller, type ReconcileRequest, type ReconcileOutcome } from '../Controller';
import { InMemoryObjectApplier } from './testHelpers';

// Hoisted mock — fakes are inlined so they're available before variable init.
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn().mockImplementation(() => ({
    makeApiClient: jest.fn().mockReturnValue({ listNamespacedCustomObject: jest.fn() }),
  })),
  CustomObjectsApi: jest.fn(),
  makeInformer: jest.fn().mockReturnValue({ on: jest.fn(), start: jest.fn(), stop: jest.fn() }),
}));

class MinimalController extends Controller {
  async reconcile(_req: ReconcileRequest): Promise<ReconcileOutcome> {
    return { reason: 'ok' };
  }
}

describe('wireInformer — real KubeConfig path (no createInformer)', () => {
  test('calls kc.makeApiClient and makeInformer when createInformer is omitted (lines 61-65)', () => {
    const applier = new InMemoryObjectApplier();
    const ctrl = new MinimalController({ name: 'real', applier, apiVersion: 'v1alpha1', kind: 'Workload' });

    const kc = new KubeConfig();
    // No createInformer argument → else branch executes lines 61-65
    wireInformer(kc, ctrl, 'Workload', 'default');

    expect(kc.makeApiClient).toHaveBeenCalledTimes(1);
    expect(makeInformer).toHaveBeenCalledTimes(1);
    // The returned informer's .on() should be called 4 times (add, update, delete, error)
    const informerInstance = (makeInformer as unknown as jest.Mock).mock.results[0]?.value as { on: jest.Mock };
    expect(informerInstance.on).toHaveBeenCalledTimes(4);
  });

  test('listFn passed to makeInformer delegates to api.listNamespacedCustomObject (line 63)', () => {
    const applier = new InMemoryObjectApplier();
    const ctrl = new MinimalController({ name: 'real2', applier, apiVersion: 'v1alpha1', kind: 'Workload' });
    const kc = new KubeConfig();
    wireInformer(kc, ctrl, 'Workload', 'default');

    // listFn is the third argument passed to makeInformer — call it to cover the function body
    const makeInformerMock = makeInformer as unknown as jest.Mock;
    const listFn = makeInformerMock.mock.calls[makeInformerMock.mock.calls.length - 1]?.[2] as (() => unknown) | undefined;
    expect(typeof listFn).toBe('function');
    listFn!();
    const makeApiClientMock = (kc as unknown as { makeApiClient: jest.Mock }).makeApiClient;
    const api = makeApiClientMock.mock.results[0]?.value as { listNamespacedCustomObject: jest.Mock };
    expect(api.listNamespacedCustomObject).toHaveBeenCalled();
  });
});
