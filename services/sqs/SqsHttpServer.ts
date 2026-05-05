import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'events';
import { LifecycleAware } from '../../../common/LifecycleAware';

export interface SqsServerConfig {
  port?: number;
  host?: string;
  maxMessageSize?: number;
  defaultVisibilityTimeout?: number;
}

interface QueueState {
  name: string;
  url: string;
  messages: SqsMessage[];
  inflight: Map<string, { message: SqsMessage; visibleAt: number }>;
  attributes: Record<string, string>;
  createdAt: number;
}

interface SqsMessage {
  messageId: string;
  body: string;
  attributes: Record<string, string>;
  sentAt: number;
  receiveCount: number;
  delayUntil: number;
}

export class SqsHttpServer extends EventEmitter implements LifecycleAware {
  private readonly config: Required<SqsServerConfig>;
  private readonly queues = new Map<string, QueueState>();
  private server: http.Server | null = null;
  private _started = false;
  private _port = 0;
  private visibilityTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config?: SqsServerConfig) {
    super();
    this.config = {
      port: config?.port ?? 9324,
      host: config?.host ?? '127.0.0.1',
      maxMessageSize: config?.maxMessageSize ?? 262144,
      defaultVisibilityTimeout: config?.defaultVisibilityTimeout ?? 30,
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

    this.visibilityTimer = setInterval(() => this.returnExpiredMessages(), 1000);
    this._started = true;
    this.emit('started', { port: this._port });
  }

  async stop(): Promise<void> {
    if (!this._started) return;

    if (this.visibilityTimer) {
      clearInterval(this.visibilityTimer);
      this.visibilityTimer = null;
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
    let params: Record<string, string>;

    if (req.headers['content-type']?.includes('application/json')) {
      try {
        params = JSON.parse(body);
      } catch {
        this.sendJson(res, 400, { error: 'Invalid JSON' });
        return;
      }
    } else {
      params = Object.fromEntries(new URLSearchParams(body));
    }

    const action = params.Action || params.action || '';

    switch (action) {
      case 'CreateQueue': this.actionCreateQueue(res, params); break;
      case 'ListQueues': this.actionListQueues(res, params); break;
      case 'GetQueueAttributes': this.actionGetQueueAttributes(res, params); break;
      case 'SendMessage': this.actionSendMessage(res, params); break;
      case 'ReceiveMessage': this.actionReceiveMessage(res, params); break;
      case 'DeleteMessage': this.actionDeleteMessage(res, params); break;
      case 'DeleteQueue': this.actionDeleteQueue(res, params); break;
      case 'PurgeQueue': this.actionPurgeQueue(res, params); break;
      default:
        this.sendJson(res, 400, { error: `Unknown action: ${action}` });
    }
  }

  private actionCreateQueue(res: http.ServerResponse, params: Record<string, string>): void {
    const name = params.QueueName || params.queueName;
    if (!name) {
      this.sendJson(res, 400, { error: 'QueueName is required' });
      return;
    }

    const existing = this.queues.get(name);
    if (existing) {
      this.sendJson(res, 200, { QueueUrl: existing.url });
      return;
    }

    const url = `http://${this.config.host}:${this._port}/queue/${name}`;
    const queue: QueueState = {
      name,
      url,
      messages: [],
      inflight: new Map(),
      attributes: {
        VisibilityTimeout: String(this.config.defaultVisibilityTimeout),
        CreatedTimestamp: String(Math.floor(Date.now() / 1000)),
        ApproximateNumberOfMessages: '0',
        ApproximateNumberOfMessagesNotVisible: '0',
      },
      createdAt: Date.now(),
    };

    this.queues.set(name, queue);
    this.sendJson(res, 200, { QueueUrl: url });
  }

  private actionListQueues(res: http.ServerResponse, params: Record<string, string>): void {
    const prefix = params.QueueNamePrefix || params.queueNamePrefix || '';
    const urls: string[] = [];

    this.queues.forEach((queue) => {
      if (!prefix || queue.name.startsWith(prefix)) {
        urls.push(queue.url);
      }
    });

    this.sendJson(res, 200, { QueueUrls: urls });
  }

  private actionGetQueueAttributes(res: http.ServerResponse, params: Record<string, string>): void {
    const queue = this.resolveQueue(params);
    if (!queue) {
      this.sendJson(res, 404, { error: 'Queue not found' });
      return;
    }

    queue.attributes.ApproximateNumberOfMessages = String(
      queue.messages.filter((m) => m.delayUntil <= Date.now()).length,
    );
    queue.attributes.ApproximateNumberOfMessagesNotVisible = String(queue.inflight.size);

    this.sendJson(res, 200, { Attributes: queue.attributes });
  }

  private actionSendMessage(res: http.ServerResponse, params: Record<string, string>): void {
    const queue = this.resolveQueue(params);
    if (!queue) {
      this.sendJson(res, 404, { error: 'Queue not found' });
      return;
    }

    const body = params.MessageBody || params.messageBody;
    if (!body) {
      this.sendJson(res, 400, { error: 'MessageBody is required' });
      return;
    }

    if (body.length > this.config.maxMessageSize) {
      this.sendJson(res, 400, { error: 'Message too large' });
      return;
    }

    const delaySeconds = parseInt(params.DelaySeconds || params.delaySeconds || '0', 10);
    const messageId = randomUUID();

    const message: SqsMessage = {
      messageId,
      body,
      attributes: {},
      sentAt: Date.now(),
      receiveCount: 0,
      delayUntil: Date.now() + delaySeconds * 1000,
    };

    queue.messages.push(message);
    this.sendJson(res, 200, { MessageId: messageId });
  }

  private actionReceiveMessage(res: http.ServerResponse, params: Record<string, string>): void {
    const queue = this.resolveQueue(params);
    if (!queue) {
      this.sendJson(res, 404, { error: 'Queue not found' });
      return;
    }

    const maxMessages = Math.min(10, parseInt(params.MaxNumberOfMessages || params.maxNumberOfMessages || '1', 10));
    const visibilityTimeout = parseInt(
      params.VisibilityTimeout || params.visibilityTimeout || queue.attributes.VisibilityTimeout,
      10,
    );

    const now = Date.now();
    const result: Array<{ MessageId: string; Body: string; ReceiptHandle: string; Attributes: Record<string, string> }> = [];

    let received = 0;
    const remaining: SqsMessage[] = [];

    for (const msg of queue.messages) {
      if (received >= maxMessages) {
        remaining.push(msg);
        continue;
      }

      if (msg.delayUntil > now) {
        remaining.push(msg);
        continue;
      }

      const receiptHandle = randomUUID();
      msg.receiveCount++;

      queue.inflight.set(receiptHandle, {
        message: msg,
        visibleAt: now + visibilityTimeout * 1000,
      });

      result.push({
        MessageId: msg.messageId,
        Body: msg.body,
        ReceiptHandle: receiptHandle,
        Attributes: { ApproximateReceiveCount: String(msg.receiveCount) },
      });

      received++;
    }

    queue.messages = remaining;
    this.sendJson(res, 200, { Messages: result });
  }

  private actionDeleteMessage(res: http.ServerResponse, params: Record<string, string>): void {
    const queue = this.resolveQueue(params);
    if (!queue) {
      this.sendJson(res, 404, { error: 'Queue not found' });
      return;
    }

    const receiptHandle = params.ReceiptHandle || params.receiptHandle;
    if (!receiptHandle) {
      this.sendJson(res, 400, { error: 'ReceiptHandle is required' });
      return;
    }

    const deleted = queue.inflight.delete(receiptHandle);
    this.sendJson(res, 200, { success: deleted });
  }

  private actionDeleteQueue(res: http.ServerResponse, params: Record<string, string>): void {
    const queue = this.resolveQueue(params);
    if (!queue) {
      this.sendJson(res, 404, { error: 'Queue not found' });
      return;
    }
    this.queues.delete(queue.name);
    this.sendJson(res, 200, { success: true });
  }

  private actionPurgeQueue(res: http.ServerResponse, params: Record<string, string>): void {
    const queue = this.resolveQueue(params);
    if (!queue) {
      this.sendJson(res, 404, { error: 'Queue not found' });
      return;
    }
    queue.messages = [];
    queue.inflight.clear();
    this.sendJson(res, 200, { success: true });
  }

  private resolveQueue(params: Record<string, string>): QueueState | undefined {
    const name = params.QueueName || params.queueName;
    if (name) return this.queues.get(name);

    const url = params.QueueUrl || params.queueUrl;
    if (url) {
      const parts = url.split('/');
      const queueName = parts[parts.length - 1];
      return this.queues.get(queueName);
    }

    return undefined;
  }

  private returnExpiredMessages(): void {
    const now = Date.now();
    this.queues.forEach((queue) => {
      queue.inflight.forEach((entry, handle) => {
        if (entry.visibleAt <= now) {
          queue.messages.push(entry.message);
          queue.inflight.delete(handle);
        }
      });
    });
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) });
    res.end(json);
  }
}
