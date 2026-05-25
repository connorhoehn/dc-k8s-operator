// src/featurecontroller/k8s/videohangout/VideoHangoutReconciler.ts
//
// Reconcile loop for VideoHangout CRs.
//
// Steps (normal path):
//   0. If deletionTimestamp set → handleDeletion()
//   1. Ensure FEATURE_FINALIZER is present.
//   2. Apply child RealtimeChannel CR with owner reference set to this VideoHangout.
//   3. Wait for child RealtimeChannel.status.phase === 'Ready'.
//      If not yet Ready → set phase=WaitingForChannel and return (requeue).
//   4. Optionally ping LVS health endpoint (GET ${lvsConfig.baseUrl}/health).
//      Records lvsHealthOk in status.  A health failure is Degraded, NOT Fatal —
//      the CR is still marked Ready (LVS manages its own lifecycle).
//   5. Resolve bundle → schemaFingerprint.
//   6. Publish full hangout config via ControlPlaneClient to "feature.video-hangout.*".
//   7. Patch CR status: phase=Ready.
//
// Deletion path (handleDeletion):
//   - Unpublish from ControlPlaneChannel.
//   - Remove finalizer (child RealtimeChannel cascades via owner ref → its own finalizer runs).
//   - On error: log + requeue after 30s.
//
// NOTE: This reconciler does NOT provision LVS sessions.
// LVS sessions are created on-demand when users start hangouts; LVS owns its own lifecycle.

import type { BundleResolver } from '../../common/BundleResolver.js';
import type { ControlPlaneClient, FeatureManifest } from '../../common/ControlPlaneClient.js';
import type { ObjectApplier, K8sObject } from '../../../controlplane/k8s/workload/types.js';
import type { VideoHangoutCR, VideoHangoutStatus } from './types.js';
import { FEATURE_FINALIZER } from '../../common/finalizers.js';

const API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
const KIND = 'VideoHangout';
const CHILD_KIND = 'RealtimeChannel';

/** Timeout for the LVS health check ping. */
const LVS_HEALTH_TIMEOUT_MS = 5_000;

export interface ReconcileResult {
  requeue: boolean;
  requeueAfterMs?: number;
}

export interface VideoHangoutReconcilerOptions {
  applier: ObjectApplier;
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  /**
   * Override fetch function for LVS health checks.
   * Defaults to global fetch. Inject a stub in tests.
   */
  fetchFn?: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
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

/** Derive child RealtimeChannel name from the parent VideoHangout name. */
function childChannelName(hangoutName: string): string {
  return `${hangoutName}-channel`;
}

/** Control-plane publish key. */
function cpKey(namespace: string, name: string): string {
  return `${KIND}/${namespace}/${name}`;
}

export class VideoHangoutReconciler {
  private readonly applier: ObjectApplier;
  private readonly bundleResolver: BundleResolver;
  private readonly cp: ControlPlaneClient;
  private readonly fetchFn: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

  constructor(opts: VideoHangoutReconcilerOptions) {
    this.applier = opts.applier;
    this.bundleResolver = opts.bundleResolver;
    this.cp = opts.controlPlaneClient;
    this.fetchFn = opts.fetchFn ??
      ((url, init) => fetch(url, init) as Promise<{ ok: boolean; status: number }>);
  }

  async reconcile(cr: VideoHangoutCR): Promise<ReconcileResult> {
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

    // Steps 2-7: Normal reconcile.
    await this.normalReconcile(cr);
    return { requeue: false };
  }

  private async handleDeletion(cr: VideoHangoutCR): Promise<ReconcileResult> {
    const { name, namespace } = cr.metadata;
    const key = cpKey(namespace, name);

    try {
      // Unpublish from ControlPlaneChannel so gateway deregisters the route.
      await this.cp.unpublish(key);

      // Remove finalizer. Child RealtimeChannel is GC'd via owner reference,
      // which triggers its own finalizer.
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

  private async normalReconcile(cr: VideoHangoutCR): Promise<void> {
    const { name, namespace, generation, uid } = cr.metadata;

    // Mark Pending immediately.
    await this.patchStatus(cr, {
      phase: 'Pending',
      observedGeneration: generation,
      conditions: [makeCondition('Ready', 'False', 'Pending', 'Reconcile in progress')],
    });

    // Step 2: Synthesize child RealtimeChannel CR with owner reference.
    const childName = childChannelName(name);
    const childCR: K8sObject = {
      apiVersion: API_VERSION,
      kind: CHILD_KIND,
      metadata: {
        name: childName,
        namespace,
        ...(uid
          ? {
              ownerReferences: [
                {
                  apiVersion: API_VERSION,
                  kind: KIND,
                  name,
                  uid,
                  controller: true,
                  blockOwnerDeletion: true,
                },
              ],
            }
          : {}),
      },
      spec: {
        channelName: cr.spec.channel,
        eventBundle: cr.spec.eventBundle,
        permissions: {
          publishers: cr.spec.permissions.hosts,
          subscribers: [
            ...cr.spec.permissions.participants,
            ...(cr.spec.permissions.viewers ?? []),
          ],
        },
      },
    };

    try {
      await this.applier.apply(childCR);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'ChildChannelApplyFailed', msg),
          makeCondition('ChildChannelReady', 'False', 'ChildChannelApplyFailed', msg),
        ],
      });
      return;
    }

    // Step 3: Wait for child RealtimeChannel to be Ready.
    const childRaw = await this.applier.get(API_VERSION, CHILD_KIND, namespace, childName);
    const childPhase = (childRaw as { status?: { phase?: string } } | null)?.status?.phase;

    if (childPhase !== 'Ready') {
      await this.patchStatus(cr, {
        phase: 'WaitingForChannel',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'WaitingForChannel',
            `Child RealtimeChannel "${childName}" phase=${childPhase ?? 'unknown'}; waiting`),
          makeCondition('ChildChannelReady', 'False', 'NotYetReady',
            `RealtimeChannel "${childName}" not yet Ready`),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
        },
      });
      return;
    }

    // Step 4: Optionally ping LVS health endpoint.
    // A failure is NOT fatal — gateway still gets the config; LVS manages its own lifecycle.
    let lvsHealthOk: boolean | undefined;
    const lvsHealthUrl = `${cr.spec.lvsConfig.baseUrl}/health`;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
      const timeoutHandle = controller
        ? setTimeout(() => controller.abort(), LVS_HEALTH_TIMEOUT_MS)
        : undefined;
      try {
        const res = await this.fetchFn(lvsHealthUrl, controller ? { signal: controller.signal } : undefined);
        lvsHealthOk = res.ok;
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
    } catch {
      lvsHealthOk = false;
    }

    // Step 5: Resolve bundle → schemaFingerprint.
    let schemaFingerprint: string | undefined;
    try {
      const bundle = await this.bundleResolver.resolveBundle(cr.spec.eventBundle);
      if (!bundle) {
        await this.patchStatus(cr, {
          phase: 'Failed',
          observedGeneration: generation,
          conditions: [
            makeCondition('Ready', 'False', 'BundleNotFound',
              `EventBundle "${cr.spec.eventBundle}" not found in event-catalog`),
            makeCondition('ChildChannelReady', 'True', 'ChildReady',
              `RealtimeChannel "${childName}" is Ready`),
            makeCondition('BundleResolved', 'False', 'BundleNotFound',
              `Bundle "${cr.spec.eventBundle}" returned 404`),
          ],
          resources: {
            realtimeChannelRef: { name: childName, namespace },
            lvsHealthOk,
          },
        });
        return;
      }
      schemaFingerprint = bundle.fingerprint;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'BundleResolutionError', msg),
          makeCondition('ChildChannelReady', 'True', 'ChildReady',
            `RealtimeChannel "${childName}" is Ready`),
          makeCondition('BundleResolved', 'False', 'BundleResolutionError', msg),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
          lvsHealthOk,
        },
      });
      return;
    }

    // Step 6: Publish to ControlPlane.
    const key = cpKey(namespace, name);
    const manifest: FeatureManifest = {
      kind: KIND,
      namespace,
      name,
      spec: {
        channel: cr.spec.channel,
        lvsConfig: cr.spec.lvsConfig,
        permissions: cr.spec.permissions,
        childRealtimeChannel: childName,
        lvsHealthOk,
      },
      schemaFingerprint: schemaFingerprint ?? '',
    };

    try {
      await this.cp.publish(key, manifest);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.patchStatus(cr, {
        phase: 'Failed',
        observedGeneration: generation,
        conditions: [
          makeCondition('Ready', 'False', 'ControlPlanePublishFailed', msg),
          makeCondition('ChildChannelReady', 'True', 'ChildReady',
            `RealtimeChannel "${childName}" is Ready`),
          makeCondition('BundleResolved', 'True', 'BundleResolved',
            `Fingerprint: ${schemaFingerprint}`),
          makeCondition('ControlPlanePublished', 'False', 'PublishFailed', msg),
        ],
        resources: {
          realtimeChannelRef: { name: childName, namespace },
          lvsHealthOk,
          schemaFingerprint,
        },
      });
      return;
    }

    // Step 7: All done — mark Ready.
    // LVS health failure is noted but does not prevent Ready phase.
    const lvsCondition = lvsHealthOk === false
      ? makeCondition('LvsHealthy', 'False', 'LvsUnreachable',
          `LVS health check at ${lvsHealthUrl} failed; gateway config published anyway`)
      : makeCondition('LvsHealthy', 'True', 'LvsReachable',
          `LVS health check at ${lvsHealthUrl} succeeded`);

    await this.patchStatus(cr, {
      phase: 'Ready',
      observedGeneration: generation,
      conditions: [
        makeCondition('Ready', 'True', 'Reconciled',
          'VideoHangout channel config published; child RealtimeChannel Ready'),
        makeCondition('ChildChannelReady', 'True', 'ChildReady',
          `RealtimeChannel "${childName}" is Ready`),
        makeCondition('BundleResolved', 'True', 'BundleResolved',
          `Fingerprint: ${schemaFingerprint}`),
        makeCondition('ControlPlanePublished', 'True', 'Published',
          `Hangout config published for VideoHangout "${name}"`),
        lvsCondition,
      ],
      resources: {
        realtimeChannelRef: { name: childName, namespace },
        lvsHealthOk,
        schemaFingerprint,
      },
    });
  }

  private async patchStatus(
    cr: VideoHangoutCR,
    status: VideoHangoutStatus,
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
        controller: 'video-hangout',
        msg: 'patchStatus failed',
        namespace: cr.metadata.namespace,
        name: cr.metadata.name,
        err: msg,
      }));
    }
  }
}
