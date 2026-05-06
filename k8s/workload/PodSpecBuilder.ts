// src/controlplane/k8s/workload/PodSpecBuilder.ts
//
// Pure function: converts WorkloadSpec → corev1.PodSpec shape (hub#1528).
// No side effects, fully testable without a k8s cluster.

import type { WorkloadSpec } from './types';
import { buildProbes } from './ProbeBuilder';

// ---------------------------------------------------------------------------
// Output types (mirrors corev1.PodSpec subset)
// ---------------------------------------------------------------------------

export interface K8sResourceRequirements {
  requests?: { cpu?: string; memory?: string };
  limits?: { cpu?: string; memory?: string };
}

export interface K8sEnvVar {
  name: string;
  value?: string;
  valueFrom?: {
    configMapKeyRef?: { name: string; key: string };
    secretKeyRef?: { name: string; key: string };
  };
}

export interface K8sEnvFromSource {
  configMapRef?: { name: string };
  secretRef?: { name: string };
  prefix?: string;
}

export interface K8sContainer {
  name: string;
  image: string;
  command?: string[];
  args?: string[];
  env?: K8sEnvVar[];
  envFrom?: K8sEnvFromSource[];
  resources: K8sResourceRequirements;
  terminationMessagePolicy: 'File' | 'FallbackToLogsOnError';
  // Probes injected by ProbeBuider (hub#1529)
  livenessProbe?: unknown;
  readinessProbe?: unknown;
  startupProbe?: unknown;
  // Security context injected by hub#1530
  securityContext?: unknown;
}

export interface K8sPodSpec {
  terminationGracePeriodSeconds: number;
  containers: K8sContainer[];
  // Security context injected by hub#1530
  securityContext?: unknown;
  restartPolicy: 'Always' | 'OnFailure' | 'Never';
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Converts a WorkloadSpec into a corev1.PodSpec-shaped object.
 * Called from WorkloadReconciler.buildPodTemplate; also directly by tests.
 */
export function buildPodSpec(workloadName: string, spec: WorkloadSpec): K8sPodSpec {
  return {
    terminationGracePeriodSeconds: spec.terminationGracePeriodSeconds ?? 30,
    restartPolicy: 'Always',
    containers: [buildContainer(workloadName, spec)],
  };
}

function buildContainer(name: string, spec: WorkloadSpec): K8sContainer {
  return {
    name,
    image: spec.image,
    ...(spec.command ? { command: spec.command } : {}),
    ...(spec.args ? { args: spec.args } : {}),
    env: (spec.env ?? []).map((e) => ({
      name: e.name,
      ...(e.value !== undefined ? { value: e.value } : {}),
      ...(e.valueFrom ? { valueFrom: e.valueFrom } : {}),
    })),
    envFrom: (spec.envFrom ?? []).map((ef) => ({
      ...(ef.configMapRef ? { configMapRef: ef.configMapRef } : {}),
      ...(ef.secretRef ? { secretRef: ef.secretRef } : {}),
      ...(ef.prefix ? { prefix: ef.prefix } : {}),
    })),
    resources: {
      requests: spec.resources?.requests,
      limits: spec.resources?.limits,
    },
    terminationMessagePolicy: 'FallbackToLogsOnError',
    ...buildProbes(spec.probes),
  };
}
