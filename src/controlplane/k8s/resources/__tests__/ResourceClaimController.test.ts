import { describe, test, expect } from '@jest/globals';
import { ResourceClaimController, type ResourceClaim } from '../ResourceClaimController';
import type { ReconcileRequest } from '../../operator/Controller';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';

function makeClaim(type: ResourceClaim['spec']['type'], overrides?: Partial<ResourceClaim['metadata']>): ResourceClaim {
  return {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind: 'ResourceClaim',
    metadata: { name: 'my-cache', namespace: 'app-ns', uid: 'claim-uid-1', generation: 1, ...overrides },
    spec: { workload: 'web-api', type },
  };
}

function makeReq(): ReconcileRequest {
  return { namespace: 'app-ns', name: 'my-cache', apiVersion: 'distributed-core.dev/v1alpha1', kind: 'ResourceClaim' };
}

describe('ResourceClaimController', () => {
  let applier: InMemoryObjectApplier;
  let ctrl: ResourceClaimController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    ctrl = new ResourceClaimController({ name: 'resource-claim', applier });
  });

  describe('not-found handling', () => {
    test('returns not-found outcome when claim is absent from store', async () => {
      const result = await ctrl.reconcile(makeReq());
      expect(result.reason).toContain('not found');
    });
  });

  describe('redis provisioning', () => {
    test('creates a StatefulSet and Service', async () => {
      applier.seed(makeClaim('redis'));
      const result = await ctrl.reconcile(makeReq());
      expect(result.reason).toContain('provisioned redis');
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts).not.toBeNull();
      expect(sts!.spec.template.spec.containers[0].image).toBe('redis:7-alpine');
      const svc = await applier.get('v1', 'Service', 'app-ns', 'my-cache-redis');
      expect(svc).not.toBeNull();
      expect(svc!.spec.clusterIP).toBe('None');
    });

    test('writes connection string to status', async () => {
      applier.seed(makeClaim('redis'));
      await ctrl.reconcile(makeReq());
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toBe('redis://my-cache-redis.app-ns.svc.cluster.local:6379');
      expect(status!.status.phase).toBe('Bound');
    });
  });

  describe('postgres provisioning', () => {
    test('creates a StatefulSet and Service', async () => {
      applier.seed(makeClaim('postgres'));
      await ctrl.reconcile(makeReq());
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-postgres');
      expect(sts).not.toBeNull();
      expect(sts!.spec.template.spec.containers[0].image).toBe('postgres:16-alpine');
    });

    test('connection string includes database name', async () => {
      applier.seed(makeClaim('postgres'));
      await ctrl.reconcile(makeReq());
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toContain('my-cache');
      expect(status!.status.connectionString).toContain('5432');
    });
  });

  describe('sqs provisioning', () => {
    test('creates a StatefulSet and Service', async () => {
      applier.seed(makeClaim('sqs'));
      await ctrl.reconcile(makeReq());
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-sqs');
      expect(sts).not.toBeNull();
      expect(sts!.spec.template.spec.containers[0].image).toBe('softwaremill/elasticmq-native:latest');
    });

    test('connection string uses port 9324', async () => {
      applier.seed(makeClaim('sqs'));
      await ctrl.reconcile(makeReq());
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toContain(':9324');
    });
  });

  describe('kafka provisioning', () => {
    test('creates a ConfigMap, StatefulSet, and Service', async () => {
      applier.seed(makeClaim('kafka'));
      await ctrl.reconcile(makeReq());
      const cm = await applier.get('v1', 'ConfigMap', 'app-ns', 'my-cache-kafka-config');
      expect(cm).not.toBeNull();
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-kafka');
      expect(sts).not.toBeNull();
      const svc = await applier.get('v1', 'Service', 'app-ns', 'my-cache-kafka');
      expect(svc).not.toBeNull();
    });

    test('connection string uses port 9092', async () => {
      applier.seed(makeClaim('kafka'));
      await ctrl.reconcile(makeReq());
      const status = await applier.get('distributed-core.dev/v1alpha1', 'ResourceClaim', 'app-ns', 'my-cache');
      expect(status!.status.connectionString).toContain(':9092');
    });
  });

  describe('Ready condition', () => {
    test('sets Ready=True and reason=Provisioned on success', async () => {
      applier.seed(makeClaim('redis'));
      await ctrl.reconcile(makeReq());
      const statusPatch = applier.applied.find(
        (o) => o.kind === 'ResourceClaim' && (o as { status?: unknown }).status,
      );
      const ready = (statusPatch!.status as { conditions: Array<{ type: string; status: string; reason: string }> }).conditions[0];
      expect(ready.type).toBe('Ready');
      expect(ready.status).toBe('True');
      expect(ready.reason).toBe('Provisioned');
    });

    test('sets Ready=False and reason=ProvisionFailed on error', async () => {
      applier.seed(makeClaim('redis'));
      const originalApply = applier.apply.bind(applier);
      applier.apply = async (obj) => {
        if (obj.kind === 'StatefulSet') throw new Error('storage quota exceeded');
        return originalApply(obj);
      };
      const result = await ctrl.reconcile(makeReq());
      expect(result.requeueAfterMs).toBe(15_000);
      const statusPatch = applier.applied.find(
        (o) => o.kind === 'ResourceClaim' && (o as { status?: unknown }).status,
      );
      const ready = (statusPatch!.status as { conditions: Array<{ type: string; status: string; reason: string }> }).conditions[0];
      expect(ready.type).toBe('Ready');
      expect(ready.status).toBe('False');
      expect(ready.reason).toBe('ProvisionFailed');
    });
  });

  describe('edge cases', () => {
    test('delete-requested annotation short-circuits provisioning', async () => {
      const claim = makeClaim('redis', { annotations: { 'distributed-core.dev/delete-requested': 'true' } });
      applier.seed(claim);
      const result = await ctrl.reconcile(makeReq());
      expect(result.reason).toContain('delete-requested');
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts).toBeNull();
    });

    test('sets ownerReferences when uid is present', async () => {
      applier.seed(makeClaim('redis'));
      await ctrl.reconcile(makeReq());
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts!.metadata.ownerReferences).toHaveLength(1);
      expect(sts!.metadata.ownerReferences![0].uid).toBe('claim-uid-1');
    });

    test('omits ownerReferences when uid is missing', async () => {
      applier.seed(makeClaim('redis', { uid: undefined }));
      await ctrl.reconcile(makeReq());
      const sts = await applier.get('apps/v1', 'StatefulSet', 'app-ns', 'my-cache-redis');
      expect(sts!.metadata.ownerReferences).toEqual([]);
    });
  });
});
