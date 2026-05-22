// src/featurecontroller/k8s/agenticpipeline/types.ts
//
// TypeScript interfaces for the AgenticPipeline CRD.
// These mirror crds/agenticpipeline/types.ts but live under src/ so they are
// within the compiler rootDir. The plain types in crds/ are authoritative for
// the K8s API spec; these interfaces are used in reconciler and controller
// business logic.

export interface AgenticPipelineStep {
  id: string;
  type: 'llm' | 'tool-call' | 'approval' | 'webhook' | 'wait';
  config: Record<string, unknown>;
  onFailure?: 'retry' | 'fail' | 'skip';
  maxAttempts?: number;
}

export interface AgenticPipelineEdge {
  from: string;
  to: string;
  condition?: string;
}

export interface AgenticPipelineDefinition {
  steps: AgenticPipelineStep[];
  edges?: AgenticPipelineEdge[];
}

export interface AgenticPipelineTrigger {
  type: 'manual' | 'webhook' | 'cron' | 'event';
  config: Record<string, unknown>;
}

export interface AgenticPipelineApprovalPolicy {
  enabled: boolean;
  requiredRoles?: string[];
  timeoutMs?: number;
}

export interface AgenticPipelineAudit {
  destination: 'ddb' | 'mq' | 'none';
  tableName?: string;
  queueName?: string;
}

export interface AgenticPipelinePersistence {
  walFilePath?: string;
  /** When true (default), audit table / queue is retained on CR deletion. */
  retainOnDelete?: boolean;
}

export interface AgenticPipelineSpec {
  name: string;
  /** event-catalog FeatureBundle ref, e.g. "agentic-pipeline@1.0.0". */
  eventBundle: string;
  definition: AgenticPipelineDefinition;
  triggers: AgenticPipelineTrigger[];
  approvalPolicy?: AgenticPipelineApprovalPolicy;
  audit?: AgenticPipelineAudit;
  persistence?: AgenticPipelinePersistence;
}

export type AgenticPipelinePhase = 'Pending' | 'Provisioning' | 'Ready' | 'Failed';

export interface AgenticPipelineCondition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason?: string;
  message?: string;
  lastTransitionTime: string;
}

export interface AgenticPipelineResources {
  schemaFingerprint?: string;
  auditTable?: string;
  auditQueue?: string;
  walFilePath?: string;
}

export interface AgenticPipelineStatus {
  phase: AgenticPipelinePhase;
  conditions: AgenticPipelineCondition[];
  resources?: AgenticPipelineResources;
  lastPublishedVersion?: number;
}

/** Full CR shape as returned by applier.get(). */
export interface AgenticPipelineCR {
  apiVersion: 'platform.connorhoehn.dev/v1alpha1';
  kind: 'AgenticPipeline';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
    finalizers?: string[];
    deletionTimestamp?: string | null;
  };
  spec: AgenticPipelineSpec;
  status?: AgenticPipelineStatus;
}
