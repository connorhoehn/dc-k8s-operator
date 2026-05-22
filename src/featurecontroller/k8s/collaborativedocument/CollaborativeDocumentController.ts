// src/featurecontroller/k8s/collaborativedocument/CollaborativeDocumentController.ts
//
// TODO: register CollaborativeDocumentController in src/controlplane/operator/cmd/operator.ts
// TODO: add platform-feature-crds RBAC entry for collaborativedocuments
// (Both deferred — sibling agents own operator.ts/clusterrole.yaml in this wave.)
//
// Controller for CollaborativeDocument CRs (platform.connorhoehn.dev/v1alpha1).
// Extends the base Controller class; delegates business logic to
// CollaborativeDocumentReconciler.

import { Controller, type ControllerOptions, type ReconcileOutcome, type ReconcileRequest } from '../../../controlplane/k8s/operator/Controller.js';
import { CollaborativeDocumentReconciler } from './CollaborativeDocumentReconciler.js';
import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { CollaborativeDocumentCR } from './types.js';

export const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';

export type CollaborativeDocumentControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
};

export class CollaborativeDocumentController extends Controller {
  private readonly reconciler: CollaborativeDocumentReconciler;

  constructor(opts: CollaborativeDocumentControllerOptions) {
    super({ ...opts, apiVersion: FEATURE_API_VERSION, kind: 'CollaborativeDocument' });
    this.reconciler = new CollaborativeDocumentReconciler({
      applier: opts.applier,
      bundleResolver: opts.bundleResolver,
      controlPlaneClient: opts.controlPlaneClient,
      infraProvisioner: opts.infraProvisioner,
    });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const key = `${namespace}/${name}`;

    const raw = await this.applier.get(FEATURE_API_VERSION, 'CollaborativeDocument', namespace, name);
    if (!raw) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const cr = raw as unknown as CollaborativeDocumentCR;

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
