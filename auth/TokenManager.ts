import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';

export type TokenScope = 'admin' | 'read';

/**
 * @deprecated Use Kubernetes ServiceAccount token projection or OIDC instead.
 * TokenManager will be removed in a future release (k8s-cleanup R5).
 */
export class TokenManager {
  private readonly secret: string;
  private readonly readOnlyTokens: Set<string>;

  constructor(secret: string, readOnlyTokens: string[] = []) {
    warnOnceDeprecated(
      'TokenManager',
      'Use Kubernetes ServiceAccount token projection or OIDC — see docs/dashboard/architecture.md.',
    );
    this.secret = secret;
    this.readOnlyTokens = new Set(readOnlyTokens);
  }

  static generate(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  static loadOrCreate(tokenFile: string): string {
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
