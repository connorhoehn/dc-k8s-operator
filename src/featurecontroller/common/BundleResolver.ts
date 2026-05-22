// src/featurecontroller/common/BundleResolver.ts
//
// HTTP client for the event-catalog bundle-lookup API.
// Caches responses in-process with a configurable TTL.
//
// API shape (event-catalog, to be implemented):
//   GET /api/bundles/:name/:version
//   → { fingerprint, schemaUrls[], declaredEvents[] }
//
// Returns null on 404 (bundle not found); reconciler sets phase=Failed with
// condition BundleNotFound.

export interface FeatureBundle {
  name: string;
  version: string;
  fingerprint: string;
  schemaUrls: string[];
  declaredEvents: string[];
}

export interface BundleResolverOptions {
  /** Base URL of the event-catalog service (e.g. "http://event-catalog:4000"). */
  eventCatalogBaseUrl: string;
  /** Cache TTL in milliseconds. Default: 60 000 (1 minute). */
  cacheTtlMs?: number;
  /** Injected fetch — defaults to global fetch; override in tests. */
  fetchFn?: (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
}

interface CacheEntry {
  bundle: FeatureBundle | null;
  expiresAt: number;
}

/** Parses a "name@version" bundle spec string. */
function parseBundleSpec(spec: string): { name: string; version: string } {
  const atIdx = spec.lastIndexOf('@');
  if (atIdx === -1) throw new Error(`Invalid bundle spec "${spec}" — expected "name@version"`);
  return { name: spec.slice(0, atIdx), version: spec.slice(atIdx + 1) };
}

export class BundleResolver {
  private readonly baseUrl: string;
  private readonly cacheTtlMs: number;
  private readonly fetchFn: (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: BundleResolverOptions) {
    this.baseUrl = opts.eventCatalogBaseUrl.replace(/\/$/, '');
    this.cacheTtlMs = opts.cacheTtlMs ?? 60_000;
    this.fetchFn = opts.fetchFn ?? ((url) => fetch(url) as Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>);
  }

  /**
   * Resolves a bundle spec string (e.g. "chat@1.0.0") to a FeatureBundle.
   * Returns null if the bundle is not found (404).
   * Throws on network / server errors.
   */
  async resolveBundle(spec: string): Promise<FeatureBundle | null> {
    const cached = this.cache.get(spec);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.bundle;
    }

    const { name, version } = parseBundleSpec(spec);
    const url = `${this.baseUrl}/api/bundles/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;

    const res = await this.fetchFn(url);

    if (res.status === 404) {
      this.cache.set(spec, { bundle: null, expiresAt: Date.now() + this.cacheTtlMs });
      return null;
    }

    if (!res.ok) {
      throw new Error(`BundleResolver: HTTP ${res.status} fetching ${url}`);
    }

    const data = await res.json() as FeatureBundle;
    this.cache.set(spec, { bundle: data, expiresAt: Date.now() + this.cacheTtlMs });
    return data;
  }

  /**
   * Returns the fingerprint for a bundle spec.
   * Returns null if the bundle is not found.
   */
  async getFingerprint(spec: string): Promise<string | null> {
    const bundle = await this.resolveBundle(spec);
    return bundle?.fingerprint ?? null;
  }

  /** Clear the in-process cache (useful in tests). */
  clearCache(): void {
    this.cache.clear();
  }
}
