// src/featurecontroller/webhook/validating-admission.ts
//
// Validating admission webhook for feature CRDs.
//
// Catches authoring errors at `kubectl apply` time instead of waiting for
// the reconciler to surface them via status.phase=Failed.
//
// Validates:
//   1. spec.eventBundle  — resolves against the event-catalog; rejects on 404
//                          and warns (but allows) on deprecated bundles.
//   2. spec.channel      — must match /^[a-z][a-z0-9_:-]+$/ where present.
//   3. AgenticPipeline   — step IDs must be unique within spec.definition.steps.
//
// Mount into any http.Server:
//
//   const handler = createValidatingAdmissionHandler({ bundleResolver, logger });
//   server.on('request', (req, res) => {
//     if (req.method === 'POST' && req.url === '/validate-feature-crd') {
//       handler(req, res);
//       return;
//     }
//     ...
//   });

import type * as http from 'node:http';
import type { BundleResolver } from '../common/BundleResolver';

// ── Wire types ─────────────────────────────────────────────────────────────────

/** Minimal K8s AdmissionReview request envelope. */
export interface AdmissionRequest {
  uid: string;
  kind: { group: string; version: string; kind: string };
  /** The incoming resource object (CREATE) or new object (UPDATE). */
  object: {
    kind?: string;
    spec?: {
      eventBundle?: string;
      /** RealtimeChannel uses channelName; other CRDs may use channel. */
      channel?: string;
      channelName?: string;
      definition?: {
        steps?: Array<{ id: string; [k: string]: unknown }>;
      };
    };
  };
}

export interface AdmissionReview {
  apiVersion: string;
  kind: 'AdmissionReview';
  request?: AdmissionRequest;
}

export interface AdmissionResponse {
  apiVersion: 'admission.k8s.io/v1';
  kind: 'AdmissionReview';
  response: {
    uid: string;
    allowed: boolean;
    status?: { message: string; code: number };
    warnings?: string[];
  };
}

// ── Logger interface (matches pino subset used across this repo) ───────────────

interface Logger {
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
}

// ── Channel format regex ───────────────────────────────────────────────────────

const CHANNEL_RE = /^[a-z][a-z0-9_:-]+$/;

// ── Handler factory ────────────────────────────────────────────────────────────

export interface ValidatingAdmissionDeps {
  bundleResolver: BundleResolver;
  logger: Logger;
}

/**
 * Returns a raw-http request handler for POST /validate-feature-crd.
 *
 * The handler reads the AdmissionReview body, runs all validations, and writes
 * an AdmissionReview response. Validation rules:
 *
 *   - spec.eventBundle: must resolve in event-catalog (or be absent).
 *   - spec.channel / spec.channelName: must match CHANNEL_RE if present.
 *   - AgenticPipeline: step IDs must be unique.
 */
export function createValidatingAdmissionHandler(deps: ValidatingAdmissionDeps) {
  const { bundleResolver, logger } = deps;

  return function handleValidate(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];

    req.on('data', (chunk: Buffer) => chunks.push(chunk));

    req.on('end', () => {
      // ── Parse body ──────────────────────────────────────────────────────────
      let review: AdmissionReview;
      try {
        review = JSON.parse(Buffer.concat(chunks).toString('utf8')) as AdmissionReview;
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `invalid JSON: ${String(err)}` }));
        return;
      }

      const request = review.request;
      if (!request) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'AdmissionReview.request is missing' }));
        return;
      }

      // ── Run async validations ────────────────────────────────────────────────
      runValidations(request, bundleResolver, logger)
        .then(({ errors, warnings }) => {
          const allowed = errors.length === 0;
          const response: AdmissionResponse = {
            apiVersion: 'admission.k8s.io/v1',
            kind: 'AdmissionReview',
            response: {
              uid: request.uid,
              allowed,
              ...(errors.length > 0 && {
                status: { message: errors.join('; '), code: 400 },
              }),
              ...(warnings.length > 0 && { warnings }),
            },
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(response));
        })
        .catch((err: unknown) => {
          logger.error({ err }, 'validating-admission: unexpected error');
          // On unexpected error: allow (fail-open) to avoid blocking all applies.
          const response: AdmissionResponse = {
            apiVersion: 'admission.k8s.io/v1',
            kind: 'AdmissionReview',
            response: {
              uid: request.uid,
              allowed: true,
              warnings: [`admission webhook internal error: ${String(err)}`],
            },
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(response));
        });
    });

    req.on('error', () => {
      res.writeHead(500);
      res.end();
    });
  };
}

// ── Core validation logic (exported for unit tests) ───────────────────────────

export interface ValidationResult {
  errors: string[];
  warnings: string[];
}

export async function runValidations(
  request: AdmissionRequest,
  bundleResolver: BundleResolver,
  logger: Logger,
): Promise<ValidationResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const spec = request.object?.spec;
  const kind = request.object?.kind ?? request.kind?.kind;

  // ── Rule 1: spec.eventBundle resolution ─────────────────────────────────────
  if (spec?.eventBundle) {
    try {
      const bundle = await bundleResolver.resolveBundle(spec.eventBundle);
      if (bundle === null) {
        errors.push(
          `spec.eventBundle "${spec.eventBundle}" not found in event-catalog; ` +
          `check the bundle name and version`,
        );
      } else if ((bundle as unknown as { deprecated?: { replacement?: string } }).deprecated) {
        const replacement = (bundle as unknown as { deprecated: { replacement?: string } }).deprecated.replacement;
        const msg = replacement
          ? `spec.eventBundle "${spec.eventBundle}" is deprecated; use "${replacement}" instead`
          : `spec.eventBundle "${spec.eventBundle}" is deprecated`;
        logger.warn({ bundle: spec.eventBundle, replacement }, msg);
        warnings.push(msg);
      }
    } catch (err) {
      errors.push(
        `Failed to resolve spec.eventBundle "${spec.eventBundle}": ` +
        `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── Rule 2: channel format ───────────────────────────────────────────────────
  // RealtimeChannel uses channelName; other CRDs may expose a channel field.
  for (const field of ['channel', 'channelName'] as const) {
    const value = spec?.[field];
    if (value !== undefined && !CHANNEL_RE.test(value)) {
      errors.push(
        `spec.${field} "${value}" is invalid; ` +
        `must match /^[a-z][a-z0-9_:-]+$/ (lowercase letter start, then letters/digits/underscore/colon/hyphen)`,
      );
    }
  }

  // ── Rule 3: AgenticPipeline duplicate step IDs ───────────────────────────────
  if (kind === 'AgenticPipeline') {
    const steps = spec?.definition?.steps ?? [];
    const stepIds = steps.map((s) => s.id);
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const id of stepIds) {
      if (seen.has(id)) dupes.add(id);
      seen.add(id);
    }
    if (dupes.size > 0) {
      errors.push(
        `AgenticPipeline has duplicate step IDs: ${[...dupes].join(', ')}; ` +
        `each step.id must be unique within spec.definition.steps`,
      );
    }
  }

  return { errors, warnings };
}
