// src/featurecontroller/k8s/realtimechannel/types.ts
//
// TypeScript interfaces for the RealtimeChannel CRD.
// These mirror crds/realtimechannel/types.ts but live under src/ so they are
// within the compiler rootDir. The zod schemas in crds/ are used for
// validation at the API boundary; these plain interfaces are used in reconciler
// and controller business logic.

export interface RealtimeChannelPermissions {
  publishers: string[];
  subscribers: string[];
}

export interface RealtimeChannelPersistence {
  enabled: boolean;
  backend: 'ddb' | 'redis' | 'none';
  tableName?: string;
  retentionDays?: number;
  retainOnDelete: boolean;
}

export interface RealtimeChannelRateLimit {
  publishesPerSecond?: number;
}

export interface RealtimeChannelSpec {
  /** WS namespace path registered on the gateway, e.g. "chat:general". */
  channelName: string;
  permissions: RealtimeChannelPermissions;
  persistence?: RealtimeChannelPersistence;
  /** event-catalog FeatureBundle ref, e.g. "realtime@1.0.0". */
  eventBundle: string;
  rateLimit?: RealtimeChannelRateLimit;
  metadata?: Record<string, unknown>;
}

export type RealtimeChannelPhase = 'Pending' | 'Provisioning' | 'Ready' | 'Failed' | 'Terminating';

export interface RealtimeChannelCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

export interface RealtimeChannelResources {
  gatewayChannelId?: string;
  tableName?: string;
  redisKeyspace?: string;
  schemaFingerprint?: string;
}

export interface RealtimeChannelStatus {
  phase?: RealtimeChannelPhase;
  conditions?: RealtimeChannelCondition[];
  resources?: RealtimeChannelResources;
  observedGeneration?: number;
}

/** Full CR shape as returned by applier.get(). */
export interface RealtimeChannelCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'RealtimeChannel';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: RealtimeChannelSpec;
  status?: RealtimeChannelStatus;
}
