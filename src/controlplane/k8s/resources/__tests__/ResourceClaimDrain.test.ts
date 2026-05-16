import { describe, test, expect, beforeEach } from '@jest/globals';
import { handleDrain } from '../ResourceClaimDrain';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import { EventRecorder } from '../../operator/EventRecorder';
import { FINALIZER } from '../../operator/Finalizers';
import type { K8sObject } from '../../workload/types';

const API = 'distributed-core.dev/v1alpha1';

function makeClaim(overrides: Partial<K8sObject['metadata']> & { consumers?: Array<{ name: string; namespace?: string }> } = {}): K8sObject & { spec?: { consumers?: Array<{ name: string; namespace?: string }> } } {
  const { consumers, ...metaOverrides } = overrides;
  return {
    apiVersion: API,
    kind: 'ResourceClaim',
    metadata: { name: 'my-cache', namespace: 'default', uid: 'uid-1', ...metaOverrides },
    spec: { consumers },
  };
}

function makeWorkload(name: string, namespace = 'default'): K8sObject {
  return { apiVersion: API, kind: 'Workload', metadata: { name, namespace }, spec: {} };
}

describe('ResourceClaimDrain.handleDrain', () => {
  let applier: InMemoryObjectApplier;
  let recorder: EventRecorder;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    recorder = new EventRecorder(applier, 'test');
  });

  test('adds drain finalizer to a non-deleted claim that has none', async () => {
    const claim = makeClaim(); // no finalizers, no deletionTimestamp
    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(false);
    expect(result.consumers).toHaveLength(0);
    const patched = applier.applied.find(
      (o: K8sObject) => o.kind === 'ResourceClaim' &&
        (o.metadata.finalizers ?? []).includes(FINALIZER.RESOURCE_CLAIM),
    );
    expect(patched).toBeDefined();
  });

  test('no-ops when drain finalizer is already present on non-deleted claim', async () => {
    const claim = makeClaim({ finalizers: [FINALIZER.RESOURCE_CLAIM] });
    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(false);
    // apply should not be called — finalizer already present, claim not deleting
    expect(applier.applied).toHaveLength(0);
  });

  test('blocks deletion and emits DrainPending when a consumer Workload is still attached', async () => {
    applier.seed(makeWorkload('web-api'));
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [{ name: 'web-api' }],
    });

    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toContain('default/web-api');
    const drainEvent = applier.applied.find(
      (o: K8sObject) => o.kind === 'Event' &&
        (o.spec as { reason?: string }).reason === 'DrainPending',
    );
    expect(drainEvent).toBeDefined();
  });

  test('removes finalizer when pending-deletion claim has no remaining consumers', async () => {
    // Consumer workload NOT seeded — already gone.
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [{ name: 'gone-workload' }],
    });

    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(false);
    const patched = applier.applied.find(
      (o: K8sObject) => o.kind === 'ResourceClaim' &&
        !(o.metadata.finalizers ?? []).includes(FINALIZER.RESOURCE_CLAIM),
    );
    expect(patched).toBeDefined();
  });

  test('removes finalizer immediately when deletion pending with no consumers in spec', async () => {
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      // no consumers field
    });

    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(false);
    expect(result.consumers).toHaveLength(0);
    // finalizer should be removed
    const patched = applier.applied.find((o: K8sObject) => o.kind === 'ResourceClaim');
    expect(patched).toBeDefined();
    expect((patched!.metadata.finalizers ?? []).includes(FINALIZER.RESOURCE_CLAIM)).toBe(false);
  });

  test('looks up consumer in its own namespace when namespace is explicit', async () => {
    applier.seed(makeWorkload('cache-warmer', 'infra'));
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [{ name: 'cache-warmer', namespace: 'infra' }],
    });

    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toContain('infra/cache-warmer');
  });

  test('partial drain: blocked when some consumers remain, tracks only still-attached ones', async () => {
    applier.seed(makeWorkload('still-running'));
    // 'already-gone' is NOT seeded
    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [{ name: 'still-running' }, { name: 'already-gone' }],
    });

    const result = await handleDrain(applier, recorder, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toContain('default/still-running');
    expect(result.consumers).not.toContain('default/already-gone');
  });

  test('treats applier.get error as still-attached to prevent premature finalizer removal', async () => {
    const boom = { ...applier } as typeof applier;
    boom.get = async () => { throw new Error('network timeout'); };

    const claim = makeClaim({
      deletionTimestamp: new Date().toISOString(),
      finalizers: [FINALIZER.RESOURCE_CLAIM],
      consumers: [{ name: 'unknown-workload' }],
    });

    const result = await handleDrain(boom, recorder, claim);

    expect(result.blocked).toBe(true);
    expect(result.consumers).toContain('default/unknown-workload');
  });
});
