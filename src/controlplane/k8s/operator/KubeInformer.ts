// KubeInformer — wires a k8s watch to a Controller's enqueue() method.
//
// Creates a makeInformer-backed watch for a single CRD kind in one namespace
// and calls controller.enqueue(ns, name) on every ADD/UPDATE/DELETE event.
//
// Informers are started when the Manager becomes leader (passed via start()),
// so no reconciles fire on non-leader instances.

import { makeInformer, KubeConfig, CustomObjectsApi } from '@kubernetes/client-node';
import type { Controller } from './Controller.js';

const DCORE_GROUP = 'distributed-core.dev';
const DCORE_VERSION = 'v1alpha1';

function kindToPlural(kind: string): string {
  const lower = kind.toLowerCase();
  if (lower.endsWith('y')) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

export interface KubeInformerHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Attach a namespaced watch for `kind` to `controller`.
 * The returned handle must be start()ed after the leader election succeeds.
 */
export function wireInformer(
  kc: KubeConfig,
  controller: Controller,
  kind: string,
  namespace: string,
): KubeInformerHandle {
  const api = kc.makeApiClient(CustomObjectsApi);
  const plural = kindToPlural(kind);
  const path = `/apis/${DCORE_GROUP}/${DCORE_VERSION}/namespaces/${namespace}/${plural}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const listFn = (): any => api.listNamespacedCustomObject(DCORE_GROUP, DCORE_VERSION, namespace, plural);
  const informer = makeInformer(kc, path, listFn);

  const enqueue = (obj: { metadata?: { namespace?: string; name?: string } }): void => {
    const ns = obj.metadata?.namespace ?? namespace;
    const name = obj.metadata?.name ?? '';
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
