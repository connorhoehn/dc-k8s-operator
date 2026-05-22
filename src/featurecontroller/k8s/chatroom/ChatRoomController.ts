// src/featurecontroller/k8s/chatroom/ChatRoomController.ts
//
// Controller for ChatRoom CRs (platform.connorhoehn.dev/v1alpha1).
// Extends the base Controller class; delegates business logic to
// ChatRoomReconciler.

import { Controller, type ControllerOptions, type ReconcileOutcome, type ReconcileRequest } from '../../../controlplane/k8s/operator/Controller.js';
import { ChatRoomReconciler } from './ChatRoomReconciler.js';
import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient } from '../../common/ControlPlaneClient.js';
import type { InfraProvisioner } from '../../common/InfraProvisioner.js';
import type { ChatRoomCR } from './types.js';

export const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';

export type ChatRoomControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
};

export class ChatRoomController extends Controller {
  private readonly reconciler: ChatRoomReconciler;

  constructor(opts: ChatRoomControllerOptions) {
    super({ ...opts, apiVersion: FEATURE_API_VERSION, kind: 'ChatRoom' });
    this.reconciler = new ChatRoomReconciler({
      applier: opts.applier,
      bundleResolver: opts.bundleResolver,
      controlPlaneClient: opts.controlPlaneClient,
      infraProvisioner: opts.infraProvisioner,
    });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const key = `${namespace}/${name}`;

    const raw = await this.applier.get(FEATURE_API_VERSION, 'ChatRoom', namespace, name);
    if (!raw) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    const cr = raw as unknown as ChatRoomCR;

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
