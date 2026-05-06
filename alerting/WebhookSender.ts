/**
 * @deprecated since v0.14.2 — WebhookSender is superseded by Alertmanager
 * webhook receiver config. File will be removed in hub#1632.
 */
import * as https from 'node:https';
import * as http from 'node:http';
import { EventEmitter } from 'events';

export interface WebhookPayload {
  url: string;
  message: string;
  severity: string;
  rule?: string;
  timestamp?: number;
}

export interface WebhookResult {
  url: string;
  statusCode: number;
  success: boolean;
  duration: number;
  error?: string;
}

export interface WebhookSenderConfig {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  maxConcurrent?: number;
}

export class WebhookSender extends EventEmitter {
  private readonly config: Required<WebhookSenderConfig>;
  private readonly history: WebhookResult[] = [];
  private readonly maxHistory = 200;
  private inflight = 0;

  constructor(config?: WebhookSenderConfig) {
    super();
    this.config = {
      timeoutMs: config?.timeoutMs ?? 10_000,
      maxRetries: config?.maxRetries ?? 2,
      retryDelayMs: config?.retryDelayMs ?? 1000,
      maxConcurrent: config?.maxConcurrent ?? 10,
    };
  }

  async send(payload: WebhookPayload): Promise<WebhookResult> {
    if (this.inflight >= this.config.maxConcurrent) {
      const result: WebhookResult = {
        url: payload.url,
        statusCode: 0,
        success: false,
        duration: 0,
        error: 'Max concurrent webhooks exceeded',
      };
      this.record(result);
      return result;
    }

    this.inflight++;
    try {
      return await this.sendWithRetry(payload);
    } finally {
      this.inflight--;
    }
  }

  getHistory(limit = 50): WebhookResult[] {
    return this.history.slice(-limit).reverse();
  }

  getInflight(): number {
    return this.inflight;
  }

  private async sendWithRetry(payload: WebhookPayload): Promise<WebhookResult> {
    let lastResult: WebhookResult | null = null;

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      if (attempt > 0) {
        await this.delay(this.config.retryDelayMs * attempt);
      }

      lastResult = await this.doSend(payload);

      if (lastResult.success) {
        this.record(lastResult);
        this.emit('sent', lastResult);
        return lastResult;
      }
    }

    this.record(lastResult!);
    this.emit('failed', lastResult!);
    return lastResult!;
  }

  private doSend(payload: WebhookPayload): Promise<WebhookResult> {
    const start = Date.now();
    const body = JSON.stringify({
      event: 'alert',
      severity: payload.severity,
      message: payload.message,
      rule: payload.rule,
      timestamp: payload.timestamp ?? Date.now(),
      source: 'distributed-core-controlplane',
    });

    return new Promise((resolve) => {
      let url: URL;
      try {
        url = new URL(payload.url);
      } catch {
        resolve({ url: payload.url, statusCode: 0, success: false, duration: 0, error: 'Invalid URL' });
        return;
      }

      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'distributed-core-controlplane/0.14.1',
        },
        timeout: this.config.timeoutMs,
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          resolve({
            url: payload.url,
            statusCode,
            success: statusCode >= 200 && statusCode < 300,
            duration: Date.now() - start,
          });
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ url: payload.url, statusCode: 0, success: false, duration: Date.now() - start, error: 'Timeout' });
      });

      req.on('error', (err) => {
        resolve({ url: payload.url, statusCode: 0, success: false, duration: Date.now() - start, error: err.message });
      });

      req.write(body);
      req.end();
    });
  }

  private record(result: WebhookResult): void {
    this.history.push(result);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}
