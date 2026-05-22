// src/generated/crds/index.ts
// AUTO-GENERATED — do not edit by hand.
// Regenerate with: npx tsx scripts/gen-crd-types.ts
// Source of truth: helm/distributed-core-crds/templates/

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
