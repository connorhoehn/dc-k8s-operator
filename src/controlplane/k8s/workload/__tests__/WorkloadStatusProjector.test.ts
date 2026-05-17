import { describe, test, expect, beforeEach } from '@jest/globals';
import { WorkloadStatusProjector, deriveWorkloadPhase } from '../WorkloadStatusProjector';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { Workload } from '../types';

describe('deriveWorkloadPhase', () => {
  function meta(extra: Partial<Workload['metadata']> = {}): Pick<Workload, 'metadata'> {
    return { metadata: { name: 'wl', namespace: 'default', ...extra } };
  }

  test('Terminating when deletionTimestamp is set, regardless of success flag', () => {
    expect(deriveWorkloadPhase(meta({ deletionTimestamp: '2026-05-17T09:00:00Z' }), true)).toBe('Terminating');
    expect(deriveWorkloadPhase(meta({ deletionTimestamp: '2026-05-17T09:00:00Z' }), false)).toBe('Terminating');
  });

  test('Running when reconcile succeeded and no deletionTimestamp', () => {
    expect(deriveWorkloadPhase(meta(), true)).toBe('Running');
  });

  test('Failed when reconcile failed and no deletionTimestamp', () => {
    expect(deriveWorkloadPhase(meta(), false)).toBe('Failed');
  });
});

describe('WorkloadStatusProjector', () => {
  let applier: InMemoryObjectApplier;
  let projector: WorkloadStatusProjector;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    projector = new WorkloadStatusProjector(applier);
  });

  test('projects child status onto Workload', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'web', namespace: 'default' },
      status: { availableReplicas: 3, readyReplicas: 3, conditions: [{ type: 'Available', status: 'True' }] },
    });

    await projector.project('web', 'default', 'Deployment', 'web', 5);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'web');
    expect(wl).not.toBeNull();
    expect(wl!.status.observedGeneration).toBe(5);
    expect(wl!.status.childRef).toEqual({ kind: 'Deployment', name: 'web' });
    expect(wl!.status.availableReplicas).toBe(3);
    expect(wl!.status.readyReplicas).toBe(3);
  });

  test('adds synthetic Ready condition when not present', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'api', namespace: 'prod' },
      status: { availableReplicas: 2, readyReplicas: 2, conditions: [{ type: 'Progressing', status: 'True' }] },
    });

    await projector.project('api', 'prod', 'Deployment', 'api', 1);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'prod', 'api');
    const ready = wl!.status.conditions.find((c: { type: string }) => c.type === 'Ready');
    expect(ready).toBeDefined();
    expect(ready!.status).toBe('True');
    expect(ready!.reason).toBe('MinimumReplicasAvailable');
  });

  test('synthetic Ready is False when no available replicas', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: { name: 'db', namespace: 'ns' },
      status: { availableReplicas: 0, readyReplicas: 0, conditions: [{ type: 'Progressing', status: 'True' }] },
    });

    await projector.project('db', 'ns', 'StatefulSet', 'db', 2);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'ns', 'db');
    const ready = wl!.status.conditions.find((c: { type: string }) => c.type === 'Ready');
    expect(ready!.status).toBe('False');
    expect(ready!.reason).toBe('MinimumReplicasUnavailable');
  });

  test('handles missing child gracefully', async () => {
    await projector.project('ghost', 'default', 'Deployment', 'ghost', 1);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'default', 'ghost');
    expect(wl!.status.childRef).toEqual({ kind: 'Deployment', name: 'ghost' });
    expect(wl!.status.availableReplicas).toBeUndefined();
  });

  test('does not add Ready condition when conditions are absent', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'new', namespace: 'ns' },
      status: { availableReplicas: 1 },
    });

    await projector.project('new', 'ns', 'Deployment', 'new', 1);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'ns', 'new');
    expect(wl!.status.conditions).toBeUndefined();
  });

  test('does not add synthetic Ready when child already reports one', async () => {
    applier.seed({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'rdy', namespace: 'ns' },
      status: {
        availableReplicas: 2,
        conditions: [
          { type: 'Ready', status: 'True', reason: 'DeploymentAvailable' },
          { type: 'Progressing', status: 'True' },
        ],
      },
    });

    await projector.project('rdy', 'ns', 'Deployment', 'rdy', 3);

    const wl = await applier.get('distributed-core.dev/v1alpha1', 'Workload', 'ns', 'rdy');
    const readyConditions = (wl!.status.conditions as Array<{ type: string }>).filter((c) => c.type === 'Ready');
    expect(readyConditions).toHaveLength(1); // existing one preserved, no synthetic added
    expect((readyConditions[0] as unknown as { reason: string }).reason).toBe('DeploymentAvailable');
  });
});
