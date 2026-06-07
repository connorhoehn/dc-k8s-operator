// WorkloadController — reconciles Workload CRs into Deployment/StatefulSet + Service.
//
// Extends Controller base class; uses WorkloadReconciler internally for the
// actual object generation so generation logic stays testable in isolation.
// The controller layer handles:
//   - Owner references for cascade delete
//   - Service provisioning alongside the compute object
//   - Requeue-after on partial failure

import { Controller, ControllerOptions, ReconcileRequest, ReconcileOutcome } from '../operator/Controller';
import { CrdMetricEmitter } from '../metrics/CrdMetricEmitter';
import { buildDeployment } from './DeploymentGenerator';
import { buildStatefulSet } from './StatefulSetGenerator';
import { buildJob } from './JobGenerator';
import { buildCronJob } from './CronJobGenerator';
import { deriveWorkloadPhase } from './WorkloadStatusProjector';
import type { K8sObject, OwnerReference, Workload } from './types';

type ChildKind = 'Deployment' | 'StatefulSet' | 'Job' | 'CronJob';
const BATCH_KINDS: ReadonlySet<ChildKind> = new Set(['Job', 'CronJob']);

const WORKLOAD_API_VERSION = 'distributed-core.dev/v1alpha1';
const FIELD_MANAGER = 'distributed-core-operator';

export type WorkloadControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  emitter?: CrdMetricEmitter;
};

export class WorkloadController extends Controller {
  private readonly emitter?: CrdMetricEmitter;

  constructor(opts: WorkloadControllerOptions) {
    super({ ...opts, apiVersion: WORKLOAD_API_VERSION, kind: 'Workload' });
    this.emitter = opts.emitter;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const key = `${req.namespace}/${req.name}`;
    const workload = await this.applier.get(WORKLOAD_API_VERSION, 'Workload', req.namespace, req.name) as Workload | null;

    if (!workload) {
      this.emitter?.clearWorkload(req.name, req.namespace);
      return { reason: `${key}: not found (likely deleted)` };
    }

    const { name, namespace, uid, generation } = workload.metadata;
    const ownerRefs = uid
      ? [{ apiVersion: WORKLOAD_API_VERSION, kind: 'Workload', name, uid, controller: true, blockOwnerDeletion: true }]
      : [];

    try {
      // Build child compute object based on spec.kind (CRD enum), with
      // back-compat for the deprecated spec.stateful boolean.
      const childObj: K8sObject = this.buildDesiredChild(workload);

      // Attach owner reference so deletion cascades.
      childObj.metadata = {
        ...childObj.metadata,
        ownerReferences: ownerRefs,
      };

      await this.applier.apply(childObj);

      // Provision a ClusterIP Service only for long-running kinds.
      // Job/CronJob workloads don't take inbound traffic.
      const isBatch = BATCH_KINDS.has(childObj.kind as ChildKind);
      if (!isBatch) {
        await this.applier.apply(this.buildService(workload, namespace, ownerRefs));
      }

      // Patch status with child reference and Ready=True.
      await this.patchStatus(workload, childObj, generation, 'True', 'Reconciled', `${childObj.kind} applied`);

      this.emitter?.onWorkload({ name, namespace, phase: deriveWorkloadPhase(workload, true) });

      return {
        reason: `${key}: applied ${childObj.kind}${isBatch ? '' : ' + Service'}`,
        requeueAfterMs: 30_000,   // periodic sync to pick up Deployment condition changes
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(workload, null, generation, 'False', 'ReconcileFailed', msg);
      this.emitter?.onWorkload({ name, namespace, phase: deriveWorkloadPhase(workload, false) });
      return { reason: `${key}: reconcile failed — ${msg}`, requeueAfterMs: 15_000 };
    }
  }

  private buildDesiredChild(workload: Workload): K8sObject {
    const kind = workload.spec.kind;
    if (kind === 'Job') return buildJob(workload);
    if (kind === 'CronJob') return buildCronJob(workload);
    if (kind === 'StatefulSet' || workload.spec.stateful === true) return buildStatefulSet(workload);
    return buildDeployment(workload);
  }

  private buildService(workload: Workload, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
    const name = `${workload.metadata.name}-svc`;
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name,
        namespace,
        labels: {
          'app.kubernetes.io/name': workload.metadata.name,
          'app.kubernetes.io/managed-by': FIELD_MANAGER,
        },
        ownerReferences: ownerRefs,
      },
      spec: {
        selector: { 'app.kubernetes.io/name': workload.metadata.name },
        ports: [{ name: 'http', port: 8080, targetPort: 8080, protocol: 'TCP' }],
        type: 'ClusterIP',
      },
    };
  }

  private async patchStatus(
    workload: Workload,
    child: K8sObject | null,
    generation: number | undefined,
    readyStatus: 'True' | 'False',
    readyReason: string,
    readyMessage: string,
  ): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: WORKLOAD_API_VERSION,
        kind: 'Workload',
        metadata: { name: workload.metadata.name, namespace: workload.metadata.namespace },
        status: {
          observedGeneration: generation,
          ...(child ? { childRef: { kind: child.kind as ChildKind, name: child.metadata.name } } : {}),
          conditions: [{
            type: 'Ready',
            status: readyStatus,
            reason: readyReason,
            message: readyMessage,
            lastTransitionTime: new Date().toISOString(),
          }],
        },
      } as K8sObject);
    } catch (err) {
      console.error('[WorkloadController] patchStatus failed', err);
    }
  }
}
