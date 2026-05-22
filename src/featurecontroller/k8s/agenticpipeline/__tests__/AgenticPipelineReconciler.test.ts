import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { AgenticPipelineReconciler } from '../AgenticPipelineReconciler';
import { InMemoryObjectApplier } from '../../../../controlplane/k8s/operator/__tests__/testHelpers';
import type { BundleResolver, FeatureBundle } from '../../../common/BundleResolver';
import type { ControlPlaneClient } from '../../../common/ControlPlaneClient';
import type { InfraProvisioner } from '../../../common/InfraProvisioner';
import type { AgenticPipelineCR } from '../types';
import type { K8sObject } from '../../../../controlplane/k8s/workload/types';
import { FEATURE_FINALIZER } from '../../../common/finalizers';

// ── Factories ─────────────────────────────────────────────────────────────────

function makeMinimalStep(id: string) {
  return { id, type: 'llm' as const, config: { model: 'gpt-4o' } };
}

function makeCRNoFinalizer(overrides: Partial<AgenticPipelineCR['spec']> = {}): AgenticPipelineCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'AgenticPipeline',
    metadata: {
      name: 'my-pipeline',
      namespace: 'default',
      uid: 'uid-pipeline-1',
      generation: 1,
    },
    spec: {
      name: 'my-pipeline',
      eventBundle: 'agentic-pipeline@1.0.0',
      definition: {
        steps: [makeMinimalStep('step-1'), makeMinimalStep('step-2')],
        edges: [{ from: 'step-1', to: 'step-2' }],
      },
      triggers: [{ type: 'manual', config: {} }],
      ...overrides,
    },
  };
}

/** CR with finalizer already set. */
function makeCR(overrides: Partial<AgenticPipelineCR['spec']> = {}): AgenticPipelineCR {
  return {
    ...makeCRNoFinalizer(overrides),
    metadata: {
      name: 'my-pipeline',
      namespace: 'default',
      uid: 'uid-pipeline-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
    },
  };
}

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'agentic-pipeline',
    version: '1.0.0',
    fingerprint: 'fp-agpipe-abc123',
    schemaUrls: [],
    declaredEvents: [],
    ...overrides,
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeBundleResolver(bundle: FeatureBundle | null = makeBundle()): BundleResolver {
  return {
    resolveBundle: jest.fn<() => Promise<FeatureBundle | null>>().mockResolvedValue(bundle),
    getFingerprint: jest.fn<() => Promise<string | null>>().mockResolvedValue(bundle?.fingerprint ?? null),
    clearCache: jest.fn(),
  } as unknown as BundleResolver;
}

function makeControlPlaneClient(failPublish = false): ControlPlaneClient {
  const publishFn = failPublish
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('Redis unavailable'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const publishConfigFn = failPublish
    ? jest.fn<() => Promise<{ version: number }>>().mockRejectedValue(new Error('Redis unavailable'))
    : jest.fn<() => Promise<{ version: number }>>().mockResolvedValue({ version: 42 });
  return {
    publish: publishFn,
    publishConfig: publishConfigFn,
    unpublish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

function makeInfraProvisioner(opts: { failDdb?: boolean; failMq?: boolean } = {}): InfraProvisioner {
  const ensureDdbFn = opts.failDdb
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('DDB CreateTable denied'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const ensureMqFn = opts.failMq
    ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('MQ queue creation failed'))
    : jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return {
    ensureDdbTable: ensureDdbFn,
    ensureMqQueue: ensureMqFn,
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as InfraProvisioner;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function lastStatus(applier: InMemoryObjectApplier): AgenticPipelineCR['status'] | undefined {
  const patches = applier.applied.filter(
    (o: K8sObject) => o.kind === 'AgenticPipeline' && (o as unknown as { status?: unknown }).status,
  );
  if (patches.length === 0) return undefined;
  return (patches[patches.length - 1] as unknown as { status: AgenticPipelineCR['status'] }).status;
}

function conditionStatus(
  status: AgenticPipelineCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.status;
}

function conditionReason(
  status: AgenticPipelineCR['status'],
  type: string,
): string | undefined {
  return status?.conditions?.find((c) => c.type === type)?.reason;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('AgenticPipelineReconciler', () => {
  let applier: InMemoryObjectApplier;
  let bundleResolver: BundleResolver;
  let cp: ControlPlaneClient;
  let infra: InfraProvisioner;
  let reconciler: AgenticPipelineReconciler;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    bundleResolver = makeBundleResolver();
    cp = makeControlPlaneClient();
    infra = makeInfraProvisioner();
    reconciler = new AgenticPipelineReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
  });

  // ── Happy path ─────────────────────────────────────────────────────────────

  test('happy path: phase=Ready, definition published via ControlPlane, audit=none', async () => {
    const cr = makeCR();
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(conditionStatus(status, 'Ready')).toBe('True');
    expect(conditionStatus(status, 'BundleResolved')).toBe('True');
    expect(conditionStatus(status, 'DefinitionValid')).toBe('True');
    expect(conditionStatus(status, 'AuditProvisioned')).toBe('True');
    expect(conditionStatus(status, 'ControlPlanePublished')).toBe('True');
    expect(status?.resources?.schemaFingerprint).toBe('fp-agpipe-abc123');
    expect(status?.lastPublishedVersion).toBe(42);

    // Verify definition was published via ControlPlane.
    expect(cp.publishConfig).toHaveBeenCalledWith(
      'feature.agentic-pipeline.definitions',
      expect.objectContaining({
        kind: 'AgenticPipeline',
        namespace: 'default',
        name: 'my-pipeline',
      }),
    );
    expect(cp.publish).toHaveBeenCalledWith(
      'AgenticPipeline/default/my-pipeline',
      expect.objectContaining({
        kind: 'AgenticPipeline',
        schemaFingerprint: 'fp-agpipe-abc123',
      }),
    );
  });

  // ── Invalid definition — duplicate step ID ────────────────────────────────

  test('duplicate step ID: phase=Failed with InvalidDefinition condition', async () => {
    const cr = makeCR({
      definition: {
        steps: [makeMinimalStep('step-1'), makeMinimalStep('step-1')],
      },
    });
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('InvalidDefinition');
    expect(conditionReason(status, 'DefinitionValid')).toBe('InvalidDefinition');
    expect(status?.conditions?.find((c) => c.type === 'DefinitionValid')?.message).toContain('step-1');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── Invalid definition — edge references unknown step ─────────────────────

  test('edge references unknown step: phase=Failed with InvalidDefinition condition', async () => {
    const cr = makeCR({
      definition: {
        steps: [makeMinimalStep('step-1')],
        edges: [{ from: 'step-1', to: 'nonexistent' }],
      },
    });
    await reconciler.reconcile(cr);

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'DefinitionValid')).toBe('InvalidDefinition');
    expect(status?.conditions?.find((c) => c.type === 'DefinitionValid')?.message).toContain('nonexistent');
  });

  // ── Bundle not found ──────────────────────────────────────────────────────

  test('bundle not found: phase=Failed with BundleNotFound condition', async () => {
    bundleResolver = makeBundleResolver(null);
    reconciler = new AgenticPipelineReconciler({ applier, bundleResolver, controlPlaneClient: cp, infraProvisioner: infra });

    await reconciler.reconcile(makeCR());

    const status = lastStatus(applier);
    expect(status?.phase).toBe('Failed');
    expect(conditionReason(status, 'Ready')).toBe('BundleNotFound');
    expect(conditionReason(status, 'BundleResolved')).toBe('BundleNotFound');
    expect(cp.publish).not.toHaveBeenCalled();
  });

  // ── Audit destination: ddb ─────────────────────────────────────────────────

  test('audit=ddb: ensureDdbTable called with correct table name, status.resources.auditTable set', async () => {
    const cr = makeCR({
      audit: { destination: 'ddb', tableName: 'my-audit-table' },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureDdbTable).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'my-audit-table',
        partitionKey: 'runId',
        sortKey: 'stepId',
      }),
    );
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(status?.resources?.auditTable).toBe('my-audit-table');
    expect(conditionReason(status, 'AuditProvisioned')).toBe('DdbTableReady');
  });

  // ── Audit destination: mq ─────────────────────────────────────────────────

  test('audit=mq: ensureMqQueue called with correct queue name, status.resources.auditQueue set', async () => {
    const cr = makeCR({
      audit: { destination: 'mq', queueName: 'my-audit-queue' },
    });
    await reconciler.reconcile(cr);

    expect(infra.ensureMqQueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'my-audit-queue' }),
    );
    const status = lastStatus(applier);
    expect(status?.phase).toBe('Ready');
    expect(status?.resources?.auditQueue).toBe('my-audit-queue');
    expect(conditionReason(status, 'AuditProvisioned')).toBe('MqQueueReady');
  });

  // ── Finalizer add ──────────────────────────────────────────────────────────

  test('first reconcile (no finalizer): adds finalizer, skips normal reconcile work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const finalizerPatch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'AgenticPipeline' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerPatch).toBeDefined();
    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // ── Finalizer + deletion: cascade delete ──────────────────────────────────

  test('deletion with retainOnDelete=false: unpublishes and deletes audit DDB table', async () => {
    const cr: AgenticPipelineCR = {
      ...makeCR({ audit: { destination: 'ddb', tableName: 'audit-tbl' }, persistence: { retainOnDelete: false } }),
      metadata: {
        name: 'my-pipeline',
        namespace: 'default',
        uid: 'uid-pipeline-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { phase: 'Ready', conditions: [], resources: { auditTable: 'audit-tbl' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('AgenticPipeline/default/my-pipeline');
    expect(infra.deleteDdbTable).toHaveBeenCalledWith('audit-tbl');

    const finalizerRemoved = applier.applied.some(
      (o: K8sObject) =>
        o.kind === 'AgenticPipeline' &&
        !(o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(finalizerRemoved).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // ── retainOnDelete=true preserves audit table ─────────────────────────────

  test('retain=true: audit table preserved on deletion, deleteDdbTable NOT called', async () => {
    const cr: AgenticPipelineCR = {
      ...makeCR({ audit: { destination: 'ddb', tableName: 'audit-tbl' }, persistence: { retainOnDelete: true } }),
      metadata: {
        name: 'my-pipeline',
        namespace: 'default',
        uid: 'uid-pipeline-1',
        generation: 1,
        finalizers: [FEATURE_FINALIZER],
        deletionTimestamp: '2026-05-22T00:00:00Z',
      },
      status: { phase: 'Ready', conditions: [], resources: { auditTable: 'audit-tbl' } },
    };

    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('AgenticPipeline/default/my-pipeline');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });
});
