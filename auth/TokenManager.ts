import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';

export type TokenScope = 'admin' | 'read';

/** K8s in-cluster SA token path — preferred over .dcore-token when present. */
const K8S_SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

/**
 * @deprecated Use K8s RBAC + ServiceAccount tokens (TokenReview API) instead.
 * TokenManager will be removed in the next minor release after K8s RBAC is
 * wired (hub#1666).
 */
export class TokenManager {
  private readonly secret: string;
  private readonly readOnlyTokens: Set<string>;

  constructor(secret: string, readOnlyTokens: string[] = []) {
    warnOnceDeprecated(
      'TokenManager',
      'Use K8s RBAC + ServiceAccount tokens (TokenReview API, hub#1666).',
    );
    this.secret = secret;
    this.readOnlyTokens = new Set(readOnlyTokens);
  }

  static generate(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * @deprecated `.dcore-token` file management is replaced by K8s ServiceAccount
   * tokens mounted at the in-cluster path. Migration shim: if the K8s SA token
   * path exists at runtime, it takes precedence and `.dcore-token` is ignored.
   * Will be removed with TokenManager (hub#1666).
   */
  static loadOrCreate(tokenFile: string): string {
    // Migration shim: prefer K8s ServiceAccount token when running in-cluster.
    try {
      const saToken = fs.readFileSync(K8S_SA_TOKEN_PATH, 'utf8').trim();
      if (saToken.length >= 32) return saToken;
    } catch {
      // Not running in K8s — fall through to file-based token.
    }

    const resolved = path.resolve(tokenFile);
    try {
      const existing = fs.readFileSync(resolved, 'utf8').trim();
      if (existing.length >= 32) return existing;
    } catch {
      // File doesn't exist — generate new token
    }
    const token = TokenManager.generate();
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, token + '\n', { mode: 0o600 });
    return token;
  }

  validate(token: string): boolean {
    if (!this.secret || !token) return false;
    if (this.readOnlyTokens.has(token)) return true;
    const expected = Buffer.from(this.secret);
    const actual = Buffer.from(token);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  getScope(token: string): TokenScope | null {
    if (!this.validate(token)) return null;
    if (this.readOnlyTokens.has(token)) return 'read';
    return 'admin';
  }

  extractFromHeader(authHeader: string | undefined): string | null {
    if (!authHeader) return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1] : null;
  }
}
