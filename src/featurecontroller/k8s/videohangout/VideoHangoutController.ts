// src/featurecontroller/k8s/videohangout/VideoHangoutController.ts
//
// Controller for VideoHangout CRs (platform.connorhoehn.dev/v1alpha1).
// Extends the base Controller class; delegates business logic to
// VideoHangoutReconciler.

import { Controller, type ControllerOptions, type ReconcileOutcome, type ReconcileRequest } from '../../../controlplane/k8s/operator/Controller.js';
import { VideoHangoutReconciler } from './VideoHangoutReconciler.js';
import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient } from '../../common/ControlPlaneClient.js';
import type { VideoHangoutCR } from './types.js';

export const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';

export type VideoHangoutControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
};

export class VideoHangoutController extends Controller {
  private readonly reconciler: VideoHangoutReconciler;

  constructor(opts: VideoHangoutControllerOptions) {
    super({ ...opts, apiVersion: FEATURE_API_VERSION, kind: 'VideoHangout' });
    this.reconciler = new VideoHangoutReconciler({
      applier: opts.applier,
      bundleResolver: opts.bundleResolver,
      controlPlaneClient: opts.controlPlaneClient,
    });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const key = `${namespace}/${name}`;

    const raw = await this.applier.get(FEATURE_API_VERSION, 'VideoHangout', namespace, name);
    if (!raw) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const cr = raw as unknown as VideoHangoutCR;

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
