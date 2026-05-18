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

/** spec for AlertRule CR (distributed-core.dev/v1alpha1). */
export type AlertRuleSpec = Record<string, unknown>;

/** status subresource for AlertRule CR. */
export interface AlertRuleStatus {
  /** Timestamp of the most recent evaluation of this rule. */
  lastEvaluated?: string;
  /** Cumulative count of times this rule has transitioned to firing state since the object was created. */
  firingCount?: number;
  /** True when the rule is currently in firing state. */
  firing?: boolean;
  /** Time of the last firing→resolved or resolved→firing transition. */
  lastTransitionTime?: string;
  /** Human-readable summary of the current evaluation result. */
  message?: string;
  observedGeneration?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full AlertRule CustomResource. */
export interface AlertRuleCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'AlertRule';
  metadata: CrObjectMeta;
  spec: AlertRuleSpec;
  status?: AlertRuleStatus;
}

/** spec for AnomalyRule CR (distributed-core.dev/v1alpha1). */
export interface AnomalyRuleSpec {
  /** Selects the metric(s) to monitor for anomalies. */
  metricSelector: {
    /** Prometheus metric name or PromQL expression. */
    metric: string;
    /** Label matchers to narrow the metric set. */
    labels?: Record<string, string>;
  };
  /** Statistical algorithm used to detect anomalies: - zscore: number of standard deviations from mean (triggers when abs(z) > minZScore) - ewma: exponentially weighted moving average; detects level shifts - iqr: interquartile range; triggers when value is outside [Q1 - k*IQR, Q3 + k*IQR] */
  algorithm: "zscore" | "ewma" | "iqr";
  /** Lookback window for computing the baseline statistic, e.g. '10m', '1h'. */
  window: string;
  /** Z-score threshold for zscore algorithm. Ignored by ewma/iqr. */
  minZScore?: number;
  /** IQR fence multiplier (k) for iqr algorithm. Classic Tukey fence = 1.5. */
  iqrMultiplier?: number;
  severity?: "info" | "warning" | "critical";
  /** Human-readable summary propagated to fired Event. */
  summary?: string;
}

/** status subresource for AnomalyRule CR. */
export interface AnomalyRuleStatus {
  state?: "Inactive" | "Detecting" | "AnomalyDetected" | "Unknown";
  lastEvaluatedAt?: string;
  lastAnomalyAt?: string;
  observedGeneration?: number;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full AnomalyRule CustomResource. */
export interface AnomalyRuleCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'AnomalyRule';
  metadata: CrObjectMeta;
  spec: AnomalyRuleSpec;
  status?: AnomalyRuleStatus;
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
  /** Number of ClusterMember CRs in this Application's namespaces. */
  clusterMemberCount?: number;
  /** Number of AlertRule CRs in this Application's namespaces. */
  alertRuleCount?: number;
  /** Number of RunbookExecution CRs in this Application's namespaces. */
  runbookExecutionCount?: number;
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

/** spec for ClusterMember CR (distributed-core.dev/v1alpha1). */
export type ClusterMemberSpec = Record<string, unknown>;

/** status subresource for ClusterMember CR. */
export type ClusterMemberStatus = Record<string, unknown>;

/** Full ClusterMember CustomResource. */
export interface ClusterMemberCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ClusterMember';
  metadata: CrObjectMeta;
  spec: ClusterMemberSpec;
  status?: ClusterMemberStatus;
}

/** spec for Policy CR (distributed-core.dev/v1alpha1). */
export interface PolicySpec {
  /** Prometheus metric name or PromQL expression to evaluate. */
  metric: string;
  /** Comparison operator applied to the metric value vs threshold. */
  operator: ">" | ">=" | "<" | "<=" | "==" | "!=";
  /** Numeric threshold that triggers the policy action. */
  threshold: number;
  /** How long the condition must be true before the policy fires. Default: immediate. */
  duration?: string;
  /** Action to take when policy fires. Supported: scale-up, scale-down, restart, runbook/<name>. */
  action: string;
  /** Additional parameters for the action (e.g. replicas delta for scale). */
  actionParams?: Record<string, unknown>;
  /** Optional AlertRule that gates this policy (policy only fires when alert is Firing). */
  alertRuleRef?: {
    name?: string;
    namespace?: string;
  };
}

/** status subresource for Policy CR. */
export interface PolicyStatus {
  observedGeneration?: number;
  lastFiredAt?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full Policy CustomResource. */
export interface PolicyCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Policy';
  metadata: CrObjectMeta;
  spec: PolicySpec;
  status?: PolicyStatus;
}

/** spec for PolicyExecution CR (distributed-core.dev/v1alpha1). */
export interface PolicyExecutionSpec {
  /** Reference to the Policy that fired. */
  policyRef: {
    name: string;
    namespace?: string;
  };
  /** Event that triggered execution: metric name, alert reason, or manual. */
  trigger: string;
  /** Metric value at time of firing. */
  metricValue?: number;
  /** Threshold value from the Policy spec at time of firing. */
  threshold?: number;
  /** Action taken as recorded at execution time. */
  action?: string;
  /** Arbitrary key-value context captured when the policy fired. */
  context?: Record<string, unknown>;
}

/** status subresource for PolicyExecution CR. */
export interface PolicyExecutionStatus {
  phase?: "Pending" | "Running" | "Succeeded" | "Failed";
  startTime?: string;
  completionTime?: string;
  message?: string;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
}

/** Full PolicyExecution CustomResource. */
export interface PolicyExecutionCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'PolicyExecution';
  metadata: CrObjectMeta;
  spec: PolicyExecutionSpec;
  status?: PolicyExecutionStatus;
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

/** spec for ResourceClass CR (distributed-core.dev/v1alpha1). */
export type ResourceClassSpec = Record<string, unknown>;

/** Full ResourceClass CustomResource. */
export interface ResourceClassCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ResourceClass';
  metadata: CrObjectMeta;
  spec: ResourceClassSpec;
}

/** spec for Runbook CR (distributed-core.dev/v1alpha1). */
export interface RunbookSpec {
  description?: string;
  /** Execution timeout in seconds. */
  timeoutSeconds?: number;
  parameters?: Array<{
    name: string;
    description?: string;
    type?: "string" | "integer" | "boolean";
    default?: Record<string, unknown>;
    required?: boolean;
  }>;
  steps: Array<{
    type: "Wait" | "Scale" | "HTTP" | "Kubectl" | "Conditional";
    name: string;
    description?: string;
    durationSeconds?: number;
    targetRef?: {
      kind: string;
      name: string;
      namespace?: string;
    };
    replicas?: number;
    url?: string;
    method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
    headers?: Record<string, string>;
    body?: string;
    expectedStatusCode?: number;
    command?: string;
    namespace?: string;
    serviceAccountRef?: string;
    condition?: string;
    ifTrue?: Array<string>;
    ifFalse?: Array<string>;
  }>;
}

/** status subresource for Runbook CR. */
export interface RunbookStatus {
  observedGeneration?: number;
  conditions?: Array<Record<string, unknown>>;
}

/** Full Runbook CustomResource. */
export interface RunbookCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Runbook';
  metadata: CrObjectMeta;
  spec: RunbookSpec;
  status?: RunbookStatus;
}

/** spec for RunbookExecution CR (distributed-core.dev/v1alpha1). */
export type RunbookExecutionSpec = Record<string, unknown>;

/** status subresource for RunbookExecution CR. */
export interface RunbookExecutionStatus {
  /** Current phase of this execution. Pending  → accepted, waiting for the first step Job to start. Running  → at least one step Job is active. Succeeded → all steps completed successfully. Failed   → a step failed and onFailure=abort (or fatal error). TimedOut → spec.timeoutSeconds elapsed before completion. Cancelled → spec.cancelRequested=true was processed. */
  phase?: "Pending" | "Running" | "Succeeded" | "Failed" | "TimedOut" | "Cancelled";
  /** When the first step Job was created. */
  startedAt?: string;
  /** When the execution reached a terminal phase. */
  completedAt?: string;
  /** Name of the currently-executing step. */
  currentStep?: string;
  /** Zero-based index of the currently executing step. */
  currentStepIndex?: number;
  /** Human-readable summary of the most recent controller action. */
  message?: string;
  /** Results from completed steps, in order. */
  stepResults?: Array<{
    stepName: string;
    phase: "Pending" | "Running" | "Succeeded" | "Failed" | "Skipped";
    startedAt?: string;
    completedAt?: string;
    output?: string;
    error?: string;
  }>;
  conditions?: Array<{
    type: string;
    status: true | false | "Unknown";
    reason: string;
    message: string;
    lastTransitionTime: string;
  }>;
  observedGeneration?: number;
}

/** Full RunbookExecution CustomResource. */
export interface RunbookExecutionCr {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'RunbookExecution';
  metadata: CrObjectMeta;
  spec: RunbookExecutionSpec;
  status?: RunbookExecutionStatus;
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
