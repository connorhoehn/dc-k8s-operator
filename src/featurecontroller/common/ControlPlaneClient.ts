// src/featurecontroller/common/ControlPlaneClient.ts
//
// Phase 1 implementation: publishes derived feature manifests to a K8s ConfigMap
// in the operator's namespace. Consumers (gateway, platform-api) watch ConfigMaps
// with label platform.connorhoehn.dev/control-plane=true.
//
// Phase 3 migration: replace the ConfigMap write with a DC ControlPlaneChannel
// (Redis Pub/Sub + Hash) call. The interface is intentionally compatible with that
// future DC primitive — callers do not need to change.

import type { ObjectApplier, K8sObject } from '../../controlplane/k8s/workload/types.js';

/** A derived feature manifest published to runtime consumers. */
export interface FeatureManifest {
  /** CRD kind: 'RealtimeChannel' | 'ChatRoom' | ... */
  kind: string;
  namespace: string;
  name: string;
  /** CRD-specific derived configuration for the runtime tier. */
  spec: unknown;
  schemaFingerprint: string;
  /** ISO 8601; present on delete notification. */
  deletedAt?: string;
}

export interface ControlPlaneClientOptions {
  applier: ObjectApplier;
  /** Operator namespace where ConfigMaps are written. */
  operatorNamespace: string;
}

const LABEL_KEY = 'platform.connorhoehn.dev/control-plane';
const LABEL_VALUE = 'true';
const MANAGED_BY_LABEL = 'platform.connorhoehn.dev/managed-by';
const MANAGED_BY_VALUE = 'feature-controller';

/** Derives a deterministic ConfigMap name from the publish key.
 *  Key format: "RealtimeChannel/my-namespace/my-name"
 *  ConfigMap name: "cp-realtimechannel-my-namespace-my-name" (lower, truncated to 63 chars).
 */
function configMapName(key: string): string {
  const slug = key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `cp-${slug}`.slice(0, 63);
}

export class ControlPlaneClient {
  private readonly applier: ObjectApplier;
  private readonly namespace: string;

  constructor(opts: ControlPlaneClientOptions) {
    this.applier = opts.applier;
    this.namespace = opts.operatorNamespace;
  }

  /**
   * Publish a derived feature manifest to the control plane.
   * Creates or updates a ConfigMap named `cp-<key-slug>` with the serialised
   * manifest. The ConfigMap is labelled so consumers can watch the right set.
   */
  async publish(key: string, manifest: FeatureManifest): Promise<void> {
    const name = configMapName(key);
    const configMap: K8sObject = {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name,
        namespace: this.namespace,
        labels: {
          [LABEL_KEY]: LABEL_VALUE,
          [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
          'platform.connorhoehn.dev/feature-kind': manifest.kind.toLowerCase(),
          'platform.connorhoehn.dev/feature-namespace': manifest.namespace,
          'platform.connorhoehn.dev/feature-name': manifest.name,
        },
        annotations: {
          'platform.connorhoehn.dev/publish-key': key,
        },
      },
      // ConfigMap data lives in .spec for the generic applier; the real ConfigMap
      // uses .data but ObjectApplier accepts any shape.
      spec: undefined,
    };

    // ConfigMaps use .data not .spec — attach via cast.
    (configMap as unknown as Record<string, unknown>)['data'] = {
      manifest: JSON.stringify(manifest),
      updatedAt: new Date().toISOString(),
    };

    await this.applier.apply(configMap);
  }

  /**
   * Unpublish a feature manifest (e.g. on CR deletion).
   * Deletes the ConfigMap that was previously created by publish().
   */
  async unpublish(key: string): Promise<void> {
    const name = configMapName(key);
    await this.applier.delete('v1', 'ConfigMap', this.namespace, name);
  }
}
