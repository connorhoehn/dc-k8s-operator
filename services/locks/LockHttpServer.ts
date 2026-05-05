import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'events';
import { LifecycleAware } from '../../../common/LifecycleAware';

export interface LockServerConfig {
  port?: number;
  host?: string;
  defaultTtlMs?: number;
  maxLocks?: number;
}

interface LockEntry {
  lockId: string;
  owner: string;
  fencingToken: number;
  acquiredAt: number;
  expiresAt: number;
  metadata?: Record<string, unknown>;
}

export class LockHttpServer extends EventEmitter implements LifecycleAware {
  private readonly config: Required<LockServerConfig>;
  private readonly locks = new Map<string, LockEntry>();
  private server: http.Server | null = null;
  private _started = false;
  private _port = 0;
  private nextToken = 1;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config?: LockServerConfig) {
    super();
    this.config = {
      port: config?.port ?? 9400,
      host: config?.host ?? '127.0.0.1',
      defaultTtlMs: config?.defaultTtlMs ?? 30_000,
      maxLocks: config?.maxLocks ?? 10_000,
    };
  }

  get port(): number {
    return this._port;
  }

  isStarted(): boolean {
    return this._started;
  }

  async start(): Promise<void> {
    if (this._started) return;

    const server = http.createServer((req, res) => this.handleRequest(req, res));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, this.config.host, () => {
        server.off('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this._port = addr.port;
        }
        resolve();
      });
    });

    this.sweepTimer = setInterval(() => this.sweepExpired(), 5000);
    this._started = true;
    this.emit('started', { port: this._port });
  }

  async stop(): Promise<void> {
    if (!this._started) return;

    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    if (this.server) {
      const srv = this.server;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
      });
      this.server = null;
    }

    this._started = false;
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      this.dispatch(req, res, body);
    });
  }

  private dispatch(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts[0] !== 'locks') {
      this.sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method === 'GET' && parts.length === 1) {
      this.listLocks(res);
      return;
    }

    if (method === 'POST' && parts.length === 1) {
      this.acquireLock(res, body);
      return;
    }

    if (parts.length === 2) {
      const lockId = decodeURIComponent(parts[1]);
      if (method === 'GET') {
        this.getLock(res, lockId);
        return;
      }
      if (method === 'PUT') {
        this.renewLock(res, lockId, body);
        return;
      }
      if (method === 'DELETE') {
        this.releaseLock(res, lockId, body);
        return;
      }
    }

    this.sendJson(res, 404, { error: 'Not found' });
  }

  private listLocks(res: http.ServerResponse): void {
    const now = Date.now();
    const locks: Array<{ lockId: string; owner: string; fencingToken: number; expiresIn: number }> = [];

    this.locks.forEach((entry) => {
      if (entry.expiresAt > now) {
        locks.push({
          lockId: entry.lockId,
          owner: entry.owner,
          fencingToken: entry.fencingToken,
          expiresIn: entry.expiresAt - now,
        });
      }
    });

    this.sendJson(res, 200, { locks, total: locks.length });
  }

  private acquireLock(res: http.ServerResponse, body: string): void {
    let params: Record<string, unknown>;
    try {
      params = JSON.parse(body);
    } catch {
      this.sendJson(res, 400, { error: 'Invalid JSON' });
      return;
    }

    const lockId = (params.lockId as string) || randomUUID();
    const owner = params.owner as string;
    const ttlMs = (params.ttlMs as number) || this.config.defaultTtlMs;

    if (!owner) {
      this.sendJson(res, 400, { error: 'owner is required' });
      return;
    }

    const existing = this.locks.get(lockId);
    const now = Date.now();

    if (existing && existing.expiresAt > now && existing.owner !== owner) {
      this.sendJson(res, 409, {
        error: 'Lock held by another owner',
        currentOwner: existing.owner,
        expiresIn: existing.expiresAt - now,
      });
      return;
    }

    if (this.locks.size >= this.config.maxLocks && !existing) {
      this.sendJson(res, 503, { error: 'Maximum lock capacity reached' });
      return;
    }

    const fencingToken = this.nextToken++;
    const entry: LockEntry = {
      lockId,
      owner,
      fencingToken,
      acquiredAt: now,
      expiresAt: now + ttlMs,
      metadata: params.metadata as Record<string, unknown> | undefined,
    };

    this.locks.set(lockId, entry);
    this.emit('acquired', entry);

    this.sendJson(res, 200, {
      acquired: true,
      lockId,
      fencingToken,
      expiresAt: entry.expiresAt,
    });
  }

  private getLock(res: http.ServerResponse, lockId: string): void {
    const entry = this.locks.get(lockId);
    const now = Date.now();

    if (!entry || entry.expiresAt <= now) {
      this.sendJson(res, 404, { error: 'Lock not found or expired' });
      return;
    }

    this.sendJson(res, 200, {
      lockId: entry.lockId,
      owner: entry.owner,
      fencingToken: entry.fencingToken,
      acquiredAt: entry.acquiredAt,
      expiresIn: entry.expiresAt - now,
    });
  }

  private renewLock(res: http.ServerResponse, lockId: string, body: string): void {
    let params: Record<string, unknown>;
    try {
      params = JSON.parse(body);
    } catch {
      this.sendJson(res, 400, { error: 'Invalid JSON' });
      return;
    }

    const entry = this.locks.get(lockId);
    const now = Date.now();

    if (!entry || entry.expiresAt <= now) {
      this.sendJson(res, 404, { error: 'Lock not found or expired' });
      return;
    }

    const owner = params.owner as string;
    if (entry.owner !== owner) {
      this.sendJson(res, 403, { error: 'Not the lock owner' });
      return;
    }

    const ttlMs = (params.ttlMs as number) || this.config.defaultTtlMs;
    entry.expiresAt = now + ttlMs;

    this.sendJson(res, 200, {
      renewed: true,
      lockId,
      fencingToken: entry.fencingToken,
      expiresAt: entry.expiresAt,
    });
  }

  private releaseLock(res: http.ServerResponse, lockId: string, body: string): void {
    let params: Record<string, unknown> = {};
    try {
      if (body) params = JSON.parse(body);
    } catch {
      // Allow empty body for DELETE
    }

    const entry = this.locks.get(lockId);
    if (!entry) {
      this.sendJson(res, 404, { error: 'Lock not found' });
      return;
    }

    const owner = params.owner as string | undefined;
    if (owner && entry.owner !== owner) {
      this.sendJson(res, 403, { error: 'Not the lock owner' });
      return;
    }

    this.locks.delete(lockId);
    this.emit('released', { lockId, owner: entry.owner });
    this.sendJson(res, 200, { released: true, lockId });
  }

  private sweepExpired(): void {
    const now = Date.now();
    const expired: string[] = [];
    this.locks.forEach((entry, lockId) => {
      if (entry.expiresAt <= now) expired.push(lockId);
    });
    for (const lockId of expired) {
      this.locks.delete(lockId);
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
  }
}
