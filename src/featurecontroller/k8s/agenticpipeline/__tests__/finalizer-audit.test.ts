// src/featurecontroller/k8s/agenticpipeline/__tests__/finalizer-audit.test.ts
//
// Finalizer audit for AgenticPipelineReconciler (Phase 3 audit pass).
// Verifies:
//   - Finalizer added on first reconcile; normal work skipped.
//   - retain=false + ddb: deleteDdbTable called; finalizer removed.
//   - retain=false + mq auditQueue set: deleteMqQueue would be called (stub gap noted).
//   - retain=true: no backend deletion; finalizer still removed.
//   - InfraProvisioner throws during deletion: finalizer NOT removed, requeue after 30s.
//   - ControlPlane.unpublish always called on deletion.
//
// Gap noted: AgenticPipeline.handleDeletion silently skips MQ queue deletion
// (InfraProvisioner has no deleteMqQueue method; comment says "skip silently").
// Test below verifies the current behavior (no error, requeue=false) and that
// deleteDdbTable is NOT called for an mq-only pipeline. A future phase should
// add deleteMqQueue and update this test.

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

function makeCRNoFinalizer(): AgenticPipelineCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'AgenticPipeline',
    metadata: {
      name: 'audit-pipe',
      namespace: 'audit-ns',
      uid: 'uid-audit-pipe-1',
      generation: 1,
    },
    spec: {
      name: 'audit-pipe',
      eventBundle: 'agentic-pipeline@1.0.0',
      definition: {
        steps: [{ id: 'step-a', type: 'llm', config: { model: 'gpt-4o' } }],
      },
      triggers: [{ type: 'manual', config: {} }],
    },
  };
}

function makeDeletingCR(opts: {
  retainOnDelete: boolean;
  auditDestination?: 'ddb' | 'mq';
  auditTable?: string;
  auditQueue?: string;
}): AgenticPipelineCR {
  return {
    apiVersion: 'platform.connorhoehn.dev/v1alpha1',
    kind: 'AgenticPipeline',
    metadata: {
      name: 'audit-pipe',
      namespace: 'audit-ns',
      uid: 'uid-audit-pipe-1',
      generation: 1,
      finalizers: [FEATURE_FINALIZER],
      deletionTimestamp: '2026-05-22T10:00:00Z',
    },
    spec: {
      name: 'audit-pipe',
      eventBundle: 'agentic-pipeline@1.0.0',
      definition: {
        steps: [{ id: 'step-a', type: 'llm', config: { model: 'gpt-4o' } }],
      },
      triggers: [{ type: 'manual', config: {} }],
      persistence: { retainOnDelete: opts.retainOnDelete },
      ...(opts.auditDestination
        ? {
            audit: {
              destination: opts.auditDestination,
              ...(opts.auditTable ? { tableName: opts.auditTable } : {}),
              ...(opts.auditQueue ? { queueName: opts.auditQueue } : {}),
            },
          }
        : {}),
    },
    status: {
      phase: 'Ready',
      conditions: [],
      resources: {
        ...(opts.auditTable ? { auditTable: opts.auditTable } : {}),
        ...(opts.auditQueue ? { auditQueue: opts.auditQueue } : {}),
      },
    },
  };
}

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeBundleResolver(): BundleResolver {
  const bundle: FeatureBundle = {
    name: 'agentic-pipeline',
    version: '1.0.0',
    fingerprint: 'fp-audit-pipe',
    schemaUrls: [],
    declaredEvents: [],
  };
  return {
    resolveBundle: jest.fn<() => Promise<FeatureBundle | null>>().mockResolvedValue(bundle),
    getFingerprint: jest.fn<() => Promise<string | null>>().mockResolvedValue(bundle.fingerprint),
    clearCache: jest.fn(),
  } as unknown as BundleResolver;
}

function makeControlPlaneClient(): ControlPlaneClient {
  return {
    publish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    publishConfig: jest.fn<() => Promise<{ version: number }>>().mockResolvedValue({ version: 1 }),
    unpublish: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as ControlPlaneClient;
}

function makeInfraProvisioner(opts: { failDdb?: boolean } = {}): InfraProvisioner {
  return {
    ensureDdbTable: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureMqQueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ensureRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteDdbTable: opts.failDdb
      ? jest.fn<() => Promise<void>>().mockRejectedValue(new Error('DDB delete denied'))
      : jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deleteRedisKeyspace: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  } as unknown as InfraProvisioner;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function finalizerRemoved(applier: InMemoryObjectApplier): boolean {
  return applier.applied.some(
    (o: K8sObject) =>
      o.kind === 'AgenticPipeline' &&
      Array.isArray(o.metadata.finalizers) &&
      !(o.metadata.finalizers as string[]).includes(FEATURE_FINALIZER),
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('AgenticPipelineReconciler — finalizer audit', () => {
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

  // 1. Finalizer add on first reconcile
  test('first reconcile: FEATURE_FINALIZER added; no bundle resolution or infra work', async () => {
    const cr = makeCRNoFinalizer();
    const result = await reconciler.reconcile(cr);

    const patch = applier.applied.find(
      (o: K8sObject) =>
        o.kind === 'AgenticPipeline' &&
        (o.metadata.finalizers as string[] | undefined)?.includes(FEATURE_FINALIZER),
    );
    expect(patch).toBeDefined();
    expect(bundleResolver.resolveBundle).not.toHaveBeenCalled();
    expect(infra.ensureDdbTable).not.toHaveBeenCalled();
    expect(cp.publish).not.toHaveBeenCalled();
    expect(result.requeue).toBe(false);
  });

  // 2. retain=false + ddb: deleteDdbTable called
  test('retain=false (ddb): ControlPlane unpublished; DDB table deleted; finalizer removed', async () => {
    const cr = makeDeletingCR({
      retainOnDelete: false,
      auditDestination: 'ddb',
      auditTable: 'audit-tbl',
    });
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('AgenticPipeline/audit-ns/audit-pipe');
    expect(infra.deleteDdbTable).toHaveBeenCalledWith('audit-tbl');
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 3. retain=true: no backend deletion
  test('retain=true (ddb): ControlPlane unpublished; DDB table NOT deleted; finalizer removed', async () => {
    const cr = makeDeletingCR({
      retainOnDelete: true,
      auditDestination: 'ddb',
      auditTable: 'audit-tbl',
    });
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('AgenticPipeline/audit-ns/audit-pipe');
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 4. retain=false + mq: MQ queue deletion is currently a known gap (silently skipped).
  //    Verify: no error thrown, finalizer removed, deleteDdbTable NOT mistakenly called.
  test('retain=false (mq): deletion succeeds silently (deleteMqQueue not yet implemented); finalizer removed', async () => {
    const cr = makeDeletingCR({
      retainOnDelete: false,
      auditDestination: 'mq',
      auditQueue: 'audit-queue',
    });
    const result = await reconciler.reconcile(cr);

    expect(cp.unpublish).toHaveBeenCalledWith('AgenticPipeline/audit-ns/audit-pipe');
    // MQ deletion silently skipped — InfraProvisioner has no deleteMqQueue.
    // DDB delete must NOT be mistakenly called for an mq pipeline.
    expect(infra.deleteDdbTable).not.toHaveBeenCalled();
    expect(finalizerRemoved(applier)).toBe(true);
    expect(result.requeue).toBe(false);
  });

  // 5. InfraProvisioner throws: finalizer NOT removed; requeue after 30s
  test('InfraProvisioner.deleteDdbTable throws: finalizer kept; requeue after 30s', async () => {
    infra = makeInfraProvisioner({ failDdb: true });
    reconciler = new AgenticPipelineReconciler({
      applier,
      bundleResolver,
      controlPlaneClient: cp,
      infraProvisioner: infra,
    });
    const cr = makeDeletingCR({
      retainOnDelete: false,
      auditDestination: 'ddb',
      auditTable: 'audit-tbl',
    });
    const result = await reconciler.reconcile(cr);

    expect(finalizerRemoved(applier)).toBe(false);
    expect(result.requeue).toBe(true);
    expect(result.requeueAfterMs).toBe(30_000);
  });

  // 6. ControlPlane.unpublish always called regardless of retain setting
  test('ControlPlane.unpublish always called regardless of retainOnDelete', async () => {
    const cr = makeDeletingCR({ retainOnDelete: true });
    await reconciler.reconcile(cr);
    expect(cp.unpublish).toHaveBeenCalledTimes(1);
    expect(cp.unpublish).toHaveBeenCalledWith('AgenticPipeline/audit-ns/audit-pipe');
  });
});
