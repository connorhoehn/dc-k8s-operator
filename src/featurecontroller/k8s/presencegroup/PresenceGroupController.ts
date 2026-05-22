// src/featurecontroller/k8s/presencegroup/PresenceGroupController.ts
//
// Controller for PresenceGroup CRs (platform.connorhoehn.dev/v1alpha1).
// Extends the base Controller class; delegates business logic to
// PresenceGroupReconciler.

import { Controller, type ControllerOptions, type ReconcileOutcome, type ReconcileRequest } from '../../../controlplane/k8s/operator/Controller.js';
import { PresenceGroupReconciler } from './PresenceGroupReconciler.js';
import type { ControlPlaneClient } from '../../common/ControlPlaneClient.js';
import type { PresenceGroupCR } from './types.js';

export const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';

export type PresenceGroupControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  controlPlaneClient: ControlPlaneClient;
};

export class PresenceGroupController extends Controller {
  private readonly reconciler: PresenceGroupReconciler;

  constructor(opts: PresenceGroupControllerOptions) {
    super({ ...opts, apiVersion: FEATURE_API_VERSION, kind: 'PresenceGroup' });
    this.reconciler = new PresenceGroupReconciler({
      applier: opts.applier,
      controlPlaneClient: opts.controlPlaneClient,
    });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const key = `${namespace}/${name}`;

    const raw = await this.applier.get(FEATURE_API_VERSION, 'PresenceGroup', namespace, name);
    if (!raw) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const cr = raw as unknown as PresenceGroupCR;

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
