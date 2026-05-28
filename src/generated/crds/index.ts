// src/generated/crds/index.ts
// AUTO-GENERATED — do not edit by hand.
// Regenerate with: npx tsx scripts/gen-crd-types.ts
// Source of truth: helm/distributed-core-operator/templates/crds/ + helm/platform-feature-crds/templates/

// Shared metadata fields for all CRs.
export interface CrObjectMeta {
  name: string;
  namespace?: string;
  uid?: string;
  resourceVersion?: string;
  generation?: number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  finalizers?: string[];
  deletionTimestamp?: string | null;
  ownerReferences?: Array<{
    apiVersion: string;
    kind: string;
    name: string;
    uid: string;
    controller?: boolean;
    blockOwnerDeletion?: boolean;
  }>;
}

/** spec for AgenticPipeline CR (platform.connorhoehn.dev/v1alpha1). */
export interface AgenticPipelineSpec {
  /** Logical name for this pipeline (used in run IDs and audit logs). */
  name: string;
  /** event-catalog FeatureBundle ref (e.g. "agentic-pipeline@1.0.0"). */
  eventBundle: string;
  definition: {
    steps: Array<{
      id: string;
      type: "llm" | "tool-call" | "approval" | "webhook" | "wait";
      config: Record<string, unknown>;
      onFailure?: "retry" | "fail" | "skip";
      maxAttempts?: number;
    }>;
    edges?: Array<{
      from: string;
      to: string;
      condition?: string;
    }>;
  };
  triggers: Array<{
    type: "manual" | "webhook" | "cron" | "event";
    config: Record<string, unknown>;
  }>;
  approvalPolicy?: {
    enabled: boolean;
    requiredRoles?: Array<string>;
    timeoutMs?: number;
  };
  audit?: {
    destination: "ddb" | "mq" | "none";
    tableName?: string;
    queueName?: string;
  };
  persistence?: {
    walFilePath?: string;
    retainOnDelete?: boolean;
  };
}

/** status subresource for AgenticPipeline CR. */
export type AgenticPipelineStatus = Record<string, unknown>;

/** Full AgenticPipeline CustomResource. */
export interface AgenticPipelineCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'AgenticPipeline';
  metadata: CrObjectMeta;
  spec: AgenticPipelineSpec;
  status?: AgenticPipelineStatus;
}

/** spec for Alert CR (distributed-core.dev/v1alpha1). */
export interface AlertSpec {
  /** AlertRule that generated this Alert. */
  alertRuleRef: {
    name: string;
    namespace?: string;
  };
  /** Severity copied from the AlertRule at fire time. */
  severity: "info" | "warning" | "critical";
  /** Human-readable summary copied from the AlertRule. */
  summary?: string;
  /** Metric value at the time the alert fired. */
  metricValue?: number;
  /** When true, notifications are suppressed but the alert is retained. */
  silenced?: boolean;
  /** ISO-8601 timestamp; silenced flag is auto-cleared after this time. */
  silencedUntil?: string;
  /** Identity of the user or service account that acknowledged this alert. */
  acknowledgedBy?: string;
  acknowledgedAt?: string;
}

/** status subresource for Alert CR. */
export interface AlertStatus {
  state?: "Firing" | "Resolved" | "Silenced" | "Acknowledged";
  firedAt?: string;
  resolvedAt?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full Alert CustomResource. */
export interface AlertCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Alert';
  metadata: CrObjectMeta;
  spec: AlertSpec;
  status?: AlertStatus;
}

/** spec for Application CR (distributed-core.dev/v1alpha1). */
export interface ApplicationSpec {
  /** Human-readable description of this application. */
  description?: string;
  /** Deployment environment. */
  environment: "development" | "staging" | "production";
  /** Team or individual responsible for this application. */
  owner: string;
  /** Label selector for namespaces that belong to this application. */
  namespaceSelector?: {
    matchLabels?: Record<string, string>;
    matchExpressions?: Array<{
      key: string;
      operator: "In" | "NotIn" | "Exists" | "DoesNotExist";
      values?: Array<string>;
    }>;
  };
}

/** status subresource for Application CR. */
export interface ApplicationStatus {
  /** Operational phase of the application. */
  phase?: "Active" | "Degraded" | "Paused";
  /** Number of Workload CRs in this Application's namespaces. */
  workloadCount?: number;
  /** Number of ResourceClaim CRs in this Application's namespaces. */
  resourceClaimCount?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
    observedGeneration?: number;
  }>;
}

/** Full Application CustomResource. */
export interface ApplicationCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Application';
  metadata: CrObjectMeta;
  spec: ApplicationSpec;
  status?: ApplicationStatus;
}

/** spec for ChatRoom CR (platform.connorhoehn.dev/v1alpha1). */
export interface ChatRoomSpec {
  /** WS namespace path registered on the gateway (e.g. "chat:my-room"). */
  channel: string;
  /** event-catalog FeatureBundle ref (e.g. "chat@1.0.0"). */
  eventBundle: string;
  persistence?: {
    backend?: "ddb" | "redis" | "none";
    /** DDB table name. Defaults to chatroom-{namespace}-{name}. */
    tableName?: string;
    /** TTL retention in days. Enables DDB TTL when set. */
    retentionDays?: number;
    /** When true (default), backing DDB table is retained on CR deletion. */
    retainOnDelete?: boolean;
  };
  permissions: {
    publishers?: Array<string>;
    subscribers?: Array<string>;
  };
  moderation?: {
    maxMessageLength?: number;
    deleteRole?: string;
  };
}

/** status subresource for ChatRoom CR. */
export type ChatRoomStatus = Record<string, unknown>;

/** Full ChatRoom CustomResource. */
export interface ChatRoomCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'ChatRoom';
  metadata: CrObjectMeta;
  spec: ChatRoomSpec;
  status?: ChatRoomStatus;
}

/** spec for CollaborativeDocument CR (platform.connorhoehn.dev/v1alpha1). */
export interface CollaborativeDocumentSpec {
  /** WS namespace path registered on the gateway (e.g. "docs:my-doc"). */
  channel: string;
  /** event-catalog FeatureBundle ref (e.g. "crdt-document@1.0.0"). */
  eventBundle: string;
  snapshotStore: {
    backend: "ddb" | "s3";
    tableName?: string;
    bucketName?: string;
    checkpointIntervalMs?: number;
    retentionDays?: number;
    retainOnDelete?: boolean;
  };
  awareness?: {
    debounceMs?: number;
    heartbeatMs?: number;
  };
  permissions: {
    editors: Array<string>;
    viewers?: Array<string>;
  };
}

/** status subresource for CollaborativeDocument CR. */
export type CollaborativeDocumentStatus = Record<string, unknown>;

/** Full CollaborativeDocument CustomResource. */
export interface CollaborativeDocumentCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'CollaborativeDocument';
  metadata: CrObjectMeta;
  spec: CollaborativeDocumentSpec;
  status?: CollaborativeDocumentStatus;
}

/** spec for ConsumerGroup CR (distributed-core.dev/v1alpha1). */
export type ConsumerGroupSpec = Record<string, unknown>;

/** status subresource for ConsumerGroup CR. */
export type ConsumerGroupStatus = Record<string, unknown>;

/** Full ConsumerGroup CustomResource. */
export interface ConsumerGroupCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ConsumerGroup';
  metadata: CrObjectMeta;
  spec: ConsumerGroupSpec;
  status?: ConsumerGroupStatus;
}

/** spec for FileUploadEndpoint CR (platform.connorhoehn.dev/v1alpha1). */
export interface FileUploadEndpointSpec {
  /** Human-readable identifier for this upload endpoint. */
  name: string;
  /** event-catalog FeatureBundle ref (e.g. "file-upload@1.0.0"). */
  eventBundle: string;
  storage: {
    /** Storage backend type. */
    backend: "s3" | "mns";
    /** Bucket name. Defaults to fileupload-{namespace}-{name}. */
    bucketName?: string;
    /** AWS region or MNS region. */
    region?: string;
    /** Optional key prefix for all uploads. */
    pathPrefix?: string;
  };
  presignedUrl: {
    /** Presigned URL expiry in seconds. */
    expiresSec: number;
    /** Maximum upload size in bytes. */
    maxSizeBytes?: number;
    /** Allowed MIME types. */
    allowedContentTypes?: Array<string>;
  };
  scan?: {
    /** Whether to route uploads through virus scanning. */
    enabled: boolean;
    /** Bucket for quarantined files. */
    quarantineBucketName?: string;
  };
  permissions: {
    /** Roles that may request presigned upload URLs. */
    uploaders: Array<string>;
    /** Roles that may request presigned download URLs. */
    downloaders?: Array<string>;
  };
  persistence?: {
    /** When true (default), buckets are retained on CR deletion. */
    retainOnDelete?: boolean;
  };
}

/** status subresource for FileUploadEndpoint CR. */
export type FileUploadEndpointStatus = Record<string, unknown>;

/** Full FileUploadEndpoint CustomResource. */
export interface FileUploadEndpointCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'FileUploadEndpoint';
  metadata: CrObjectMeta;
  spec: FileUploadEndpointSpec;
  status?: FileUploadEndpointStatus;
}

/** spec for PresenceGroup CR (platform.connorhoehn.dev/v1alpha1). */
export interface PresenceGroupSpec {
  /** WS namespace path registered on the gateway (e.g. "presence:workspace"). */
  channel: string;
  /** event-catalog FeatureBundle ref (typically "presence@1.0.0"). */
  eventBundle: string;
  /** Heartbeat interval in milliseconds clients must send pings. */
  heartbeatInterval?: number;
  /** Milliseconds since last heartbeat before a member is marked stale. */
  staleTimeout?: number;
  /** Maximum concurrent presence members. */
  maxMembers?: number;
}

/** status subresource for PresenceGroup CR. */
export type PresenceGroupStatus = Record<string, unknown>;

/** Full PresenceGroup CustomResource. */
export interface PresenceGroupCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'PresenceGroup';
  metadata: CrObjectMeta;
  spec: PresenceGroupSpec;
  status?: PresenceGroupStatus;
}

/** spec for RealtimeChannel CR (platform.connorhoehn.dev/v1alpha1). */
export interface RealtimeChannelSpec {
  /** WS namespace path registered on the gateway (e.g. "chat:general"). */
  channelName: string;
  permissions?: {
    publishers?: Array<string>;
    subscribers?: Array<string>;
  };
  persistence?: {
    enabled?: boolean;
    backend?: "ddb" | "redis" | "none";
    /** DDB table name. Defaults to rtc-{namespace}-{name}. */
    tableName?: string;
    /** TTL retention in days. Enables DDB TTL when set. */
    retentionDays?: number;
    /** When true (default), backing DDB table is retained on CR deletion. */
    retainOnDelete?: boolean;
  };
  /** event-catalog FeatureBundle ref (e.g. "realtime@1.0.0"). */
  eventBundle: string;
  rateLimit?: {
    publishesPerSecond?: number;
  };
  metadata?: Record<string, unknown>;
}

/** status subresource for RealtimeChannel CR. */
export type RealtimeChannelStatus = Record<string, unknown>;

/** Full RealtimeChannel CustomResource. */
export interface RealtimeChannelCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'RealtimeChannel';
  metadata: CrObjectMeta;
  spec: RealtimeChannelSpec;
  status?: RealtimeChannelStatus;
}

/** spec for ResourceClaim CR (distributed-core.dev/v1alpha1). */
export type ResourceClaimSpec = Record<string, unknown>;

/** status subresource for ResourceClaim CR. */
export interface ResourceClaimStatus {
  /** Lifecycle phase: Pending, Provisioning, Ready, Failed, Terminating. */
  phase?: "Pending" | "Provisioning" | "Ready" | "Failed" | "Terminating" | "Unknown";
  /** Reference to the Secret containing connection details for the provisioned resource (URL, credentials, port, etc.). The Secret is owned by the operator and deleted when the ResourceClaim is deleted (unless reclaimPolicy=Retain on the ResourceClass). */
  connectionSecretRef?: {
    name?: string;
    namespace?: string;
  };
  /** Resolved endpoints for the provisioned resource. Provided for observability; consumers should read connection details from connectionSecretRef, not endpoints. */
  endpoints?: Array<Record<string, unknown>>;
  /** Last-observed resource utilisation metrics (provider-defined). */
  metrics?: Record<string, unknown>;
  observedGeneration?: number;
  message?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full ResourceClaim CustomResource. */
export interface ResourceClaimCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ResourceClaim';
  metadata: CrObjectMeta;
  spec: ResourceClaimSpec;
  status?: ResourceClaimStatus;
}

/** spec for ScalingPolicy CR (distributed-core.dev/v1alpha1). */
export interface ScalingPolicySpec {
  targetRef: {
    apiVersion?: string;
    kind: string;
    name: string;
    namespace?: string;
  };
  /** Minimum number of replicas. Default 1. */
  minReplicas?: number;
  /** Maximum number of replicas. */
  maxReplicas: number;
  /** Metrics to drive scaling decisions. */
  metrics?: Array<{
    type: "Resource" | "External" | "Object";
    resource?: Record<string, unknown>;
    external?: Record<string, unknown>;
    object?: Record<string, unknown>;
  }>;
  /** Scaling behavior configuration (mirrors HPA behavior). */
  behavior?: {
    scaleUp?: Record<string, unknown>;
    scaleDown?: Record<string, unknown>;
  };
}

/** status subresource for ScalingPolicy CR. */
export interface ScalingPolicyStatus {
  phase?: "Pending" | "Provisioning" | "Ready" | "Failed" | "Terminating";
  observedGeneration?: number;
  currentReplicas?: number;
  desiredReplicas?: number;
  hpaRef?: {
    name?: string;
  };
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full ScalingPolicy CustomResource. */
export interface ScalingPolicyCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ScalingPolicy';
  metadata: CrObjectMeta;
  spec: ScalingPolicySpec;
  status?: ScalingPolicyStatus;
}

/** spec for VideoHangout CR (platform.connorhoehn.dev/v1alpha1). */
export interface VideoHangoutSpec {
  /** Signaling channel registered on gateway (e.g. "video:my-room"). */
  channel: string;
  /** event-catalog FeatureBundle ref (e.g. "video-hangout@1.0.0"). */
  eventBundle: string;
  lvsConfig: {
    /** LVS REST API base URL. */
    baseUrl: string;
    /** LVS session type flavour. */
    sessionType: "hangout" | "call" | "stream";
    /** Maximum concurrent participants. */
    maxParticipants?: number;
    recording?: {
      /** Whether LVS should record the session. */
      enabled: boolean;
      /** S3 bucket for recording storage (LVS-managed). */
      s3Bucket?: string;
    };
  };
  permissions: {
    /** Role names that may initiate/control the session. */
    hosts: Array<string>;
    /** Role names that may join as participants. */
    participants: Array<string>;
    /** Role names that may watch in view-only mode. */
    viewers?: Array<string>;
  };
}

/** status subresource for VideoHangout CR. */
export type VideoHangoutStatus = Record<string, unknown>;

/** Full VideoHangout CustomResource. */
export interface VideoHangoutCr {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'VideoHangout';
  metadata: CrObjectMeta;
  spec: VideoHangoutSpec;
  status?: VideoHangoutStatus;
}

/** spec for Workload CR (distributed-core.dev/v1alpha1). */
export type WorkloadSpec = Record<string, unknown>;

/** status subresource for Workload CR. */
export type WorkloadStatus = Record<string, unknown>;

/** Full Workload CustomResource. */
export interface WorkloadCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Workload';
  metadata: CrObjectMeta;
  spec: WorkloadSpec;
  status?: WorkloadStatus;
}
