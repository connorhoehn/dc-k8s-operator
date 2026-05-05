import WebSocket = require('ws');
import { EventEmitter } from 'events';
import {
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
  AgentRegistration,
  AGENT_METHODS,
  RPC_ERRORS,
  isRequest,
  isResponse,
  makeResponse,
  makeErrorResponse,
  makeRequest,
} from './AgentProtocol';
import { ConsumerRegistry } from './ConsumerRegistry';

export interface PendingCommand {
  id: string | number;
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ConsumerAgent extends EventEmitter {
  readonly connectionId: string;
  private readonly ws: WebSocket;
  private readonly registry: ConsumerRegistry;
  private readonly pendingCommands = new Map<string | number, PendingCommand>();
  private readonly commandTimeout: number;
  private registered = false;
  private agentName: string | null = null;
  private nextId = 1;

  constructor(
    ws: WebSocket,
    registry: ConsumerRegistry,
    connectionId: string,
    commandTimeout = 30_000,
  ) {
    super();
    this.ws = ws;
    this.registry = registry;
    this.connectionId = connectionId;
    this.commandTimeout = commandTimeout;

    ws.on('message', (data) => this.handleMessage(data));
    ws.on('close', () => this.handleClose());
    ws.on('error', () => this.handleClose());
  }

  get name(): string | null {
    return this.agentName;
  }

  get isRegistered(): boolean {
    return this.registered;
  }

  async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket not open');
    }

    const id = this.nextId++;
    const request = makeRequest(id, method, params);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(id);
        reject(new Error(`Command ${method} timed out after ${this.commandTimeout}ms`));
      }, this.commandTimeout);

      this.pendingCommands.set(id, { id, method, resolve, reject, timer });
      this.ws.send(JSON.stringify(request));
    });
  }

  close(code = 1000, reason = 'Closed by control plane'): void {
    this.ws.close(code, reason);
  }

  private handleMessage(data: WebSocket.Data): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      this.sendError(0, RPC_ERRORS.PARSE_ERROR);
      return;
    }

    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      this.sendError(0, RPC_ERRORS.INVALID_REQUEST);
      return;
    }

    if (isResponse(msg)) {
      this.handleResponse(msg);
      return;
    }

    if (isRequest(msg)) {
      this.handleRequest(msg);
      return;
    }

    console.warn(`[ConsumerAgent] dropped non-request/non-response message from connection ${this.connectionId}:`, msg);
  }

  private handleRequest(req: JsonRpcRequest): void {
    switch (req.method) {
      case AGENT_METHODS.REGISTER:
        this.handleRegister(req);
        break;
      case AGENT_METHODS.HEARTBEAT:
        this.handleHeartbeat(req);
        break;
      case AGENT_METHODS.HEALTH_REPORT:
        this.handleHealthReport(req);
        break;
      case AGENT_METHODS.COMMAND_RESULT:
        this.handleCommandResult(req);
        break;
      default:
        this.sendError(req.id, RPC_ERRORS.METHOD_NOT_FOUND);
    }
  }

  private handleRegister(req: JsonRpcRequest): void {
    const params = req.params as unknown as AgentRegistration | undefined;
    if (!params || !params.name || !params.project || !Array.isArray(params.capabilities)) {
      this.sendError(req.id, RPC_ERRORS.INVALID_PARAMS);
      return;
    }

    const entry = this.registry.register(this.connectionId, params);
    this.registered = true;
    this.agentName = params.name;
    this.emit('registered', entry);

    this.send(makeResponse(req.id, { registered: true, name: params.name }));
  }

  private handleHeartbeat(req: JsonRpcRequest): void {
    if (!this.registered || !this.agentName) {
      this.sendError(req.id, RPC_ERRORS.NOT_REGISTERED);
      return;
    }

    this.registry.heartbeat(this.agentName);
    this.send(makeResponse(req.id, { ack: true, timestamp: Date.now() }));
  }

  private handleHealthReport(req: JsonRpcRequest): void {
    if (!this.registered || !this.agentName) {
      this.sendError(req.id, RPC_ERRORS.NOT_REGISTERED);
      return;
    }

    const health = req.params as unknown as { healthy: boolean; uptime: number; memoryUsage: number; cpuUsage: number; activeConnections: number; errors?: string[] } | undefined;
    if (!health || typeof health.healthy !== 'boolean') {
      this.sendError(req.id, RPC_ERRORS.INVALID_PARAMS);
      return;
    }

    this.registry.updateHealth(this.agentName, health);
    this.emit('healthReport', { name: this.agentName, health });
    this.send(makeResponse(req.id, { received: true }));
  }

  private handleCommandResult(req: JsonRpcRequest): void {
    const params = req.params as { commandId?: string | number; result?: unknown; error?: string } | undefined;
    if (!params || params.commandId === undefined) {
      this.sendError(req.id, RPC_ERRORS.INVALID_PARAMS);
      return;
    }

    const pending = this.pendingCommands.get(params.commandId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(params.commandId);
      if (params.error) {
        pending.reject(new Error(params.error));
      } else {
        pending.resolve(params.result);
      }
    }

    this.send(makeResponse(req.id, { ack: true }));
  }

  private handleResponse(res: JsonRpcResponse): void {
    const pending = this.pendingCommands.get(res.id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pendingCommands.delete(res.id);

    if (res.error) {
      pending.reject(new Error(res.error.message));
    } else {
      pending.resolve(res.result);
    }
  }

  private handleClose(): void {
    this.pendingCommands.forEach((cmd) => {
      clearTimeout(cmd.timer);
      cmd.reject(new Error('Connection closed'));
    });
    this.pendingCommands.clear();

    if (this.agentName) {
      this.registry.unregisterByConnection(this.connectionId);
    }

    this.emit('disconnected', this.connectionId);
  }

  private send(msg: JsonRpcMessage): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private sendError(id: string | number, error: { code: number; message: string }): void {
    this.send(makeErrorResponse(id, error));
  }
}
