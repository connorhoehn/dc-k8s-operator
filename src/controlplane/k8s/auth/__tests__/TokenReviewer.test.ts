import { describe, test, expect } from '@jest/globals';
import { TokenReviewer, TokenReviewError, type TokenReviewHttpClient } from '../TokenReviewer';

function makeHttpClient(overrides: Partial<{
  status: number;
  authenticated: boolean;
  username: string;
  uid: string;
  groups: string[];
  error?: string;
}>): TokenReviewHttpClient {
  return {
    post: async (_url, _body, _headers) => ({
      status: overrides.status ?? 201,
      body: {
        status: {
          authenticated: overrides.authenticated ?? true,
          user: {
            username: overrides.username ?? 'alice',
            uid: overrides.uid ?? 'uid-1',
            groups: overrides.groups ?? ['system:authenticated'],
          },
          error: overrides.error,
        },
      },
    }),
  };
}

describe('TokenReviewer', () => {
  test('returns unauthenticated immediately when token is empty string', async () => {
    const httpClient: TokenReviewHttpClient = {
      post: async () => { throw new Error('should not be called'); },
    };
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok' });

    const result = await reviewer.review('');

    expect(result.authenticated).toBe(false);
    expect(result.reason).toMatch(/no token/i);
  });

  test('returns authenticated=true with username and groups on valid token', async () => {
    const httpClient = makeHttpClient({ username: 'bob', groups: ['devs', 'system:authenticated'] });
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok' });

    const result = await reviewer.review('valid-bearer');

    expect(result.authenticated).toBe(true);
    expect(result.username).toBe('bob');
    expect(result.groups).toContain('devs');
  });

  test('returns authenticated=false with reason when token is invalid', async () => {
    const httpClient = makeHttpClient({ authenticated: false, error: 'token has expired' });
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok' });

    const result = await reviewer.review('expired-token');

    expect(result.authenticated).toBe(false);
    expect(result.reason).toBe('token has expired');
  });

  test('throws TokenReviewError when API server returns non-201 status', async () => {
    const httpClient = makeHttpClient({ status: 500 });
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok' });

    await expect(reviewer.review('any-token')).rejects.toThrow(TokenReviewError);
    await expect(reviewer.review('any-token')).rejects.toThrow('500');
  });

  test('throws TokenReviewError when HTTP transport fails', async () => {
    const httpClient: TokenReviewHttpClient = {
      post: async () => { throw new Error('connection refused'); },
    };
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok' });

    await expect(reviewer.review('tok')).rejects.toThrow(TokenReviewError);
    await expect(reviewer.review('tok')).rejects.toThrow('connection refused');
  });

  test('authenticated=false with no error field falls back to "authentication failed" reason', async () => {
    const httpClient = makeHttpClient({ authenticated: false }); // error field not set
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok' });

    const result = await reviewer.review('stale-token');

    expect(result.authenticated).toBe(false);
    expect(result.reason).toBe('authentication failed');
  });

  test('empty audiences array is treated as no audiences — spec.audiences not sent', async () => {
    let capturedBody: unknown;
    const httpClient: TokenReviewHttpClient = {
      post: async (_url, body) => {
        capturedBody = body;
        return { status: 201, body: { status: { authenticated: true, user: { username: 'svc' } } } };
      },
    };
    const reviewer = new TokenReviewer({ httpClient, saToken: 'sa-tok', audiences: [] });

    await reviewer.review('some-token');

    // Empty audiences → the `if (this.audiences?.length)` guard is falsy — no override.
    expect((capturedBody as { spec: { audiences?: string[] } }).spec.audiences).toBeUndefined();
  });

  test('includes audiences in the request spec when configured', async () => {
    let capturedBody: unknown;
    const httpClient: TokenReviewHttpClient = {
      post: async (_url, body) => {
        capturedBody = body;
        return { status: 201, body: { status: { authenticated: true, user: { username: 'svc' } } } };
      },
    };
    const reviewer = new TokenReviewer({
      httpClient,
      saToken: 'sa-tok',
      audiences: ['api.example.com'],
    });

    await reviewer.review('some-token');

    expect((capturedBody as { spec: { audiences?: string[] } }).spec.audiences).toEqual(['api.example.com']);
  });

  test('saToken defaults to readMountedToken() when opts.saToken is absent (?? readMountedToken() branch)', () => {
    // No saToken in opts — exercises the ?? TokenReviewer.readMountedToken() fallback.
    // readMountedToken() catches the missing-file error and returns ''.
    const reviewer = new TokenReviewer({ httpClient: makeHttpClient({}) });
    expect(reviewer).toBeInstanceOf(TokenReviewer);
  });
});
