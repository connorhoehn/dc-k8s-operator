import { EventEmitter } from 'events';
import { LifecycleAware } from '../../common/LifecycleAware';
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';
import { RedisServer, RedisServerConfig } from './redis/RedisServer';
import { SqsHttpServer, SqsServerConfig } from './sqs/SqsHttpServer';
import { LockHttpServer, LockServerConfig } from './locks/LockHttpServer';

/**
 * @deprecated Use Helm subcharts for managed services + K8s operators instead
 * (Redis Operator or Bitnami Helm chart for Redis; sqs-equivalent operator for
 * SQS; K8s Lease API for distributed locks). Will be removed with
 * src/controlplane/** (hub#1643).
 */
export interface ManagedServicesConfig {
  redis?: RedisServerConfig | false;
  sqs?: SqsServerConfig | false;
  locks?: LockServerConfig | false;
}

/**
 * @deprecated See ManagedServicesConfig.
 */
export interface ServiceInfo {
  name: string;
  type: 'redis' | 'sqs' | 'locks';
  port: number;
  host: string;
  started: boolean;
  connectionString: string;
}

/**
 * @deprecated Use Helm subcharts for managed services + K8s operators instead
 * (Redis Operator or Bitnami Helm chart for Redis; sqs-equivalent operator for
 * SQS; K8s Lease API for distributed locks). Will be removed with
 * src/controlplane/** (hub#1643).
 */
export class ManagedServiceOrchestrator extends EventEmitter implements LifecycleAware {
  private readonly redisServer: RedisServer | null;
  private readonly sqsServer: SqsHttpServer | null;
  private readonly lockServer: LockHttpServer | null;
  private _started = false;

  constructor(config?: ManagedServicesConfig) {
    super();
    warnOnceDeprecated(
      'ManagedServiceOrchestrator',
      'Use Helm subcharts + K8s operators instead (hub#1643).',
    );
    this.redisServer = config?.redis !== false ? new RedisServer(config?.redis || undefined) : null;
    this.sqsServer = config?.sqs !== false ? new SqsHttpServer(config?.sqs || undefined) : null;
    this.lockServer = config?.locks !== false ? new LockHttpServer(config?.locks || undefined) : null;
  }

  isStarted(): boolean {
    return this._started;
  }

  async start(): Promise<void> {
    if (this._started) return;

    const starts: Promise<void>[] = [];
    if (this.redisServer) starts.push(this.redisServer.start());
    if (this.sqsServer) starts.push(this.sqsServer.start());
    if (this.lockServer) starts.push(this.lockServer.start());

    await Promise.all(starts);
    this._started = true;
    this.emit('started', this.getServiceList());
  }

  async stop(): Promise<void> {
    if (!this._started) return;

    const stops: Promise<void>[] = [];
    if (this.redisServer) stops.push(this.redisServer.stop());
    if (this.sqsServer) stops.push(this.sqsServer.stop());
    if (this.lockServer) stops.push(this.lockServer.stop());

    await Promise.all(stops);
    this._started = false;
  }

  getRedisServer(): RedisServer | null {
    return this.redisServer;
  }

  getSqsServer(): SqsHttpServer | null {
    return this.sqsServer;
  }

  getLockServer(): LockHttpServer | null {
    return this.lockServer;
  }

  getServiceList(): ServiceInfo[] {
    const services: ServiceInfo[] = [];

    if (this.redisServer) {
      services.push({
        name: 'dcore-redis',
        type: 'redis',
        port: this.redisServer.port,
        host: '127.0.0.1',
        started: this.redisServer.isStarted(),
        connectionString: `redis://127.0.0.1:${this.redisServer.port}`,
      });
    }

    if (this.sqsServer) {
      services.push({
        name: 'dcore-sqs',
        type: 'sqs',
        port: this.sqsServer.port,
        host: '127.0.0.1',
        started: this.sqsServer.isStarted(),
        connectionString: `http://127.0.0.1:${this.sqsServer.port}`,
      });
    }

    if (this.lockServer) {
      services.push({
        name: 'dcore-locks',
        type: 'locks',
        port: this.lockServer.port,
        host: '127.0.0.1',
        started: this.lockServer.isStarted(),
        connectionString: `http://127.0.0.1:${this.lockServer.port}/locks`,
      });
    }

    return services;
  }
}
