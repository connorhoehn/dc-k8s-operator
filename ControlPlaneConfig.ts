import { NodeOptions, TlsConfig } from '../frontdoor/types';
import { ManagedServicesConfig } from './services/ManagedServiceOrchestrator';

export interface ControlPlaneConfig {
  port?: number;
  host?: string;
  tls?: TlsConfig;
  tokenSecret?: string;
  tokenFile?: string;
  corsOrigins?: string[];
  node?: Partial<NodeOptions>;
  dashboardRefreshMs?: number;
  managedServices?: ManagedServicesConfig;
}

export interface ResolvedControlPlaneConfig {
  port: number;
  host: string;
  tls?: TlsConfig;
  tokenSecret: string;
  tokenFile: string;
  corsOrigins: string[];
  node: Partial<NodeOptions>;
  dashboardRefreshMs: number;
  managedServices?: ManagedServicesConfig;
}

export const DEFAULT_CONTROL_PLANE_CONFIG: ResolvedControlPlaneConfig = {
  port: 9000,
  host: '0.0.0.0',
  tokenSecret: '',
  tokenFile: '.dcore-token',
  corsOrigins: ['*'],
  node: { role: 'controlplane' },
  dashboardRefreshMs: 10_000,
};

export function resolveControlPlaneConfig(
  config?: ControlPlaneConfig,
): ResolvedControlPlaneConfig {
  return {
    ...DEFAULT_CONTROL_PLANE_CONFIG,
    ...config,
    node: { ...DEFAULT_CONTROL_PLANE_CONFIG.node, ...config?.node },
    corsOrigins: config?.corsOrigins ?? DEFAULT_CONTROL_PLANE_CONFIG.corsOrigins,
  };
}
