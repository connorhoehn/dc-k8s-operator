import { describe, test, expect, beforeEach } from '@jest/globals';
import { ApplicationController, Application } from '../ApplicationController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';

describe('ApplicationController', () => {
  let applier: InMemoryObjectApplier;
  let controller: ApplicationController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    controller = new ApplicationController({ name: 'application', applier });
  });

  test('reconcile adds finalizer when missing', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'my-app',
        namespace: 'default',
        uid: 'app-123',
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'my-app',
    });

    const updated = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Application' && o.metadata.name === 'my-app'
    );
    expect(updated.length).toBeGreaterThan(0);
    expect((updated[0] as Application).metadata.finalizers).toContain(
      'distributed-core.dev/application-protection'
    );
  });

  test('reconcile creates namespace for Application', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'test-app',
        namespace: 'default',
        uid: 'app-456',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'test-app',
    });

    const namespaces = applier.applied.filter((o: K8sObject) => o.kind === 'Namespace');
    expect(namespaces).toHaveLength(1);
    expect(namespaces[0].metadata.name).toBe('dcore-app-test-app');
  });

  test('reconcile creates ServiceAccount in app namespace', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'with-sa',
        namespace: 'default',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'with-sa',
    });

    const serviceAccounts = applier.applied.filter(
      (o: K8sObject) => o.kind === 'ServiceAccount'
    );
    expect(serviceAccounts.length).toBeGreaterThan(0);
    expect(serviceAccounts[0].metadata.namespace).toBe('dcore-app-with-sa');
  });

  test('reconcile returns not-found outcome when Application deleted', async () => {
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'missing',
    });
    expect(outcome.reason).toContain('not found');
  });

  test('handleDeletion removes finalizer after draining workloads', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'to-delete',
        namespace: 'default',
        deletionTimestamp: new Date().toISOString(),
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {
        workloads: ['wl-1', 'wl-2'],
      },
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'to-delete',
    });

    // Should have attempted to delete workloads
    expect(applier.deleted.filter((d) => d.kind === 'Workload').length).toBeGreaterThan(0);

    // Should have removed finalizer
    const updated = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Application' && o.metadata.name === 'to-delete'
    );
    const finalizers = (updated[updated.length - 1] as Application).metadata.finalizers ?? [];
    expect(finalizers).not.toContain('distributed-core.dev/application-protection');
  });

  test('reconcile patches status with observedGeneration', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'status-app',
        namespace: 'default',
        generation: 5,
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'status-app',
    });

    const statusPatches = applier.applied.filter(
      (o: K8sObject) =>
        o.kind === 'Application' && o.metadata.name === 'status-app' && (o as Application).status
    );
    expect(statusPatches.length).toBeGreaterThan(0);
    const last = statusPatches[statusPatches.length - 1] as Application;
    expect(last.status?.observedGeneration).toBe(5);
    const readyCond = last.status?.conditions?.find((c) => c.type === 'Ready');
    expect(readyCond).toMatchObject({ status: 'True', reason: 'Reconciled' });
  });

  test('writes Ready=False and requeues when apply throws during reconcile', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'fail-app',
        namespace: 'default',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);

    const original = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      if (obj.kind === 'Namespace') throw new Error('quota exceeded');
      return original(obj);
    };

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'fail-app',
    });

    expect(outcome.requeueAfterMs).toBe(15_000);
    const statusPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'Application' && (o as Application).status
    ) as Application | undefined;
    const readyCond = statusPatch?.status?.conditions?.find((c) => c.type === 'Ready');
    expect(readyCond).toMatchObject({ status: 'False', reason: 'ReconcileFailed' });
  });

  test('reconcile is idempotent — does not re-apply namespace or SA when both already exist', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'idem-app',
        namespace: 'default',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},
    };
    applier.seed(app);
    // Pre-seed the namespace and SA so ensureNamespace/ensureServiceAccount return early.
    applier.seed({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'dcore-app-idem-app', namespace: '' } });
    applier.seed({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'default-workload', namespace: 'dcore-app-idem-app' } });

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'idem-app',
    });

    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Namespace')).toHaveLength(0);
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'ServiceAccount')).toHaveLength(0);
  });

  test('reconcile writes spec.owner as namespace label', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'owned-app',
        namespace: 'default',
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: { owner: 'team-platform' },
    };
    applier.seed(app);

    await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'owned-app',
    });

    const ns = applier.applied.find((o: K8sObject) => o.kind === 'Namespace');
    expect((ns?.metadata as { labels?: Record<string, string> }).labels?.['distributed-core.dev/owner']).toBe('team-platform');
  });

  test('handleDeletion with spec.workloads undefined removes finalizer without error', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'bare-delete',
        namespace: 'default',
        deletionTimestamp: new Date().toISOString(),
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: {},  // no spec.workloads — exercises the ?? [] fallback
    };
    applier.seed(app);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'bare-delete',
    });

    expect(outcome.reason).toContain('finalizer removed');
    expect(applier.deleted.filter((d) => d.kind === 'Workload')).toHaveLength(0);
  });

  test('reconcile catch block uses String(err) when a non-Error value is thrown (line 88 branch)', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: { name: 'non-error-app', namespace: 'default',
        finalizers: ['distributed-core.dev/application-protection'] },
      spec: {},
    };
    applier.seed(app);
    const originalApply = applier.apply.bind(applier);
    applier.apply = async (obj: K8sObject) => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      if (obj.kind === 'Namespace') throw 'quota exceeded';
      return originalApply(obj);
    };

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Application',
      namespace: 'default', name: 'non-error-app',
    });

    expect(outcome.requeueAfterMs).toBe(15_000);
    expect(outcome.reason).toContain('quota exceeded');
  });

  test('handleDeletion with no metadata.finalizers uses ?? [] fallback (line 111 branch)', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'no-fins',
        namespace: 'default',
        deletionTimestamp: new Date().toISOString(),
        // No finalizers field — exercises the ?? [] fallback
      },
      spec: {},
    };
    applier.seed(app);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Application',
      namespace: 'default', name: 'no-fins',
    });

    expect(outcome.reason).toContain('finalizer removed');
  });

  test('handleDeletion when delete() throws still removes finalizer (catch is a no-op)', async () => {
    const app: Application = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      metadata: {
        name: 'throw-delete',
        namespace: 'default',
        deletionTimestamp: new Date().toISOString(),
        finalizers: ['distributed-core.dev/application-protection'],
      },
      spec: { workloads: ['wl-gone'] },
    };
    applier.seed(app);
    const originalDelete = applier.delete.bind(applier);
    applier.delete = async (av: string, k: string, ns: string, n: string) => {
      if (k === 'Workload') throw new Error('already deleted');
      return originalDelete(av, k, ns, n);
    };

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'Application',
      namespace: 'default',
      name: 'throw-delete',
    });

    expect(outcome.reason).toContain('finalizer removed');
  });
});
