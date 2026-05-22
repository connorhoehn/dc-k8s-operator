// src/featurecontroller/k8s/presencegroup/types.ts
//
// TypeScript interfaces for the PresenceGroup CRD.
// These mirror crds/presencegroup/types.ts but live under src/ so they are
// within the compiler rootDir. The zod schemas in crds/ are used for
// validation at the API boundary; these plain interfaces are used in reconciler
// and controller business logic.

export interface PresenceGroupSpec {
  /** WS namespace path registered on the gateway, e.g. "presence:workspace". */
  channel: string;
  /** event-catalog FeatureBundle ref, typically "presence@1.0.0". */
  eventBundle: string;
  /** Heartbeat interval in milliseconds clients must send pings. */
  heartbeatInterval?: number;
  /** How long (ms) since last heartbeat before a member is marked stale/removed. */
  staleTimeout?: number;
  /** Maximum concurrent presence members. */
  maxMembers?: number;
}

export type PresenceGroupPhase =
  | 'Pending'
  | 'Provisioning'
  | 'WaitingForChannel'
  | 'Ready'
  | 'Failed';

export interface PresenceGroupCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

export interface PresenceGroupResourceRef {
  name: string;
  namespace: string;
}

export interface PresenceGroupResources {
  realtimeChannelRef?: PresenceGroupResourceRef;
  /** Key under which presence config is stored in the ControlPlane. */
  presenceConfigKey?: string;
}

export interface PresenceGroupStatus {
  phase?: PresenceGroupPhase;
  conditions?: PresenceGroupCondition[];
  resources?: PresenceGroupResources;
  observedGeneration?: number;
}

/** Full CR shape as returned by applier.get(). */
export interface PresenceGroupCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'PresenceGroup';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: PresenceGroupSpec;
  status?: PresenceGroupStatus;
}
