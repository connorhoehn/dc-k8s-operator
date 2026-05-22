// src/featurecontroller/k8s/chatroom/types.ts
//
// TypeScript interfaces for the ChatRoom CRD.
// These mirror crds/chatroom/types.ts but live under src/ so they are
// within the compiler rootDir. The zod schemas in crds/ are used for
// validation at the API boundary; these plain interfaces are used in reconciler
// and controller business logic.

export interface ChatRoomPermissions {
  publishers: string[];
  subscribers: string[];
}

export interface ChatRoomPersistence {
  backend: 'ddb' | 'redis' | 'none';
  tableName?: string;
  retentionDays?: number;
  retainOnDelete: boolean;
}

export interface ChatRoomModeration {
  maxMessageLength?: number;
  deleteRole?: string;
}

export interface ChatRoomSpec {
  /** WS namespace path registered on the gateway, e.g. "chat:my-room". */
  channel: string;
  /** event-catalog FeatureBundle ref, e.g. "chat@1.0.0". */
  eventBundle: string;
  persistence?: ChatRoomPersistence;
  permissions: ChatRoomPermissions;
  moderation?: ChatRoomModeration;
}

export type ChatRoomPhase =
  | 'Pending'
  | 'Provisioning'
  | 'WaitingForChannel'
  | 'Ready'
  | 'Failed';

export interface ChatRoomCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

export interface ChatRoomResourceRef {
  name: string;
  namespace: string;
}

export interface ChatRoomResources {
  realtimeChannelRef?: ChatRoomResourceRef;
  messagesTable?: string;
  schemaFingerprint?: string;
}

export interface ChatRoomStatus {
  phase?: ChatRoomPhase;
  conditions?: ChatRoomCondition[];
  resources?: ChatRoomResources;
  observedGeneration?: number;
}

/** Full CR shape as returned by applier.get(). */
export interface ChatRoomCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'ChatRoom';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: ChatRoomSpec;
  status?: ChatRoomStatus;
}
