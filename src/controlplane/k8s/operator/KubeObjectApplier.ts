import { CustomObjectsApi, KubeConfig } from '@kubernetes/client-node';
import type { K8sObject, ObjectApplier } from '../workload/types.js';

const FIELD_MANAGER = 'distributed-core-operator';

function parseApiVersion(apiVersion: string): { group: string; version: string } {
  const slash = apiVersion.indexOf('/');
  if (slash === -1) return { group: '', version: apiVersion };
  return { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1) };
}

// Derives the K8s plural resource name from a kind string.
// Handles the common English pluralization rules used by our CRDs:
//   Policy → policies (y → ies), everything else → lowercase + s.
function kindToPlural(kind: string): string {
  const lower = kind.toLowerCase();
  if (lower.endsWith('y')) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

function isNotFound(err: unknown): boolean {
  return (err as { response?: { statusCode?: number } })?.response?.statusCode === 404;
}

/**
 * Production ObjectApplier that wraps @kubernetes/client-node CustomObjectsApi.
 * Uses server-side apply (application/apply-patch+yaml) for upsert semantics;
 * falls back to create on 404 for clusters that don't support SSA on custom objects.
 */
export class KubeObjectApplier implements ObjectApplier {
  private readonly api: CustomObjectsApi;

  constructor(kc: KubeConfig) {
    this.api = kc.makeApiClient(CustomObjectsApi);
  }

  async apply(obj: K8sObject): Promise<void> {
    const { group, version } = parseApiVersion(obj.apiVersion);
    const plural = kindToPlural(obj.kind);
    const ns = obj.metadata.namespace;
    const name = obj.metadata.name;

    try {
      await this.api.patchNamespacedCustomObject(
        group, version, ns, plural, name, obj,
        undefined, FIELD_MANAGER, true,
        { headers: { 'Content-Type': 'application/apply-patch+yaml' } },
      );
    } catch (err) {
      if (!isNotFound(err)) throw err;
      // SSA returns 404 on some clusters when the object doesn't exist; fall back to create.
      await this.api.createNamespacedCustomObject(
        group, version, ns, plural, obj,
        undefined, undefined, FIELD_MANAGER,
      );
    }
  }

  /**
   * Patch the object's `/status` subresource via
   * `patchNamespacedCustomObjectStatus`. The K8s API server silently strips
   * `status` from non-status-subresource patches, so the reconciler must use
   * this method for status updates.
   *
   * Uses `application/merge-patch+json` (not SSA): the status subresource
   * historically doesn't support SSA on all cluster versions, and merge-patch
   * has cleaner semantics for partial status updates.
   */
  async applyStatus(obj: K8sObject): Promise<void> {
    const { group, version } = parseApiVersion(obj.apiVersion);
    const plural = kindToPlural(obj.kind);
    const ns = obj.metadata.namespace;
    const name = obj.metadata.name;
    const status = (obj as K8sObject & { status?: unknown }).status;

    // K8s requires a body when patching status; send `{ status }` as merge-patch.
    const body = { status };

    await this.api.patchNamespacedCustomObjectStatus(
      group, version, ns, plural, name, body,
      undefined, undefined, undefined,
      { headers: { 'Content-Type': 'application/merge-patch+json' } },
    );
  }

  async get(apiVersion: string, kind: string, namespace: string, name: string): Promise<K8sObject | null> {
    const { group, version } = parseApiVersion(apiVersion);
    const plural = kindToPlural(kind);
    try {
      const res = await this.api.getNamespacedCustomObject(group, version, namespace, plural, name);
      return res.body as K8sObject;
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async delete(apiVersion: string, kind: string, namespace: string, name: string): Promise<void> {
    const { group, version } = parseApiVersion(apiVersion);
    const plural = kindToPlural(kind);
    try {
      await this.api.deleteNamespacedCustomObject(group, version, namespace, plural, name);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }
}
