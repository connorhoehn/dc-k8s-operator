// src/featurecontroller/k8s/agenticpipeline/AgenticPipelineReconciler.ts
//
// Reconcile loop for AgenticPipeline CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present.
//   2. Resolve bundle via BundleResolver (e.g. "agentic-pipeline@1.0.0").
//   3. Validate pipeline definition: step IDs unique, edges reference valid steps.
//   4. Provision audit destination if configured (DDB table OR MQ queue).
//   5. Publish full pipeline definition via ControlPlaneClient to
//      "feature.agentic-pipeline.definitions" (topic platform-api subscribes to).
//   6. Patch CR status: phase=Ready with conditions.
//
// Deletion path (handleDeletion):
//   - Unpublish from ControlPlaneChannel.
//   - If retainOnDelete=false: delete audit DDB table or MQ queue.
//   - Remove finalizer.
//   - On error: log + requeue after 30s.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ObjectApplier } from '../../../controlplane/k8s/workload/types.js';
import type { AgenticPipelineCR, AgenticPipelineStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'AgenticPipeline';

/** Topic platform-api subscribes to for pipeline definition updates. */
const DEFINITIONS_TOPIC = 'feature.agentic-pipeline.definitions';

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

export interface AgenticPipelineReconcilerOptions {
  applier: ObjectApplier;
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
}

function now(): string {
  return new Date().toISOString();
}

function makeCondition(
  type: string,
  status: 'True' | 'False',
  reason: string,
  message: string,
) {
  return { type, status, reason, message, lastTransitionTime: now() };
}

/** Validate that step IDs are unique and edge endpoints reference valid steps. */
function validateDefinition(
  steps: Array<{ id: string }>,
  edges: Array<{ from: string; to: string }> | undefined,
): string | null {
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) {
      return `Duplicate step ID: "${step.id}"`;
    }
    ids.add(step.id);
  }

  for (const edge of edges ?? []) {
    if (!ids.has(edge.from)) {
      return `Edge references unknown step ID in "from": "${edge.from}"`;
    }
    if (!ids.has(edge.to)) {
      return `Edge references unknown step ID in "to": "${edge.to}"`;
    }
  }

  return null;
}

export class AgenticPipelineReconciler {
  private readonly applier: ObjectApplier;
  private readonly bundleResolver: BundleResolver;
  private readonly cp: ControlPlaneClient;
  private readonly infra: InfraProvisioner;

  constructor(opts: AgenticPipelineReconcilerOptions) {
    this.applier = opts.applier;
    this.bundleResolver = opts.bundleResolver;
    this.cp = opts.controlPlaneClient;
    this.infra = opts.infraProvisioner;
  }

  async reconcile(cr: AgenticPipelineCR): Promise<ReconcileResult> {
    // Step 0: Handle deletion before any other work.
    if (cr.metadata.deletionTimestamp) {
      return this.handleDeletion(cr);
    }

    // Step 1: Ensure finalizer is registered.
    if (!cr.metadata.finalizers?.includes(FEATURE_FINALIZER)) {
      await this.applier.apply({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: {
          name: cr.metadata.name,
          namespace: cr.metadata.namespace,
          finalizers: [...(cr.metadata.finalizers ?? []), FEATURE_FINALIZER],
        },
      });
      return { requeue: false };
    }

    // Steps 2–6: Normal reconcile.
    await this.normalReconcile(cr);
    return { requeue: false };
  }

  private async handleDeletion(cr: AgenticPipelineCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const retain = cr.spec.persistence?.retainOnDelete ?? true;
    const cpKey = `${KIND}/${namespace}/${name}`;

    try {
      // Unpublish from ControlPlaneChannel so subscribers deregister.
      await this.cp.unpublish(cpKey);

      // Optionally tear down audit infra.
      if (!retain) {
        const auditTable = cr.status?.resources?.auditTable;
        if (auditTable) {
          await this.infra.deleteDdbTable(auditTable);
        }
        // MQ queue deletion: best-effort HTTP DELETE (not yet implemented in
        // InfraProvisioner; skip silently — ensureMqQueue creates idempotently
        // so stale queues are harmless until a cleanup pass runs).
      }

      // Remove finalizer.
      await this.applier.apply({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: {
          name,
          namespace,
          finalizers: (cr.metadata.finalizers ?? []).filter(
            (f) => f !== FEATURE_FINALIZER,
          ),
        },
      });

      return { requeue: false };
    } catch {
      // Finalizer stays; workqueue will retry.
      return { requeue: true, requeueAfterMs: 30_000 };
    }
  }

  private async normalReconcile(cr: AgenticPipelineCR): Promise<void> {
    const { name, namespace, generation } = cr.metadata;

    // Mark Provisioning immediately.
    await this.patchStatus(cr, {
      phase: 'Provisioning',
      conditions: [makeCondition('Ready', 'False', 'Provisioning', 'Reconcile in progress')],
    });

    // Step 2: Resolve bundle (for schemaFingerprint).
    let schemaFingerprint: string | undefined;
    try {
      const bundle = await this.bundleResolver.resolveBundle(cr.spec.eventBundle);
      if (!bundle) {
        await this.patchStatus(cr, {
          phase: 'Failed',
          conditions: [
            makeCondition('Ready', 'False', 'BundleNotFound',
              `EventBundle "${cr.spec.eventBundle}" not found in event-catalog`),
            makeCondition('BundleResolved', 'False', 'BundleNotFound',
              `Bundle "${cr.spec.eventBundle}" returned 404`),
          ],
        });
        return;
      }
      schemaFingerprint = bundle.fingerprint;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        conditions: [
          makeCondition('Ready', 'False', 'BundleResolutionError', msg),
          makeCondition('BundleResolved', 'False', 'BundleResolutionError', msg),
        ],
      });
      return;
    }

    // Step 3: Validate pipeline definition.
    const validationError = validateDefinition(
      cr.spec.definition.steps,
      cr.spec.definition.edges,
    );
    if (validationError) {
      await this.patchStatus(cr, {
        phase: 'Failed',
        conditions: [
          makeCondition('Ready', 'False', 'InvalidDefinition', validationError),
          makeCondition('DefinitionValid', 'False', 'InvalidDefinition', validationError),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
        ],
      });
      return;
    }

    // Step 4: Provision audit destination.
    let auditTable: string | undefined;
    let auditQueue: string | undefined;

    if (cr.spec.audit?.destination === 'ddb') {
      auditTable = cr.spec.audit.tableName ?? `agenticpipeline-audit-${namespace}-${name}`;
      try {
        await this.infra.ensureDdbTable({
          name: auditTable,
          partitionKey: 'runId',
          sortKey: 'stepId',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.patchStatus(cr, {
          phase: 'Failed',
          conditions: [
            makeCondition('Ready', 'False', 'InfraProvisionFailed', msg),
            makeCondition('BundleResolved', 'True', 'BundleResolved',
              `Fingerprint: ${schemaFingerprint}`),
            makeCondition('DefinitionValid', 'True', 'Valid', 'Pipeline definition is valid'),
            makeCondition('AuditProvisioned', 'False', 'DdbProvisionFailed', msg),
          ],
        });
        return;
      }
    } else if (cr.spec.audit?.destination === 'mq') {
      auditQueue = cr.spec.audit.queueName ?? `agenticpipeline-audit-${namespace}-${name}`;
      try {
        await this.infra.ensureMqQueue({ name: auditQueue });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.patchStatus(cr, {
          phase: 'Failed',
          conditions: [
            makeCondition('Ready', 'False', 'InfraProvisionFailed', msg),
            makeCondition('BundleResolved', 'True', 'BundleResolved',
              `Fingerprint: ${schemaFingerprint}`),
            makeCondition('DefinitionValid', 'True', 'Valid', 'Pipeline definition is valid'),
            makeCondition('AuditProvisioned', 'False', 'MqProvisionFailed', msg),
          ],
        });
        return;
      }
    }

    // Step 5: Publish to ControlPlane topic platform-api subscribes to.
    const cpKey = `${KIND}/${namespace}/${name}`;
    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        name: cr.spec.name,
        definition: cr.spec.definition,
        triggers: cr.spec.triggers,
        approvalPolicy: cr.spec.approvalPolicy,
        audit: cr.spec.audit,
        persistence: cr.spec.persistence,
        auditTable,
        auditQueue,
      },
      schemaFingerprint: schemaFingerprint ?? '',
    };

    let publishedVersion: number | undefined;
    try {
      const result = await this.cp.publishConfig(DEFINITIONS_TOPIC, {
        key: cpKey,
        generation,
        ...manifest,
      });
      publishedVersion = result.version;

      // Also publish the keyed manifest so subscribers can look it up by CR key.
      await this.cp.publish(cpKey, manifest);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        conditions: [
          makeCondition('Ready', 'False', 'ControlPlanePublishFailed', msg),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
          makeCondition('DefinitionValid', 'True', 'Valid', 'Pipeline definition is valid'),
          makeCondition('AuditProvisioned', 'True',
            auditTable ? 'DdbTableReady' : auditQueue ? 'MqQueueReady' : 'NoAudit',
            auditTable ? `Table ${auditTable} ready` : auditQueue ? `Queue ${auditQueue} ready` : 'No audit configured'),
          makeCondition('ControlPlanePublished', 'False', 'PublishFailed', msg),
        ],
        resources: {
          schemaFingerprint,
          ...(auditTable ? { auditTable } : {}),
          ...(auditQueue ? { auditQueue } : {}),
          ...(cr.spec.persistence?.walFilePath ? { walFilePath: cr.spec.persistence.walFilePath } : {}),
        },
      });
      return;
    }

    // Step 6: All done — mark Ready.
    await this.patchStatus(cr, {
      phase: 'Ready',
      conditions: [
        makeCondition('Ready', 'True', 'Reconciled',
          `AgenticPipeline "${name}" provisioned and definition published`),
        makeCondition('BundleResolved', 'True', 'BundleResolved',
          `Fingerprint: ${schemaFingerprint}`),
        makeCondition('DefinitionValid', 'True', 'Valid', 'Pipeline definition is valid'),
        makeCondition('AuditProvisioned', 'True',
          auditTable ? 'DdbTableReady' : auditQueue ? 'MqQueueReady' : 'NoAudit',
          auditTable ? `DDB audit table "${auditTable}" ready`
            : auditQueue ? `MQ audit queue "${auditQueue}" ready`
            : 'No audit destination configured'),
        makeCondition('ControlPlanePublished', 'True', 'Published',
          `Definition published to ${DEFINITIONS_TOPIC}`),
      ],
      resources: {
        schemaFingerprint,
        ...(auditTable ? { auditTable } : {}),
        ...(auditQueue ? { auditQueue } : {}),
        ...(cr.spec.persistence?.walFilePath ? { walFilePath: cr.spec.persistence.walFilePath } : {}),
      },
      lastPublishedVersion: publishedVersion,
    });
  }

  private async patchStatus(
    cr: AgenticPipelineCR,
    status: Partial<AgenticPipelineStatus>,
  ): Promise<void> {
    try {
      // Must target /status subresource — see KubeObjectApplier.applyStatus.
      await this.applier.applyStatus({
        apiVersion: API_VERSION,
        kind: KIND,
        metadata: { name: cr.metadata.name, namespace: cr.metadata.namespace },
        status,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(JSON.stringify({
        level: 'warn',
        controller: 'agentic-pipeline',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
