// src/featurecontroller/webhook/WebhookServer.ts
//
// Lightweight HTTP server that hosts the validating admission webhook.
//
// Follows the same pattern as HealthServer (controlplane/operator/HealthServer.ts)
// — raw node:http, no express dependency.
//
// Usage:
//   const ws = new WebhookServer({
//     port: 9443,
//     bundleResolver,
//     logger,
//   });
//   await ws.start();
//   // ... on shutdown:
//   await ws.stop();

import * as http from 'node:http';
import type { BundleResolver } from '../common/BundleResolver';
import { createValidatingAdmissionHandler } from './validating-admission';

interface Logger {
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
  info(obj: object | string, msg?: string): void;
}

export interface WebhookServerOptions {
  /** TCP port to listen on. Default: 9443. */
  port?: number;
  /** Bind address. Default: '0.0.0.0'. */
  host?: string;
  bundleResolver: BundleResolver;
  logger: Logger;
  /** Injected server factory — override in tests to avoid real port binding. */
  serverFactory?: (handler: http.RequestListener) => http.Server;
}

export class WebhookServer {
  private readonly port: number;
  private readonly host: string;
  private readonly server: http.Server;
  private _boundPort: number | null = null;

  constructor(opts: WebhookServerOptions) {
    this.port = opts.port ?? 9443;
    this.host = opts.host ?? '0.0.0.0';

    const validateHandler = createValidatingAdmissionHandler({
      bundleResolver: opts.bundleResolver,
      logger: opts.logger,
    });

    const factory = opts.serverFactory ?? http.createServer;
    this.server = factory((req, res) => {
      if (req.method === 'POST' && req.url === '/validate-feature-crd') {
        validateHandler(req, res);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    this.server.on('listening', () => {
      const addr = this.server.address();
      this._boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
      opts.logger.info({ port: this._boundPort }, 'WebhookServer listening');
    });
  }

  /** Start the HTTP listener. Safe to call once. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
  }

  /** Stop the HTTP listener gracefully. */
  stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  /** The actual bound port (populated after start()). */
  get boundPort(): number {
    return this._boundPort ?? this.port;
  }
}
