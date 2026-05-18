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
 * Attach a watch for `kind` to `controller`. Pass `scope: 'cluster'` for
 * cluster-scoped CRDs (Application, ClusterMember, ResourceClass) — passing
 * a namespace for a cluster-scoped resource yields a 404 from the API.
 * Pass `createInformer` in tests to inject a fake informer.
 */
export function wireInformer(
  kc: KubeConfig,
  controller: Controller,
  kind: string,
  namespace: string,
  createInformer?: InformerCreator,
  scope: 'namespaced' | 'cluster' = 'namespaced',
): KubeInformerHandle {
  const plural = kindToPlural(kind);
  const path = scope === 'cluster'
    ? `/apis/${DCORE_GROUP}/${DCORE_VERSION}/${plural}`
    : `/apis/${DCORE_GROUP}/${DCORE_VERSION}/namespaces/${namespace}/${plural}`;

  let informer: InformerLike;
  if (createInformer) {
    informer = createInformer(path, () => undefined);
  } else {
    const api = kc.makeApiClient(CustomObjectsApi);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const listFn = (): any => scope === 'cluster'
      ? api.listClusterCustomObject(DCORE_GROUP, DCORE_VERSION, plural)
      : api.listNamespacedCustomObject(DCORE_GROUP, DCORE_VERSION, namespace, plural);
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
