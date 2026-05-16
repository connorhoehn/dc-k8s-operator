#!/usr/bin/env node
import * as fs from 'node:fs';
import { KubeConfig } from '@kubernetes/client-node';
import { KubeObjectApplier } from '../../k8s/operator/KubeObjectApplier.js';
import { Manager } from '../../k8s/operator/Manager.js';
import { EventRecorder } from '../../k8s/operator/EventRecorder.js';
import { WorkloadController } from '../../k8s/workload/WorkloadController.js';
import { ApplicationController } from '../../k8s/application/ApplicationController.js';
import { AlertRuleController } from '../../k8s/alerting/AlertRuleController.js';
import type { MetricsReader } from '../../k8s/alerting/AlertRuleController.js';
import { AnomalyRuleController } from '../../k8s/alerting/AnomalyRuleController.js';
import type { MetricsSeries } from '../../k8s/alerting/AnomalyRuleController.js';
import { PolicyCache, PolicyController } from '../../k8s/policy/PolicyController.js';
import { PolicyExecutionController } from '../../k8s/policy/PolicyExecutionController.js';
import { RunbookIndex, RunbookController } from '../../k8s/runbook/RunbookController.js';
import { RunbookExecutionController } from '../../k8s/runbook/RunbookExecutionController.js';
import { ScalingPolicyController } from '../../k8s/scaling/ScalingPolicyController.js';

export interface OperatorConfig {
  namespace: string;
  kubeconfig: string | undefined;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  leaderElection: boolean;
  leaderElectionNamespace: string;
  metricsPort: number;
  healthPort: number;
}

function loadConfig(): OperatorConfig {
  const namespace =
    process.env.OPERATOR_NAMESPACE ??
    readDownwardApiFile('/var/run/secrets/kubernetes.io/serviceaccount/namespace') ??
    'distributed-core';

  return {
    namespace,
    kubeconfig: process.env.KUBECONFIG,
    logLevel: (process.env.LOG_LEVEL as OperatorConfig['logLevel']) ?? 'info',
    leaderElection: process.env.LEADER_ELECTION !== 'false',
    leaderElectionNamespace: process.env.LEADER_ELECTION_NAMESPACE ?? namespace,
    metricsPort: Number(process.env.METRICS_PORT ?? 8080),
    healthPort: Number(process.env.HEALTH_PORT ?? 8081),
  };
}

function readDownwardApiFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return undefined;
  }
}

// Stub adapters — real implementations require a Prometheus scrape endpoint.
// AlertRuleController and AnomalyRuleController handle undefined/[] gracefully
// (rules stay in Pending/Unknown state until metrics are available).
const noopMetricsReader: MetricsReader = { getValue: () => undefined };
const noopMetricsSeries: MetricsSeries = { getValue: () => undefined, getSeries: () => [] };

export async function buildManager(config: OperatorConfig): Promise<Manager> {
  const kc = new KubeConfig();
  if (config.kubeconfig) {
    kc.loadFromFile(config.kubeconfig);
  } else {
    kc.loadFromCluster();
  }

  const applier = new KubeObjectApplier(kc);
  const recorder = new EventRecorder(applier, 'distributed-core-operator');
  const policyCache = new PolicyCache();
  const runbookIndex = new RunbookIndex();

  const mgr = new Manager({
    applier,
    namespace: config.leaderElectionNamespace,
    leaderElection: config.leaderElection,
  });

  mgr.add(new WorkloadController({ name: 'workload', applier }));
  mgr.add(new ApplicationController({ name: 'application', applier }));
  mgr.add(new AlertRuleController({ name: 'alert-rule', applier, metricsReader: noopMetricsReader, recorder }));
  mgr.add(new AnomalyRuleController({ name: 'anomaly-rule', applier, series: noopMetricsSeries, recorder }));
  mgr.add(new PolicyController({ name: 'policy', applier }, policyCache));
  mgr.add(new PolicyExecutionController({ name: 'policy-execution', applier }, policyCache));
  mgr.add(new RunbookController({ name: 'runbook', applier }, runbookIndex));
  mgr.add(new RunbookExecutionController({ name: 'runbook-execution', applier, index: runbookIndex, recorder }));
  mgr.add(new ScalingPolicyController({ name: 'scaling-policy', applier }));

  return mgr;
}

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(JSON.stringify({ level: 'info', msg: 'operator starting', config }));

  const mgr = await buildManager(config);
  await mgr.start();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
