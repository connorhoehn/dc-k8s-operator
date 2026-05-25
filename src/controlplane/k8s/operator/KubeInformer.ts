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
  informer.on('error', (err) => {
    console.error(JSON.stringify({ level: 'error', controller: controller.name, msg: 'informer error', err: String(err) }));
  });

  return informer;
}
