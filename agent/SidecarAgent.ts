import WebSocket = require('ws');
import { EventEmitter } from 'events';
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';
import {
  JsonRpcMessage,
  JsonRpcRequest,
  AgentRegistration,
  AGENT_METHODS,
  CONTROL_METHODS,
  RPC_ERRORS,
  isRequest,
  isResponse,
  makeRequest,
  makeResponse,
  makeErrorResponse,
} from '../consumers/AgentProtocol';
import { ProcessManager } from './ProcessManager';
import { DependencyManager } from './DependencyManager';

/**
 * @deprecated Use the K8s sidecar container + init container pattern instead.
 * SidecarAgent will be removed after dcore-control-plane ships (hub#1639).
 */
export interface SidecarConfig {
  controlPlaneUrl: string;
  token: string;
  name: string;
  project: string;
  version?: string;
  capabilities?: string[];
  startScript?: string;
  cwd?: string;
  packageManager?: 'npm' | 'yarn' | 'pnpm';
  heartbeatInterval?: number;
  reconnectInterval?: number;
  maxReconnectAttempts?: number;
}

/**
 * @deprecated Use the K8s sidecar container + init container pattern instead.
 * Register workloads as Workload CRs managed by the WorkloadController; the
 * kubelet handles process lifecycle and health checking. SidecarAgent will be
 * removed after dcore-control-plane ships (hub#1639).
 */
export class SidecarAgent extends EventEmitter {
  private readonly config: SidecarConfig;
  private readonly processManager: ProcessManager | null;
  private readonly dependencyManager: DependencyManager;
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private nextId = 1;
  private _connected = false;
  private _stopping = false;

  constructor(config: SidecarConfig) {
    super();
    warnOnceDeprecated(
      'SidecarAgent',
      'Use K8s sidecar/init containers + Workload CR (hub#1639).',
    );
    this.config = config;

    const cwd = config.cwd ?? process.cwd();
    this.processManager = config.startScript ? new ProcessManager(config.startScript, cwd) : null;
    this.dependencyManager = new DependencyManager(cwd, config.packageManager);
  }

  get connected(): boolean {
    return this._connected;
  }

  get processCount(): number {
    return this.processManager?.count ?? 0;
  }

  async connect(): Promise<void> {
    if (this._stopping) return;

    const url = `${this.config.controlPlaneUrl}/ws/agent?token=${encodeURIComponent(this.config.token)}`;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.on('open', () => {
        this._connected = true;
        this.reconnectAttempts = 0;
        this.emit('connected');
        this.register().then(() => {
          this.startHeartbeat();
          resolve();
        }).catch(reject);
      });

      ws.on('message', (data) => this.handleMessage(data));

      ws.on('close', () => {
        this._connected = false;
        this.stopHeartbeat();
        this.emit('disconnected');
        if (!this._stopping) this.scheduleReconnect();
      });

      ws.on('error', (err) => {
        if (!this._connected) {
          reject(err);
        }
        this.emit('error', err);
      });
    });
  }

  async stop(): Promise<void> {
    this._stopping = true;
    this.stopHeartbeat();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.processManager) {
      await this.processManager.stopAll();
    }

    if (this.ws) {
      this.ws.close(1000, 'Agent shutting down');
      this.ws = null;
    }

    this._connected = false;
  }

  private async register(): Promise<void> {
    const registration: AgentRegistration = {
      name: this.config.name,
      project: this.config.project,
      version: this.config.version,
      capabilities: this.config.capabilities ?? ['scale', 'restart', 'health-check', 'update-dependency'],
      startScript: this.config.startScript,
      processCount: this.processManager?.count ?? 0,
    };

    await this.sendRequest(AGENT_METHODS.REGISTER, registration as unknown as Record<string, unknown>);
  }

  private startHeartbeat(): void {
    const interval = this.config.heartbeatInterval ?? 10_000;
    this.heartbeatTimer = setInterval(() => {
      this.sendRequest(AGENT_METHODS.HEARTBEAT, { timestamp: Date.now() }).catch((err) => {
        console.warn(`[SidecarAgent] heartbeat failed for agent "${this.config.name}":`, err);
      });
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    const maxAttempts = this.config.maxReconnectAttempts ?? 10;
    if (this.reconnectAttempts >= maxAttempts) {
      this.emit('maxReconnectReached');
      return;
    }

    const baseDelay = this.config.reconnectInterval ?? 5_000;
    const delay = baseDelay * Math.min(Math.pow(2, this.reconnectAttempts), 32);
    this.reconnectAttempts++;

    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => {
        // Will retry via next scheduleReconnect
      });
    }, delay);
  }

  private handleMessage(data: WebSocket.Data): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (isResponse(msg)) {
      this.emit(`response:${msg.id}`, msg);
      return;
    }

    if (isRequest(msg)) {
      this.handleCommand(msg);
    }
  }

  private async handleCommand(req: JsonRpcRequest): Promise<void> {
    switch (req.method) {
      case CONTROL_METHODS.SCALE:
        await this.handleScale(req);
        break;
      case CONTROL_METHODS.RESTART:
        await this.handleRestart(req);
        break;
      case CONTROL_METHODS.HEALTH_CHECK:
        this.handleHealthCheck(req);
        break;
      case CONTROL_METHODS.UPDATE_DEPENDENCY:
        await this.handleUpdateDependency(req);
        break;
      default:
        this.send(makeErrorResponse(req.id, RPC_ERRORS.METHOD_NOT_FOUND));
    }
  }

  private async handleScale(req: JsonRpcRequest): Promise<void> {
    if (!this.processManager) {
      this.send(makeErrorResponse(req.id, { code: -32001, message: 'No startScript configured' }));
      return;
    }

    const params = req.params as { targetCount?: number; graceful?: boolean } | undefined;
    if (!params || typeof params.targetCount !== 'number') {
      this.send(makeErrorResponse(req.id, RPC_ERRORS.INVALID_PARAMS));
      return;
    }

    const previousCount = this.processManager.count;
    const { added, removed } = await this.processManager.scaleTo(params.targetCount);

    this.send(makeResponse(req.id, {
      previousCount,
      newCount: this.processManager.count,
      pidsAdded: added,
      pidsStopped: removed,
    }));
  }

  private async handleRestart(req: JsonRpcRequest): Promise<void> {
    if (!this.processManager) {
      this.send(makeErrorResponse(req.id, { code: -32001, message: 'No startScript configured' }));
      return;
    }

    const params = req.params as { rolling?: boolean; signal?: string } | undefined;
    const signal = (params?.signal ?? 'SIGTERM') as NodeJS.Signals;
    const start = Date.now();

    const count = this.processManager.count;
    await this.processManager.stopAll(signal);

    for (let i = 0; i < count; i++) {
      this.processManager.spawn();
    }

    this.send(makeResponse(req.id, {
      restarted: count,
      duration: Date.now() - start,
    }));
  }

  private handleHealthCheck(req: JsonRpcRequest): void {
    const memUsage = process.memoryUsage();
    this.send(makeResponse(req.id, {
      healthy: true,
      uptime: process.uptime(),
      memoryUsage: memUsage.heapUsed / memUsage.heapTotal,
      cpuUsage: 0,
      activeConnections: this.processManager?.count ?? 0,
    }));
  }

  private async handleUpdateDependency(req: JsonRpcRequest): Promise<void> {
    const params = req.params as { packages?: string[]; all?: boolean; registry?: string } | undefined;

    const result = await this.dependencyManager.update(params?.packages, params?.registry);
    this.send(makeResponse(req.id, result));
  }

  private sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const request = makeRequest(id, method, params);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeAllListeners(`response:${id}`);
        reject(new Error(`Request ${method} timed out`));
      }, 10_000);

      this.once(`response:${id}`, (response) => {
        clearTimeout(timer);
        if (response.error) {
          reject(new Error(response.error.message));
        } else {
          resolve(response.result);
        }
      });

      this.send(request);
    });
  }

  private send(msg: JsonRpcMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
