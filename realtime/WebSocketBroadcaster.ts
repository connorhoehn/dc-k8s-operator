import WebSocket = require('ws');
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';

/**
 * @deprecated Use K8s watch streams (kubectl --watch) or an SSE proxy via the
 * dashboard Helm chart instead. WebSocketBroadcaster will be removed in the
 * next minor release after dcore-control-plane ships (hub#1655).
 */
export interface Subscription {
  topics: Set<string>;
  ws: WebSocket;
}

/**
 * @deprecated Use K8s watch streams (kubectl --watch) or an SSE proxy via the
 * dashboard Helm chart instead. WebSocketBroadcaster will be removed in the
 * next minor release after dcore-control-plane ships (hub#1655).
 */
export class WebSocketBroadcaster {
  private readonly clients = new Map<WebSocket, Subscription>();

  constructor() {
    warnOnceDeprecated(
      'WebSocketBroadcaster',
      'Use K8s watch streams or the dashboard SSE proxy (dcore-control-plane, hub#1655).',
    );
  }

  addClient(ws: WebSocket): void {
    this.clients.set(ws, { topics: new Set(['*']), ws });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'subscribe' && typeof msg.topic === 'string') {
          this.subscribe(ws, msg.topic);
        } else if (msg.type === 'unsubscribe' && typeof msg.topic === 'string') {
          this.unsubscribe(ws, msg.topic);
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.on('close', () => {
      this.clients.delete(ws);
    });

    ws.on('error', () => {
      this.clients.delete(ws);
    });
  }

  subscribe(ws: WebSocket, topic: string): void {
    const sub = this.clients.get(ws);
    if (sub) sub.topics.add(topic);
  }

  unsubscribe(ws: WebSocket, topic: string): void {
    const sub = this.clients.get(ws);
    if (sub) sub.topics.delete(topic);
  }

  broadcast(topic: string, payload: unknown): void {
    const message = JSON.stringify({ topic, data: payload, timestamp: Date.now() });

    this.clients.forEach((sub, ws) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (sub.topics.has('*') || sub.topics.has(topic)) {
        ws.send(message);
      }
    });
  }

  get clientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    this.clients.forEach((_sub, ws) => {
      ws.close(1001, 'Server shutting down');
    });
    this.clients.clear();
  }
}
