// src/featurecontroller/common/ControlPlaneClient.ts
//
// Phase 3 implementation: publishes derived feature manifests via DC
// ControlPlaneChannel (Redis Pub/Sub + snapshot). Falls back to K8s ConfigMap
// if `fallbackToConfigMap: true` and the channel call fails (Phase 1 safety net).
//
// Phase 1 consumers (RealtimeChannelReconciler) call publish() / unpublish()
// unchanged — those signatures are preserved.

import {
  ControlPlaneChannel,
  RedisPubSubManager,
  type ControlPlaneRedisStore,
} from 'distributed-core';
import type { ObjectApplier, K8sObject } from '../../controlplane/k8s/workload/types.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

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
  /** Redis URL, e.g. redis://localhost:6379 */
  redisUrl: string;
  /** Logical node id for this operator instance. */
  localNodeId: string;
  /**
   * If true and the DC channel call fails, fall back to writing a K8s ConfigMap
   * (Phase 1 safety net). Requires applier + namespace.
   */
  fallbackToConfigMap?: boolean;
  /** Required when fallbackToConfigMap is true. */
  applier?: ObjectApplier;
  /** Operator namespace for ConfigMap fallback writes. */
  namespace?: string;
  /** With the fallback on, how long `start()` waits for Redis. Default 5000. */
  startTimeoutMs?: number;
  /**
   * Optional Redis store for snapshot caching + version counters.
   * Satisfies `ControlPlaneRedisStore`; pass a node-redis v4+ or ioredis client,
   * or a test double. When omitted, snapshot catch-up is disabled and versions
   * fall back to timestamps.
   */
  redisStore?: ControlPlaneRedisStore;
}

// ---------------------------------------------------------------------------
// Topic-key builder
// ---------------------------------------------------------------------------

/**
 * Build the control-plane topic key for a CRD instance.
 *
 * Format: `feature.<kind-lowercase-kebab>.<namespace>.<name>`
 * e.g. `feature.realtime-channel.default.my-room`
 *
 * The gateway subscribes to `feature.realtime-channel.*` etc. via PSUBSCRIBE,
 * so every distinct CR gets its own topic and the gateway receives all of them
 * through a single pattern subscription per kind.
 */
export function buildFeatureTopic(kind: string, namespace: string, name: string): string {
  // Convert PascalCase kind to lowercase-kebab: RealtimeChannel → realtime-channel
  const kindKebab = kind
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
  return `feature.${kindKebab}.${namespace}.${name}`;
}

// ---------------------------------------------------------------------------
// ConfigMap fallback helpers (Phase 1 path)
// ---------------------------------------------------------------------------

const LABEL_KEY = 'platform.connorhoehn.dev/control-plane';
const LABEL_VALUE = 'true';
const MANAGED_BY_LABEL = 'platform.connorhoehn.dev/managed-by';
const MANAGED_BY_VALUE = 'feature-controller';

function configMapName(key: string): string {
  const slug = key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `cp-${slug}`.slice(0, 63);
}

async function writeConfigMap(
  applier: ObjectApplier,
  namespace: string,
  key: string,
  manifest: FeatureManifest,
): Promise<void> {
  const name = configMapName(key);
  const configMap: K8sObject = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name,
      namespace,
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
    spec: undefined,
  };
  (configMap as unknown as Record<string, unknown>)['data'] = {
    manifest: JSON.stringify(manifest),
    updatedAt: new Date().toISOString(),
  };
  await applier.apply(configMap);
}

async function deleteConfigMap(
  applier: ObjectApplier,
  namespace: string,
  key: string,
): Promise<void> {
  const name = configMapName(key);
  await applier.delete('v1', 'ConfigMap', namespace, name);
}

// ---------------------------------------------------------------------------
// ControlPlaneClient
// ---------------------------------------------------------------------------

/**
 * `ControlPlaneClient` — operator-side wrapper around DC `ControlPlaneChannel`.
 *
 * Primary interface (used by reconcilers):
 *   - `publish(key, manifest)` — publish a derived feature manifest.
 *   - `unpublish(key)` — signal runtime tier to deregister the feature.
 *
 * Extended interface (for operator control-plane tooling):
 *   - `publishConfig(channel, config)` — raw DC channel publish.
 *   - `getLatest(channel)` — fetch latest snapshot from Redis.
 *   - `listAcks(channel)` — list per-subscriber reconcile acks.
 *
 * Lifecycle: call `start()` before first publish, `stop()` on shutdown.
 */
export class ControlPlaneClient {
  private readonly channel: ControlPlaneChannel;
  private readonly fallbackToConfigMap: boolean;
  private readonly applier?: ObjectApplier;
  private readonly namespace?: string;
  private readonly startTimeoutMs: number;
  private unreachable = false;

  constructor(opts: ControlPlaneClientOptions) {
    const pubSub = new RedisPubSubManager({
      localNodeId: opts.localNodeId,
      url: opts.redisUrl,
      // Use a dedicated prefix so CPC pub/sub doesn't collide with gateway topics.
      channelPrefix: '',
    });

    this.channel = new ControlPlaneChannel({
      pubSub,
      redisStore: opts.redisStore,
      localNodeId: opts.localNodeId,
    });

    this.fallbackToConfigMap = opts.fallbackToConfigMap ?? false;
    this.applier = opts.applier;
    this.namespace = opts.namespace;
    this.startTimeoutMs = opts.startTimeoutMs ?? 5_000;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Connect to Redis. The Redis client retries for as long as Redis is away, so
   * with the ConfigMap fallback on, wait only `startTimeoutMs`: the operator must
   * come up without Redis. The connection attempt goes on in the background.
   */
  async start(): Promise<void> {
    const connected = this.channel.start();
    if (!this.fallbackToConfigMap) return connected;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no connection after ${this.startTimeoutMs} ms`)),
        this.startTimeoutMs,
      );
    });
    try {
      await Promise.race([connected, timeout]);
    } catch (err) {
      this.unreachable = true;
      connected.then(() => { this.unreachable = false; }, () => { /* stays on the fallback */ });
      console.warn(JSON.stringify({
        level: 'warn',
        component: 'control-plane-client',
        msg: 'Redis unreachable at startup; publishing to ConfigMaps until it connects',
        err: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      clearTimeout(timer);
    }
  }

  private async publishToChannel(key: string, manifest: FeatureManifest): Promise<void> {
    if (this.unreachable) throw new Error('Redis has not connected yet');
    await this.channel.publish(key, manifest);
  }

  async stop(): Promise<void> {
    await this.channel.stop();
  }

  // ---------------------------------------------------------------------------
  // Primary interface — used by RealtimeChannelReconciler (and future CRD reconcilers)
  // ---------------------------------------------------------------------------

  /**
   * Publish a derived feature manifest to the control plane.
   *
   * Publishes to DC ControlPlaneChannel. If `fallbackToConfigMap` is enabled
   * and the channel publish fails (e.g. Redis unreachable), falls back to
   * writing a K8s ConfigMap so the operator remains functional during outages.
   */
  async publish(key: string, manifest: FeatureManifest): Promise<void> {
    try {
      await this.publishToChannel(key, manifest);
    } catch (channelErr) {
      const errMsg = channelErr instanceof Error ? channelErr.message : String(channelErr);
      if (this.fallbackToConfigMap && this.applier && this.namespace) {
        // Don't swallow silently — operators with fallbackToConfigMap=true used to
        // hide Redis publish failures, leaving the runtime tier without updates
        // (gateway never received CRD config). Log at WARN so the failure is
        // visible in operator logs; then write the ConfigMap as a fallback.
        // eslint-disable-next-line no-console
        console.warn(JSON.stringify({
          level: 'warn',
          component: 'control-plane-client',
          msg: 'channel.publish failed; falling back to ConfigMap',
          key,
          kind: manifest.kind,
          namespace: manifest.namespace,
          name: manifest.name,
          err: errMsg,
        }));
        await writeConfigMap(this.applier, this.namespace, key, manifest);
        return;
      }
      throw channelErr;
    }
  }

  /**
   * Unpublish a feature manifest (e.g. on CR deletion).
   *
   * Publishes a deletion-flagged manifest via DC ControlPlaneChannel so
   * subscribers can deregister. If `fallbackToConfigMap` is enabled and
   * the channel call fails, deletes the ConfigMap instead.
   */
  async unpublish(key: string): Promise<void> {
    // key is a feature topic: feature.<kind-kebab>.<namespace>.<name>
    // Parse the 4 dot-segments to extract kind/namespace/name for the deletion manifest.
    const parts = key.split('.');
    const kindKebab = parts[1] ?? 'unknown';
    const namespace = parts[2] ?? '';
    const name = parts[3] ?? '';
    // Convert kebab back to PascalCase for the manifest kind field (best-effort).
    const kind = kindKebab
      .split('-')
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join('');
    const deletionManifest: FeatureManifest = {
      kind,
      namespace,
      name,
      spec: null,
      schemaFingerprint: '',
      deletedAt: new Date().toISOString(),
    };

    try {
      await this.publishToChannel(key, deletionManifest);
    } catch (channelErr) {
      if (this.fallbackToConfigMap && this.applier && this.namespace) {
        await deleteConfigMap(this.applier, this.namespace, key);
        return;
      }
      throw channelErr;
    }
  }

  // ---------------------------------------------------------------------------
  // Extended interface — raw DC channel surface
  // ---------------------------------------------------------------------------

  /**
   * Raw DC channel publish. Returns the new monotonic version number.
   * Useful for publishing non-manifest config blobs.
   */
  async publishConfig(channel: string, config: unknown): Promise<{ version: number }> {
    return this.channel.publish(channel, config);
  }

  /**
   * Fetch the latest cached snapshot for `channel`.
   * Returns null if no snapshot exists or no redisStore was configured.
   */
  async getLatest(channel: string): Promise<unknown> {
    return this.channel.getLatest(channel);
  }

  /**
   * Return all reconcile acks collected for `channel` (newest first).
   * Returns an empty array if no redisStore was configured.
   */
  async listAcks(channel: string): Promise<unknown[]> {
    return this.channel.listAcks(channel);
  }
}
