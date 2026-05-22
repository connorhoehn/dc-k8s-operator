// crds/agenticpipeline/types.ts
//
// Type definitions for the AgenticPipeline CRD.
// API group: platform.connorhoehn.dev/v1alpha1
//
// AgenticPipeline declares a durable agentic workflow with steps, edges,
// triggers, approval policy, and audit destination. The operator publishes
// the definition via ControlPlaneChannel to the topic
// "feature.agentic-pipeline.definitions"; platform-api subscribes and stores
// it in its DefinitionsRepository for in-process execution via DC PipelineModule.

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

/** Full CR shape as fetched from K8s (looser typing for applier.get results). */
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
