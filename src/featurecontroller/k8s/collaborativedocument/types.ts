// src/featurecontroller/k8s/collaborativedocument/types.ts
//
// TypeScript interfaces for the CollaborativeDocument CRD.
// These mirror crds/collaborativedocument/types.ts but live under src/ so they
// are within the compiler rootDir. The zod schemas in crds/ are used for
// validation at the API boundary; these plain interfaces are used in reconciler
// and controller business logic.

export interface CollaborativeDocumentSnapshotStore {
  backend: 'ddb' | 's3';
  tableName?: string;
  bucketName?: string;
  /** Interval between CRDT snapshots in milliseconds. Default 30000. */
  checkpointIntervalMs?: number;
  retentionDays?: number;
  /** When true (default), backing store is retained on CR deletion. */
  retainOnDelete?: boolean;
}

export interface CollaborativeDocumentAwareness {
  /** Awareness state debounce in milliseconds. Default 50. */
  debounceMs?: number;
  /** Awareness heartbeat interval in milliseconds. Default 5000. */
  heartbeatMs?: number;
}

export interface CollaborativeDocumentPermissions {
  editors: string[];
  viewers?: string[];
}

export interface CollaborativeDocumentSpec {
  /** WS namespace path registered on the gateway, e.g. "docs:my-doc". */
  channel: string;
  /** event-catalog FeatureBundle ref, e.g. "crdt-document@1.0.0". */
  eventBundle: string;
  snapshotStore: CollaborativeDocumentSnapshotStore;
  awareness?: CollaborativeDocumentAwareness;
  permissions: CollaborativeDocumentPermissions;
}

export type CollaborativeDocumentPhase =
  | 'Pending'
  | 'Provisioning'
  | 'WaitingForChannel'
  | 'Ready'
  | 'Failed';

export interface CollaborativeDocumentCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

export interface CollaborativeDocumentResourceRef {
  name: string;
  namespace: string;
}

export interface CollaborativeDocumentResources {
  realtimeChannelRef?: CollaborativeDocumentResourceRef;
  snapshotTable?: string;
  snapshotBucket?: string;
  schemaFingerprint?: string;
}

export interface CollaborativeDocumentStatus {
  phase?: CollaborativeDocumentPhase;
  conditions?: CollaborativeDocumentCondition[];
  resources?: CollaborativeDocumentResources;
  observedGeneration?: number;
}

/** Full CR shape as returned by applier.get(). */
export interface CollaborativeDocumentCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'CollaborativeDocument';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: CollaborativeDocumentSpec;
  status?: CollaborativeDocumentStatus;
}
