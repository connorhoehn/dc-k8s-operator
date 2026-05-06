/**
 * @deprecated since v0.14.2 — ConsumerRegistry, ConsumerAgent, and AgentProtocol
 * are replaced by K8s-native workload lifecycle via the Workload CR and operator.
 * If a ConsumerGroup CR is needed for grouped consumer management, file a follow-up.
 * Files will be removed in hub#1649.
 */
import { EventEmitter } from 'events';
import { AgentStatus, AgentRegistration } from './AgentProtocol';

export interface ConsumerEntry {
  registration: AgentRegistration;
  status: AgentStatus;
  connectionId: string;
}

export class ConsumerRegistry extends EventEmitter {
  private readonly consumers = new Map<string, ConsumerEntry>();
  private readonly heartbeatTimeout: number;

  constructor(heartbeatTimeout = 30_000) {
    super();
    this.heartbeatTimeout = heartbeatTimeout;
  }

  register(connectionId: string, registration: AgentRegistration): ConsumerEntry {
    const existing = this.consumers.get(registration.name);
    if (existing && existing.connectionId !== connectionId) {
      this.consumers.delete(registration.name);
      this.emit('replaced', existing);
    }

    const entry: ConsumerEntry = {
      registration,
      connectionId,
      status: {
        name: registration.name,
        project: registration.project,
        version: registration.version,
        capabilities: registration.capabilities,
        state: 'connected',
        connectedAt: Date.now(),
        lastHeartbeat: Date.now(),
        processCount: registration.processCount ?? 1,
      },
    };

    this.consumers.set(registration.name, entry);
    this.emit('registered', entry);
    return entry;
  }

  unregister(name: string): boolean {
    const entry = this.consumers.get(name);
    if (!entry) return false;

    entry.status.state = 'disconnected';
    this.consumers.delete(name);
    this.emit('unregistered', entry);
    return true;
  }

  unregisterByConnection(connectionId: string): void {
    this.consumers.forEach((entry, name) => {
      if (entry.connectionId === connectionId) {
        entry.status.state = 'disconnected';
        this.consumers.delete(name);
        this.emit('unregistered', entry);
      }
    });
  }

  heartbeat(name: string): boolean {
    const entry = this.consumers.get(name);
    if (!entry) return false;

    entry.status.lastHeartbeat = Date.now();
    if (entry.status.state === 'unhealthy') {
      entry.status.state = 'connected';
    }
    return true;
  }

  updateHealth(name: string, health: AgentStatus['health']): boolean {
    const entry = this.consumers.get(name);
    if (!entry) return false;

    entry.status.health = health;
    if (health && !health.healthy) {
      entry.status.state = 'unhealthy';
      this.emit('unhealthy', entry);
    } else if (entry.status.state === 'unhealthy') {
      entry.status.state = 'connected';
    }
    return true;
  }

  updateProcessCount(name: string, count: number): boolean {
    const entry = this.consumers.get(name);
    if (!entry) return false;

    entry.status.processCount = count;
    return true;
  }

  get(name: string): ConsumerEntry | undefined {
    return this.consumers.get(name);
  }

  getByConnection(connectionId: string): ConsumerEntry | undefined {
    let found: ConsumerEntry | undefined;
    this.consumers.forEach((entry) => {
      if (entry.connectionId === connectionId) found = entry;
    });
    return found;
  }

  getAll(): ConsumerEntry[] {
    return Array.from(this.consumers.values());
  }

  getConnected(): ConsumerEntry[] {
    return Array.from(this.consumers.values()).filter(
      (e) => e.status.state === 'connected' || e.status.state === 'busy',
    );
  }

  getStale(): ConsumerEntry[] {
    const now = Date.now();
    return Array.from(this.consumers.values()).filter(
      (e) => e.status.state !== 'disconnected' && now - e.status.lastHeartbeat > this.heartbeatTimeout,
    );
  }

  markStaleAsUnhealthy(): string[] {
    const stale = this.getStale();
    const names: string[] = [];
    for (const entry of stale) {
      entry.status.state = 'unhealthy';
      names.push(entry.status.name);
      this.emit('unhealthy', entry);
    }
    return names;
  }

  get size(): number {
    return this.consumers.size;
  }
}
