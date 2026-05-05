import { NodeOptions, TlsConfig } from '../frontdoor/types';
import { ManagedServicesConfig } from './services/ManagedServiceOrchestrator';

export interface ControlPlaneConfig {
  port?: number;
  host?: string;
  tls?: TlsConfig;
  tokenSecret?: string;
  tokenFile?: string;
  readOnlyTokens?: string[];
  corsOrigins?: string[];
  node?: Partial<NodeOptions>;
  dashboardRefreshMs?: number;
  managedServices?: ManagedServicesConfig;
  limits?: {
    anomalyDetector?: {
      zScoreThreshold?: number;
      minDataPoints?: number;
      checkIntervalMs?: number;
      maxAnomalies?: number;
    };
    autoScaler?: {
      maxScaleUpPerCycle?: number;
      maxScaleDownPerCycle?: number;
      maxEvents?: number;
    };
    policyEngine?: {
      maxHistory?: number;
    };
    runbookEngine?: {
      maxExecutions?: number;
    };
    alertPipeline?: {
      maxEvents?: number;
    };
    alertHistory?: {
      maxAlerts?: number;
    };
    apiRouter?: {
      maxBodySize?: number;
    };
    consumerRegistry?: {
      heartbeatTimeout?: number;
    };
    sidecarAgent?: {
      requestTimeout?: number;
    };
    processManager?: {
      killTimeout?: number;
    };
  };
}

export interface ResolvedControlPlaneConfig {
  port: number;
  host: string;
  tls?: TlsConfig;
  tokenSecret: string;
  tokenFile: string;
  readOnlyTokens: string[];
  corsOrigins: string[];
  node: Partial<NodeOptions>;
  dashboardRefreshMs: number;
  managedServices?: ManagedServicesConfig;
  limits: {
    anomalyDetector: {
      zScoreThreshold: number;
      minDataPoints: number;
      checkIntervalMs: number;
      maxAnomalies: number;
    };
    autoScaler: {
      maxScaleUpPerCycle: number;
      maxScaleDownPerCycle: number;
      maxEvents: number;
    };
    policyEngine: {
      maxHistory: number;
    };
    runbookEngine: {
      maxExecutions: number;
    };
    alertPipeline: {
      maxEvents: number;
    };
    alertHistory: {
      maxAlerts: number;
    };
    apiRouter: {
      maxBodySize: number;
    };
    consumerRegistry: {
      heartbeatTimeout: number;
    };
    sidecarAgent: {
      requestTimeout: number;
    };
    processManager: {
      killTimeout: number;
    };
  };
}

export const DEFAULT_CONTROL_PLANE_CONFIG: ResolvedControlPlaneConfig = {
  port: 9000,
  host: '0.0.0.0',
  tokenSecret: '',
  tokenFile: '.dcore-token',
  readOnlyTokens: [],
  corsOrigins: ['http://localhost:9000', 'http://127.0.0.1:9000'],
  node: { role: 'controlplane' },
  dashboardRefreshMs: 10_000,
  limits: {
    anomalyDetector: {
      zScoreThreshold: 3.0,
      minDataPoints: 10,
      checkIntervalMs: 30_000,
      maxAnomalies: 500,
    },
    autoScaler: {
      maxScaleUpPerCycle: 5,
      maxScaleDownPerCycle: 2,
      maxEvents: 200,
    },
    policyEngine: {
      maxHistory: 500,
    },
    runbookEngine: {
      maxExecutions: 1000,
    },
    alertPipeline: {
      maxEvents: 500,
    },
    alertHistory: {
      maxAlerts: 1000,
    },
    apiRouter: {
      maxBodySize: 1048576, // 1 MiB
    },
    consumerRegistry: {
      heartbeatTimeout: 30_000,
    },
    sidecarAgent: {
      requestTimeout: 30_000,
    },
    processManager: {
      killTimeout: 5000,
    },
  },
};

export function resolveControlPlaneConfig(
  config?: ControlPlaneConfig,
): ResolvedControlPlaneConfig {
  return {
    ...DEFAULT_CONTROL_PLANE_CONFIG,
    ...config,
    node: { ...DEFAULT_CONTROL_PLANE_CONFIG.node, ...config?.node },
    corsOrigins: config?.corsOrigins ?? DEFAULT_CONTROL_PLANE_CONFIG.corsOrigins,
    readOnlyTokens: config?.readOnlyTokens ?? DEFAULT_CONTROL_PLANE_CONFIG.readOnlyTokens,
    limits: {
      anomalyDetector: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.anomalyDetector,
        ...config?.limits?.anomalyDetector,
      },
      autoScaler: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.autoScaler,
        ...config?.limits?.autoScaler,
      },
      policyEngine: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.policyEngine,
        ...config?.limits?.policyEngine,
      },
      runbookEngine: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.runbookEngine,
        ...config?.limits?.runbookEngine,
      },
      alertPipeline: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.alertPipeline,
        ...config?.limits?.alertPipeline,
      },
      alertHistory: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.alertHistory,
        ...config?.limits?.alertHistory,
      },
      apiRouter: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.apiRouter,
        ...config?.limits?.apiRouter,
      },
      consumerRegistry: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.consumerRegistry,
        ...config?.limits?.consumerRegistry,
      },
      sidecarAgent: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.sidecarAgent,
        ...config?.limits?.sidecarAgent,
      },
      processManager: {
        ...DEFAULT_CONTROL_PLANE_CONFIG.limits.processManager,
        ...config?.limits?.processManager,
      },
    },
  };
}
