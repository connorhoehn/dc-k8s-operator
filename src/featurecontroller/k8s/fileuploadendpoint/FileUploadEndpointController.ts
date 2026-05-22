// src/featurecontroller/k8s/fileuploadendpoint/FileUploadEndpointController.ts
//
// Controller for FileUploadEndpoint CRs (platform.connorhoehn.dev/v1alpha1).
// Extends the base Controller class; delegates business logic to
// FileUploadEndpointReconciler.

import { Controller, type ControllerOptions, type ReconcileOutcome, type ReconcileRequest } from '../../../controlplane/k8s/operator/Controller.js';
import { FileUploadEndpointReconciler } from './FileUploadEndpointReconciler.js';
import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { FileUploadEndpointCR } from './types.js';

export const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';

export type FileUploadEndpointControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
};

export class FileUploadEndpointController extends Controller {
  private readonly reconciler: FileUploadEndpointReconciler;

  constructor(opts: FileUploadEndpointControllerOptions) {
    super({ ...opts, apiVersion: FEATURE_API_VERSION, kind: 'FileUploadEndpoint' });
    this.reconciler = new FileUploadEndpointReconciler({
      applier: opts.applier,
      bundleResolver: opts.bundleResolver,
      controlPlaneClient: opts.controlPlaneClient,
      infraProvisioner: opts.infraProvisioner,
    });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const key = `${namespace}/${name}`;

    const raw = await this.applier.get(FEATURE_API_VERSION, 'FileUploadEndpoint', namespace, name);
    if (!raw) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const cr = raw as unknown as FileUploadEndpointCR;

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
