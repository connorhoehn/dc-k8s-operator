// KubeInformer — wires a k8s watch to a Controller's enqueue() method.
//
// Creates a makeInformer-backed watch for a single CRD kind in one namespace
// and calls controller.enqueue(ns, name) on every ADD/UPDATE/DELETE event.
//
// Informers are started when the Manager becomes leader (passed via start()),
// so no reconciles fire on non-leader instances.
//
// The optional `createInformer` parameter injects a fake informer in tests
// so the enqueue wiring can be verified without a live cluster.

import { makeInformer, KubeConfig, CustomObjectsApi } from '@kubernetes/client-node';
import type { Controller } from './Controller.js';

const DCORE_GROUP = 'distributed-core.dev';
const DCORE_VERSION = 'v1alpha1';

/** Parses "group/version" or "version" into { group, version }. */
function parseApiVersion(apiVersion: string): { group: string; version: string } {
  const slash = apiVersion.indexOf('/');
  if (slash === -1) return { group: DCORE_GROUP, version: apiVersion };
  return { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1) };
}

function kindToPlural(kind: string): string {
  const lower = kind.toLowerCase();
  if (lower.endsWith('y')) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

/** Minimal informer surface used by wireInformer. */
export interface InformerLike {
  on(event: 'add' | 'update' | 'delete' | 'error', handler: (obj: unknown) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Factory function injected in tests to avoid real k8s watch connections.
 * Receives the API path and list function; returns a controllable InformerLike.
 */
export type InformerCreator = (path: string, listFn: () => unknown) => InformerLike;

export interface KubeInformerHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Attach a watch for `kind` to `controller`.
 *
 * Scope semantics:
 *   - `scope: 'cluster'` (default for cluster-scoped CRDs like Application,
 *     ClusterMember, ResourceClass) — uses the cluster-scoped list URL.
 *   - `scope: 'namespaced'` with a non-empty `namespace` — watches only that
 *     namespace.
 *   - `scope: 'namespaced'` with `namespace === ''` (or `'*'`) — watches all
 *     namespaces by using the cluster-scoped list URL. The K8s API treats this
 *     as a cluster-wide watch of the namespaced resource; informer events
 *     carry `metadata.namespace` so the controller routes correctly.
 *     Requires ClusterRole RBAC for the resource.
 *
 * Pass `createInformer` in tests to inject a fake informer.
 * Pass `apiVersion` (e.g. "platform.connorhoehn.dev/v1alpha1") to watch a
 * different API group; defaults to "distributed-core.dev/v1alpha1".
 */
export function wireInformer(
  kc: KubeConfig,
  controller: Controller,
  kind: string,
  namespace: string,
  createInformer?: InformerCreator,
  scope: 'namespaced' | 'cluster' = 'namespaced',
  apiVersion?: string,
): KubeInformerHandle {
  const { group, version } = apiVersion
    ? parseApiVersion(apiVersion)
    : { group: DCORE_GROUP, version: DCORE_VERSION };

  const plural = kindToPlural(kind);
  // Cluster-wide watch of namespaced resources: empty/'*' namespace string
  // means "watch all namespaces". Use the cluster-scoped list URL so the
  // K8s API treats it as cluster-wide.
  const allNamespaces = scope === 'namespaced' && (namespace === '' || namespace === '*');
  const path = scope === 'cluster' || allNamespaces
    ? `/apis/${group}/${version}/${plural}`
    : `/apis/${group}/${version}/namespaces/${namespace}/${plural}`;

  let informer: InformerLike;
  if (createInformer) {
    informer = createInformer(path, () => undefined);
  } else {
    const api = kc.makeApiClient(CustomObjectsApi);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const listFn = (): any => (scope === 'cluster' || allNamespaces)
      ? api.listClusterCustomObject(group, version, plural)
      : api.listNamespacedCustomObject(group, version, namespace, plural);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    informer = makeInformer(kc, path, listFn) as any as InformerLike;
  }

  const enqueue = (obj: unknown): void => {
    const typed = obj as { metadata?: { namespace?: string; name?: string } };
    const ns = typed.metadata?.namespace ?? namespace;
    const name = typed.metadata?.name ?? '';
    if (name) controller.enqueue(ns, name);
  };

  informer.on('add', enqueue);
  informer.on('update', enqueue);
  informer.on('delete', enqueue);

  // Restart the watch on error with capped exponential backoff.
  //
  // makeInformer surfaces a single 'error' event and then STOPS — it does not
  // re-establish the list/watch on its own. Transient apiserver failures are
  // common at operator boot: a freshly-started kind cluster throttles the burst
  // of ~11 simultaneous informer LISTs with HTTP 429 (Retry-After), and rolling
  // restarts produce 5xx/connection-reset. Without a restart here the affected
  // informer dies permanently, so CRD events for that kind are silently never
  // delivered and nothing reconciles. Re-`start()` after a backoff so the watch
  // recovers once the apiserver settles. Backoff resets on each successful
  // (re)start; `stopped` short-circuits restarts after the handle is stopped.
  let backoffMs = 500;
  const MAX_BACKOFF_MS = 30_000;
  let stopped = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  informer.on('error', (err) => {
    console.error(JSON.stringify({
      level: 'error', controller: controller.name, msg: 'informer error; scheduling restart',
      backoffMs, err: String(err),
    }));
    if (stopped) return;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      if (stopped) return;
      Promise.resolve(informer.start())
        .then(() => { backoffMs = 500; })
        .catch((e) => {
          console.error(JSON.stringify({
            level: 'error', controller: controller.name, msg: 'informer restart failed', err: String(e),
          }));
        });
    }, backoffMs);
    if (restartTimer.unref) restartTimer.unref();
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  });

  // Wrap start() so a REJECTED initial list/watch is retried with backoff.
  //
  // makeInformer (client-node 0.21) surfaces an initial-list failure by
  // REJECTING the start() promise — NOT by emitting the 'error' event. The
  // operator fires all informers via `void Promise.all(informers.map(i =>
  // i.start()))`, which discards those rejections (they become unhandled
  // rejections) and leaves the informer with no established watch, so its CRD's
  // events are never delivered. At boot a fresh kind apiserver throttles the
  // burst of ~11 simultaneous LISTs with HTTP 429, so this hits routinely.
  // Retry start() until it resolves (or the handle is stopped) so the watch
  // comes up once the apiserver settles. The 'error' handler above covers the
  // separate case of a watch that drops AFTER a successful start.
  const startWithRetry = async (): Promise<void> => {
    let attemptBackoff = 500;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (stopped) return;
      try {
        await informer.start();
        backoffMs = 500;
        return;
      } catch (e) {
        if (stopped) return;
        console.error(JSON.stringify({
          level: 'error', controller: controller.name,
          msg: 'informer start failed; retrying', backoffMs: attemptBackoff, err: String(e),
        }));
        await new Promise((r) => setTimeout(r, attemptBackoff));
        attemptBackoff = Math.min(attemptBackoff * 2, MAX_BACKOFF_MS);
      }
    }
  };

  // Wrap the handle so stop() halts the restart loop (otherwise a pending
  // backoff timer could re-start a watch after the Manager has torn down).
  return {
    start: startWithRetry,
    stop: () => {
      stopped = true;
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      return informer.stop();
    },
  };
}
