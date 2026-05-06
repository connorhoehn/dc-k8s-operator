/** @deprecated since v0.14.2 — see ConsumerRegistry.ts for the removal note. */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcResponse | JsonRpcNotification;

export interface AgentRegistration {
  name: string;
  project: string;
  version?: string;
  capabilities: string[];
  startScript?: string;
  processCount?: number;
  metadata?: Record<string, unknown>;
}

export interface AgentStatus {
  name: string;
  project: string;
  version?: string;
  capabilities: string[];
  state: 'connected' | 'disconnected' | 'busy' | 'unhealthy';
  connectedAt: number;
  lastHeartbeat: number;
  processCount: number;
  health?: AgentHealthReport;
}

export interface AgentHealthReport {
  healthy: boolean;
  uptime: number;
  memoryUsage: number;
  cpuUsage: number;
  activeConnections: number;
  errors?: string[];
}

export const AGENT_METHODS = {
  REGISTER: 'agent.register',
  HEARTBEAT: 'agent.heartbeat',
  HEALTH_REPORT: 'agent.healthReport',
  COMMAND_RESULT: 'agent.commandResult',
} as const;

export const CONTROL_METHODS = {
  SCALE: 'control.scale',
  RESTART: 'control.restart',
  HEALTH_CHECK: 'control.healthCheck',
  UPDATE_DEPENDENCY: 'control.updateDependency',
  EXEC: 'control.exec',
} as const;

export const RPC_ERRORS = {
  PARSE_ERROR: { code: -32700, message: 'Parse error' },
  INVALID_REQUEST: { code: -32600, message: 'Invalid Request' },
  METHOD_NOT_FOUND: { code: -32601, message: 'Method not found' },
  INVALID_PARAMS: { code: -32602, message: 'Invalid params' },
  INTERNAL_ERROR: { code: -32603, message: 'Internal error' },
  NOT_REGISTERED: { code: -32000, message: 'Agent not registered' },
  COMMAND_FAILED: { code: -32001, message: 'Command execution failed' },
  TIMEOUT: { code: -32002, message: 'Command timed out' },
} as const;

export function isRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return 'id' in msg && 'method' in msg;
}

export function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && !('method' in msg);
}

export function isNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return !('id' in msg) && 'method' in msg;
}

export function makeRequest(id: string | number, method: string, params?: Record<string, unknown>): JsonRpcRequest {
  const req: JsonRpcRequest = { jsonrpc: '2.0', id, method };
  if (params) req.params = params;
  return req;
}

export function makeResponse(id: string | number, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function makeErrorResponse(id: string | number, error: JsonRpcError): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error };
}

export function makeNotification(method: string, params?: Record<string, unknown>): JsonRpcNotification {
  const notif: JsonRpcNotification = { jsonrpc: '2.0', method };
  if (params) notif.params = params;
  return notif;
}
