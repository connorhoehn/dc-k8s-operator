import { describe, test, expect } from '@jest/globals';
import {
  SubjectAccessReviewer,
  SubjectAccessReviewError,
  type SarHttpClient,
  type SubjectAccessRequest,
} from '../SubjectAccessReviewer';

function makeClient(overrides: {
  status?: number;
  allowed?: boolean;
  denied?: boolean;
  throws?: Error;
}): SarHttpClient {
  return {
    post: async () => {
      if (overrides.throws) throw overrides.throws;
      return {
        status: overrides.status ?? 201,
        body: { status: { allowed: overrides.allowed, denied: overrides.denied } },
      };
    },
  };
}

const baseReq: SubjectAccessRequest = {
  username: 'alice',
  groups: ['devs'],
  verb: 'get',
  resource: 'workloads',
  group: 'distributed-core.dev',
};

describe('SubjectAccessReviewer', () => {
  test('returns true when API grants access', async () => {
    const sar = new SubjectAccessReviewer({ httpClient: makeClient({ allowed: true }), saToken: 'tok' });
    expect(await sar.check(baseReq)).toBe(true);
  });

  test('returns false when API explicitly denies (denied=true)', async () => {
    const sar = new SubjectAccessReviewer({ httpClient: makeClient({ denied: true }), saToken: 'tok' });
    expect(await sar.check(baseReq)).toBe(false);
  });

  test('returns false when allowed=false and denied not set', async () => {
    const sar = new SubjectAccessReviewer({ httpClient: makeClient({ allowed: false }), saToken: 'tok' });
    expect(await sar.check(baseReq)).toBe(false);
  });

  test('denied takes precedence over allowed when both are true', async () => {
    // Should not happen in practice but code checks denied first.
    const sar = new SubjectAccessReviewer({
      httpClient: makeClient({ allowed: true, denied: true }),
      saToken: 'tok',
    });
    expect(await sar.check(baseReq)).toBe(false);
  });

  test('throws SubjectAccessReviewError on non-201 status', async () => {
    const sar = new SubjectAccessReviewer({ httpClient: makeClient({ status: 403 }), saToken: 'tok' });
    await expect(sar.check(baseReq)).rejects.toThrow(SubjectAccessReviewError);
    await expect(sar.check(baseReq)).rejects.toThrow('403');
  });

  test('throws SubjectAccessReviewError when HTTP transport fails', async () => {
    const sar = new SubjectAccessReviewer({
      httpClient: makeClient({ throws: new Error('connection reset') }),
      saToken: 'tok',
    });
    await expect(sar.check(baseReq)).rejects.toThrow(SubjectAccessReviewError);
    await expect(sar.check(baseReq)).rejects.toThrow('connection reset');
  });

  test('includes namespace/name/subresource in request only when provided', async () => {
    let capturedBody: unknown;
    const client: SarHttpClient = {
      post: async (_url, body) => { capturedBody = body; return { status: 201, body: { status: { allowed: true } } }; },
    };
    const sar = new SubjectAccessReviewer({ httpClient: client, saToken: 'tok' });

    // Without optional fields
    await sar.check({ ...baseReq });
    const attrs1 = (capturedBody as { spec: { resourceAttributes: Record<string, unknown> } }).spec.resourceAttributes;
    expect(attrs1['namespace']).toBeUndefined();
    expect(attrs1['name']).toBeUndefined();

    // With optional fields
    await sar.check({ ...baseReq, namespace: 'default', name: 'my-workload', subresource: 'status' });
    const attrs2 = (capturedBody as { spec: { resourceAttributes: Record<string, unknown> } }).spec.resourceAttributes;
    expect(attrs2['namespace']).toBe('default');
    expect(attrs2['name']).toBe('my-workload');
    expect(attrs2['subresource']).toBe('status');
  });
});
