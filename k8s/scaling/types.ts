import type { ObjectMeta, OwnerReference, Condition } from '../workload/types';

// ── ScalingPolicy CR ─────────────────────────────────────────────────────────

export interface MetricResourceTarget {
  type: 'Utilization' | 'AverageValue' | 'Value';
  averageUtilization?: number;
  averageValue?: string;
  value?: string;
}

export interface ResourceMetricSource {
  name: 'cpu' | 'memory';
  target: MetricResourceTarget;
}

export interface MetricSpec {
  type: 'Resource' | 'Pods' | 'Object' | 'External';
  resource?: ResourceMetricSource;
}

export interface ScalingPolicyBehavior {
  type: 'Percent' | 'Pods';
  value: number;
  periodSeconds: number;
}

export interface ScalingDirection {
  stabilizationWindowSeconds?: number;
  policies?: ScalingPolicyBehavior[];
  selectPolicy?: 'Max' | 'Min' | 'Disabled';
}

export interface ScalingPolicySpec {
  workload: string;
  minReplicas?: number;
  maxReplicas: number;
  metrics?: MetricSpec[];
  scaleUp?: ScalingDirection;
  scaleDown?: ScalingDirection;
}

export interface ScalingPolicyStatus {
  observedGeneration?: number;
  hpaName?: string;
  conditions?: Condition[];
}

export interface ScalingPolicy {
  apiVersion: 'core.distributed.dev/v1alpha1';
  kind: 'ScalingPolicy';
  metadata: ObjectMeta;
  spec: ScalingPolicySpec;
  status?: ScalingPolicyStatus;
}

// ── autoscaling/v2 HPA types (minimal — sufficient to emit) ─────────────────

export interface HpaMetricResourceTarget {
  type: 'Utilization' | 'AverageValue' | 'Value';
  averageUtilization?: number;
  averageValue?: string;
  value?: string;
}

export interface HpaResourceMetricSource {
  name: string;
  target: HpaMetricResourceTarget;
}

export interface HpaMetricSpec {
  type: 'Resource' | 'Pods' | 'Object' | 'External';
  resource?: HpaResourceMetricSource;
}

export interface HpaScalingPolicy {
  type: 'Percent' | 'Pods';
  value: number;
  periodSeconds: number;
}

export interface HpaScalingRules {
  stabilizationWindowSeconds?: number;
  policies?: HpaScalingPolicy[];
  selectPolicy?: 'Max' | 'Min' | 'Disabled';
}

export interface HpaBehavior {
  scaleUp?: HpaScalingRules;
  scaleDown?: HpaScalingRules;
}

export interface HpaSpec {
  scaleTargetRef: {
    apiVersion: string;
    kind: string;
    name: string;
  };
  minReplicas?: number;
  maxReplicas: number;
  metrics?: HpaMetricSpec[];
  behavior?: HpaBehavior;
}

export interface K8sHpa {
  apiVersion: 'autoscaling/v2';
  kind: 'HorizontalPodAutoscaler';
  metadata: ObjectMeta & { ownerReferences?: OwnerReference[] };
  spec: HpaSpec;
}

