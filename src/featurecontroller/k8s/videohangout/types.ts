// src/featurecontroller/k8s/videohangout/types.ts
//
// TypeScript interfaces for the VideoHangout CRD.
// These plain interfaces live under src/ (within rootDir).
// The zod schemas in crds/videohangout/types.ts handle validation at the API boundary.
//
// VideoHangout publishes channel config so the gateway routes video signaling.
// It does NOT own LVS session lifecycle.

export interface VideoHangoutLvsRecording {
  enabled: boolean;
  s3Bucket?: string;
}

export interface VideoHangoutLvsConfig {
  baseUrl: string;
  sessionType: 'hangout' | 'call' | 'stream';
  maxParticipants?: number;
  recording?: VideoHangoutLvsRecording;
}

export interface VideoHangoutPermissions {
  hosts: string[];
  participants: string[];
  viewers?: string[];
}

export interface VideoHangoutSpec {
  /** Signaling channel registered on gateway, e.g. "video:my-room". */
  channel: string;
  /** event-catalog FeatureBundle ref, e.g. "video-hangout@1.0.0". */
  eventBundle: string;
  /** LVS connection config. Reconciler does NOT own LVS session lifecycle. */
  lvsConfig: VideoHangoutLvsConfig;
  /** Role-based access control. */
  permissions: VideoHangoutPermissions;
}

export type VideoHangoutPhase =
  | 'Pending'
  | 'WaitingForChannel'
  | 'Ready'
  | 'Failed';

export interface VideoHangoutCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason: string;
  message: string;
  lastTransitionTime: string;
}

export interface VideoHangoutResourceRef {
  name: string;
  namespace: string;
}

export interface VideoHangoutResources {
  realtimeChannelRef?: VideoHangoutResourceRef;
  lvsHealthOk?: boolean;
  schemaFingerprint?: string;
}

export interface VideoHangoutStatus {
  phase?: VideoHangoutPhase;
  conditions?: VideoHangoutCondition[];
  resources?: VideoHangoutResources;
  observedGeneration?: number;
}

/** Full CR shape as returned by applier.get(). */
export interface VideoHangoutCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'VideoHangout';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: VideoHangoutSpec;
  status?: VideoHangoutStatus;
}
