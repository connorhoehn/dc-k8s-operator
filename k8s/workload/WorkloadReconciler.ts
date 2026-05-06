// src/controlplane/k8s/workload/WorkloadReconciler.ts
//
// Skeleton reconciler for the Workload CRD (hub#1527).
// Watches Workload CR events, computes the desired child object (Deployment
// or StatefulSet), and applies it via the injected ObjectApplier.
//
// Design notes:
// - No direct dependency on @kubernetes/client-node; callers inject ObjectApplier.
// - The reconcile() method is idempotent: safe to call on any event type.
// - Child generators (PodSpecBuilder, probe builder, etc.) are added in follow-on
//   tasks (hub#1528–1532) and plugged in here.

import type {
  K8sObject,
  ObjectApplier,
  OwnerReference,
  ReconcileResult,
  Workload,
  WorkloadStatus,
} from './types';

const WORKLOAD_API_VERSION = 'core.distributed.dev/v1alpha1';
const FIELD_MANAGER = 'distributed-core-operator';

export interface WorkloadReconcilerOptions {
  applier: ObjectApplier;
}

export class WorkloadReconciler {
  private readonly applier: ObjectApplier;

  constructor(opts: WorkloadReconcilerOptions) {
    this.applier = opts.applier;
  }

  /**
   * Reconcile a single Workload CR. Called by the watch loop for every
   * add/update/delete event. Returns a ReconcileResult that may request
   * a requeue (e.g. after a transient failure).
   */
  async reconcile(workload: Workload): Promise<ReconcileResult> {
    const { name, namespace } = workload.metadata;
    const key = `${namespace}/${name}`;

    // Deleted workloads: the garbage collector will clean up owned children
    // via ownerReferences. Nothing to do here.
    if (workload.metadata.annotations?.['core.distributed.dev/delete-requested'] === 'true') {
      return { reason: `${key}: delete-requested, GC will handle children` };
    }

    try {
      const desired = this.buildDesiredChild(workload);
      await this.applier.apply(desired);

      await this.patchStatus(workload, {
        observedGeneration: workload.metadata.generation,
        childRef: {
          kind: desired.kind as 'Deployment' | 'StatefulSet',
          name: desired.metadata.name,
        },
        conditions: [
          {
            type: 'Ready',
            status: 'True',
            reason: 'Reconciled',
            message: `Child ${desired.kind} applied`,
            lastTransitionTime: new Date().toISOString(),
          },
        ],
      });

      return { reason: `${key}: reconciled → ${desired.kind}/${desired.metadata.name}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);

      await this.patchStatus(workload, {
        observedGeneration: workload.metadata.generation,
        conditions: [
          {
            type: 'Ready',
            status: 'False',
            reason: 'ReconcileFailed',
            message: msg,
            lastTransitionTime: new Date().toISOString(),
          },
        ],
      });

      // Requeue after 10 s for transient errors
      return { requeueAfterMs: 10_000, reason: `${key}: reconcile failed: ${msg}` };
    }
  }

  /**
   * Compute the desired child object from the Workload spec.
   * Delegates to the child-specific generators once they land (hub#1528–1532).
   */
  buildDesiredChild(workload: Workload): K8sObject {
    const { name, namespace } = workload.metadata;
    const isStateful = workload.spec.stateful === true;
    const childName = name;

    const ownerRef: OwnerReference = {
      apiVersion: WORKLOAD_API_VERSION,
      kind: 'Workload',
      name,
      uid: workload.metadata.uid ?? '',
      controller: true,
      blockOwnerDeletion: true,
    };

    const labels = {
      'app.kubernetes.io/name': name,
      'app.kubernetes.io/managed-by': FIELD_MANAGER,
      'core.distributed.dev/workload': name,
    };

    const podTemplate = this.buildPodTemplate(workload);

    if (isStateful) {
      return {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: {
          name: childName,
          namespace,
          labels,
          ownerReferences: [ownerRef],
        },
        spec: {
          serviceName: childName,
          replicas: workload.spec.replicas ?? 1,
          selector: { matchLabels: { 'core.distributed.dev/workload': name } },
          template: podTemplate,
          // volumeClaimTemplates injected by StatefulSet generator (hub#1532)
          volumeClaimTemplates: [],
        },
      };
    }

    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: childName,
        namespace,
        labels,
        ownerReferences: [ownerRef],
      },
      spec: {
        replicas: workload.spec.replicas ?? 1,
        selector: { matchLabels: { 'core.distributed.dev/workload': name } },
        template: podTemplate,
        strategy: { type: 'RollingUpdate' },
      },
    };
  }

  /**
   * Builds the pod template spec. Full implementation delegated to
   * PodSpecBuilder (hub#1528); this stub is a valid minimal placeholder.
   */
  private buildPodTemplate(workload: Workload): K8sObject['spec'] {
    const { name } = workload.metadata;
    return {
      metadata: {
        labels: { 'core.distributed.dev/workload': name },
      },
      spec: {
        terminationGracePeriodSeconds: workload.spec.terminationGracePeriodSeconds ?? 30,
        containers: [
          {
            name,
            image: workload.spec.image,
            command: workload.spec.command,
            args: workload.spec.args,
            env: workload.spec.env ?? [],
            envFrom: workload.spec.envFrom ?? [],
            resources: workload.spec.resources ?? {},
            // Probes injected by probe builder (hub#1529)
          },
        ],
        // Security context injected by hub#1530
      },
    };
  }

  /** Patches the Workload status sub-resource. Best-effort — never throws. */
  private async patchStatus(workload: Workload, status: WorkloadStatus): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: WORKLOAD_API_VERSION,
        kind: 'Workload',
        metadata: {
          name: workload.metadata.name,
          namespace: workload.metadata.namespace,
        },
        spec: { status } as K8sObject['spec'],
      });
    } catch {
      // Status update is best-effort; the reconcile loop will retry on the next event.
    }
  }
}
