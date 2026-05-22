// src/featurecontroller/webhook/__tests__/validating-admission.test.ts

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import {
  runValidations,
  createValidatingAdmissionHandler,
  type AdmissionRequest,
  type AdmissionReview,
  type AdmissionResponse,
} from '../validating-admission';
import type { BundleResolver, FeatureBundle } from '../../common/BundleResolver';
import type * as http from 'node:http';
import { EventEmitter } from 'node:events';

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeBundle(overrides: Partial<FeatureBundle> = {}): FeatureBundle {
  return {
    name: 'chat',
    version: '1.0.0',
    fingerprint: 'fp-abc123',
    schemaUrls: [],
    declaredEvents: [],
    ...overrides,
  };
}

function makeRequest(overrides: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return {
    uid: 'uid-1234',
    kind: { group: 'platform.connorhoehn.dev', version: 'v1alpha1', kind: 'RealtimeChannel' },
    object: {
      kind: 'RealtimeChannel',
      spec: {
        eventBundle: 'chat@1.0.0',
        channelName: 'chat:general',
      },
    },
    ...overrides,
  };
}

function makeResolver(overrides: Partial<BundleResolver> = {}): BundleResolver {
  return {
    resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(makeBundle()),
    getFingerprint: jest.fn<BundleResolver['getFingerprint']>().mockResolvedValue('fp-abc123'),
    clearCache: jest.fn<BundleResolver['clearCache']>(),
    ...overrides,
  } as unknown as BundleResolver;
}

const noopLogger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
};

// ── runValidations unit tests ──────────────────────────────────────────────────

describe('runValidations', () => {
  beforeEach(() => {
    noopLogger.warn.mockClear();
    noopLogger.error.mockClear();
  });

  test('valid CR with existing bundle → allowed, no errors', async () => {
    const resolver = makeResolver();
    const result = await runValidations(makeRequest(), resolver, noopLogger);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(resolver.resolveBundle).toHaveBeenCalledWith('chat@1.0.0');
  });

  test('CR with non-existent bundle → rejected with helpful message', async () => {
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(null),
    });
    const result = await runValidations(makeRequest(), resolver, noopLogger);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/spec\.eventBundle "chat@1\.0\.0" not found in event-catalog/);
  });

  test('CR with deprecated bundle → allowed but warning emitted', async () => {
    const deprecatedBundle = {
      ...makeBundle(),
      deprecated: { replacement: 'chat-v2@2.0.0' },
    };
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(
        deprecatedBundle as unknown as FeatureBundle,
      ),
    });
    const result = await runValidations(makeRequest(), resolver, noopLogger);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/deprecated/);
    expect(result.warnings[0]).toMatch(/chat-v2@2\.0\.0/);
    expect(noopLogger.warn).toHaveBeenCalled();
  });

  test('bundleResolver throws → rejected with error message', async () => {
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockRejectedValue(
        new Error('HTTP 503 fetching catalog'),
      ),
    });
    const result = await runValidations(makeRequest(), resolver, noopLogger);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/Failed to resolve spec\.eventBundle/);
    expect(result.errors[0]).toMatch(/HTTP 503/);
  });

  test('CR with bad channelName format → rejected', async () => {
    const resolver = makeResolver();
    const req = makeRequest({
      object: {
        kind: 'RealtimeChannel',
        spec: { eventBundle: 'chat@1.0.0', channelName: 'UPPER_CASE' },
      },
    });
    const result = await runValidations(req, resolver, noopLogger);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/spec\.channelName "UPPER_CASE" is invalid/);
  });

  test('CR with bad channel format → rejected', async () => {
    const resolver = makeResolver();
    const req = makeRequest({
      object: {
        kind: 'RealtimeChannel',
        spec: { channel: '123-starts-with-digit' },
      },
    });
    const result = await runValidations(req, resolver, noopLogger);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/spec\.channel "123-starts-with-digit" is invalid/);
  });

  test('valid channel formats are accepted', async () => {
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(null),
    });
    const validNames = ['chat:general', 'presence-group', 'channel_01', 'ab'];
    for (const name of validNames) {
      const req = makeRequest({
        object: { kind: 'RealtimeChannel', spec: { channelName: name } },
      });
      const result = await runValidations(req, resolver, noopLogger);
      // Only bundle errors (null), not channel format errors.
      const channelErrors = result.errors.filter((e) => e.includes('channelName'));
      expect(channelErrors).toHaveLength(0);
    }
  });

  test('AgenticPipeline with duplicate step IDs → rejected', async () => {
    const resolver = makeResolver();
    const req = makeRequest({
      kind: { group: 'platform.connorhoehn.dev', version: 'v1alpha1', kind: 'AgenticPipeline' },
      object: {
        kind: 'AgenticPipeline',
        spec: {
          eventBundle: 'chat@1.0.0',
          definition: {
            steps: [
              { id: 'step-1', type: 'llm', config: {} },
              { id: 'step-2', type: 'tool-call', config: {} },
              { id: 'step-1', type: 'approval', config: {} },  // duplicate
            ],
          },
        },
      },
    });
    const result = await runValidations(req, resolver, noopLogger);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/duplicate step IDs/i);
    expect(result.errors[0]).toMatch(/step-1/);
  });

  test('AgenticPipeline with unique step IDs → allowed', async () => {
    const resolver = makeResolver();
    const req = makeRequest({
      kind: { group: 'platform.connorhoehn.dev', version: 'v1alpha1', kind: 'AgenticPipeline' },
      object: {
        kind: 'AgenticPipeline',
        spec: {
          eventBundle: 'chat@1.0.0',
          definition: {
            steps: [
              { id: 'step-1', type: 'llm', config: {} },
              { id: 'step-2', type: 'tool-call', config: {} },
            ],
          },
        },
      },
    });
    const result = await runValidations(req, resolver, noopLogger);
    expect(result.errors).toHaveLength(0);
  });

  test('multiple errors are all returned in a single result', async () => {
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(null),
    });
    const req = makeRequest({
      kind: { group: 'platform.connorhoehn.dev', version: 'v1alpha1', kind: 'AgenticPipeline' },
      object: {
        kind: 'AgenticPipeline',
        spec: {
          eventBundle: 'missing@1.0.0',
          channelName: 'BAD_NAME',
          definition: {
            steps: [
              { id: 'x', type: 'llm', config: {} },
              { id: 'x', type: 'approval', config: {} },
            ],
          },
        },
      },
    });
    const result = await runValidations(req, resolver, noopLogger);
    // bundle missing + bad channelName + duplicate step IDs = 3 errors
    expect(result.errors).toHaveLength(3);
  });

  test('CR with no eventBundle field → no bundle error', async () => {
    const resolver = makeResolver();
    const req = makeRequest({
      object: { kind: 'RealtimeChannel', spec: { channelName: 'chat:general' } },
    });
    const result = await runValidations(req, resolver, noopLogger);
    expect(resolver.resolveBundle).not.toHaveBeenCalled();
    expect(result.errors).toHaveLength(0);
  });
});

// ── HTTP handler integration tests ─────────────────────────────────────────────

/**
 * Minimal fake IncomingMessage that emits data + end events synchronously.
 */
function fakeReq(body: unknown): http.IncomingMessage {
  const em = new EventEmitter() as http.IncomingMessage;
  em.method = 'POST';
  em.url = '/validate-feature-crd';
  // Schedule emission after caller sets up listeners
  setImmediate(() => {
    em.emit('data', Buffer.from(JSON.stringify(body)));
    em.emit('end');
  });
  return em;
}

/** Fake ServerResponse that captures writeHead + end. */
function fakeRes(): http.ServerResponse & { statusCode: number; body: string } {
  const em = new EventEmitter() as http.ServerResponse & { statusCode: number; body: string };
  em.statusCode = 200;
  em.body = '';
  em.writeHead = ((code: number) => { em.statusCode = code; }) as typeof em.writeHead;
  em.end = ((data?: unknown) => {
    if (typeof data === 'string') em.body = data;
    else if (Buffer.isBuffer(data)) em.body = data.toString();
    em.emit('finish');
    return em;
  }) as typeof em.end;
  return em;
}

function waitForFinish(res: http.ServerResponse): Promise<void> {
  return new Promise((resolve) => res.once('finish', resolve));
}

describe('createValidatingAdmissionHandler HTTP', () => {
  function makeReview(request: Partial<AdmissionRequest>): AdmissionReview {
    return {
      apiVersion: 'admission.k8s.io/v1',
      kind: 'AdmissionReview',
      request: makeRequest(request),
    };
  }

  test('allowed → response.allowed=true with 200', async () => {
    const resolver = makeResolver();
    const handler = createValidatingAdmissionHandler({ bundleResolver: resolver, logger: noopLogger });
    const req = fakeReq(makeReview({}));
    const res = fakeRes();
    handler(req, res);
    await waitForFinish(res);
    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(res.body) as AdmissionResponse;
    expect(parsed.response.allowed).toBe(true);
    expect(parsed.response.uid).toBe('uid-1234');
  });

  test('rejected → response.allowed=false with status.code=400', async () => {
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(null),
    });
    const handler = createValidatingAdmissionHandler({ bundleResolver: resolver, logger: noopLogger });
    const req = fakeReq(makeReview({}));
    const res = fakeRes();
    handler(req, res);
    await waitForFinish(res);
    const parsed = JSON.parse(res.body) as AdmissionResponse;
    expect(parsed.response.allowed).toBe(false);
    expect(parsed.response.status?.code).toBe(400);
    expect(parsed.response.status?.message).toMatch(/not found in event-catalog/);
  });

  test('invalid JSON body → 400 error response', async () => {
    const resolver = makeResolver();
    const handler = createValidatingAdmissionHandler({ bundleResolver: resolver, logger: noopLogger });

    const em = new EventEmitter() as http.IncomingMessage;
    em.method = 'POST';
    setImmediate(() => {
      em.emit('data', Buffer.from('not-json{'));
      em.emit('end');
    });
    const res = fakeRes();
    handler(em, res);
    await waitForFinish(res);
    expect(res.statusCode).toBe(400);
  });

  test('missing request field → 400 error response', async () => {
    const resolver = makeResolver();
    const handler = createValidatingAdmissionHandler({ bundleResolver: resolver, logger: noopLogger });
    const req = fakeReq({ apiVersion: 'admission.k8s.io/v1', kind: 'AdmissionReview' });
    const res = fakeRes();
    handler(req, res);
    await waitForFinish(res);
    expect(res.statusCode).toBe(400);
  });

  test('uid is preserved from request in response', async () => {
    const resolver = makeResolver();
    const handler = createValidatingAdmissionHandler({ bundleResolver: resolver, logger: noopLogger });
    const review = makeReview({ uid: 'special-uid-xyz' });
    const req = fakeReq(review);
    const res = fakeRes();
    handler(req, res);
    await waitForFinish(res);
    const parsed = JSON.parse(res.body) as AdmissionResponse;
    expect(parsed.response.uid).toBe('special-uid-xyz');
  });

  test('warnings are surfaced in response when bundle is deprecated', async () => {
    const deprecatedBundle = { ...makeBundle(), deprecated: { replacement: 'chat-v2@2.0.0' } };
    const resolver = makeResolver({
      resolveBundle: jest.fn<BundleResolver['resolveBundle']>().mockResolvedValue(
        deprecatedBundle as unknown as FeatureBundle,
      ),
    });
    const handler = createValidatingAdmissionHandler({ bundleResolver: resolver, logger: noopLogger });
    const req = fakeReq(makeReview({}));
    const res = fakeRes();
    handler(req, res);
    await waitForFinish(res);
    const parsed = JSON.parse(res.body) as AdmissionResponse;
    expect(parsed.response.allowed).toBe(true);
    expect(parsed.response.warnings).toBeDefined();
    expect(parsed.response.warnings![0]).toMatch(/deprecated/);
  });
});
