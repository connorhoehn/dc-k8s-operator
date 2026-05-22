// src/featurecontroller/k8s/agenticpipeline/AgenticPipelineController.ts
//
// Controller for AgenticPipeline CRs (platform.connorhoehn.dev/v1alpha1).
// Extends the base Controller class; delegates business logic to
// AgenticPipelineReconciler.
//
// TODO: Wire this controller into src/controlplane/operator/cmd/operator.ts
//       when Phase 3c lands. A sibling agent owns that file — do not modify it here.

import { Controller, type ControllerOptions, type ReconcileOutcome, type ReconcileRequest } from '../../../controlplane/k8s/operator/Controller.js';
import { AgenticPipelineReconciler } from './AgenticPipelineReconciler.js';
import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { AgenticPipelineCR } from './types.js';

export const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';

export type AgenticPipelineControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
};

export class AgenticPipelineController extends Controller {
  private readonly reconciler: AgenticPipelineReconciler;

  constructor(opts: AgenticPipelineControllerOptions) {
    super({ ...opts, apiVersion: FEATURE_API_VERSION, kind: 'AgenticPipeline' });
    this.reconciler = new AgenticPipelineReconciler({
      applier: opts.applier,
      bundleResolver: opts.bundleResolver,
      controlPlaneClient: opts.controlPlaneClient,
      infraProvisioner: opts.infraProvisioner,
    });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const key = `${namespace}/${name}`;

    const raw = await this.applier.get(FEATURE_API_VERSION, 'AgenticPipeline', namespace, name);
    if (!raw) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const cr = raw as unknown as AgenticPipelineCR;

    try {
      await this.reconciler.reconcile(cr);
      return {
        reason: `${key}: reconciled`,
        requeueAfterMs: 30_000,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        reason: `${key}: unhandled error — ${msg}`,
        requeueAfterMs: 15_000,
      };
    }
  }
}
