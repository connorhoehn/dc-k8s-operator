#!/usr/bin/env node
import * as fs from 'node:fs';
import { KubeConfig } from '@kubernetes/client-node';
import { KubeObjectApplier } from '../../k8s/operator/KubeObjectApplier.js';
import { Manager } from '../../k8s/operator/Manager.js';
import { EventRecorder } from '../../k8s/operator/EventRecorder.js';
import { WorkloadController } from '../../k8s/workload/WorkloadController.js';
import { ApplicationController } from '../../k8s/application/ApplicationController.js';
import { ScalingPolicyController } from '../../k8s/scaling/ScalingPolicyController.js';
import { ResourceClaimController } from '../../k8s/resources/ResourceClaimController.js';
import { Controller } from '../../k8s/operator/Controller.js';
import { wireInformer } from '../../k8s/operator/KubeInformer.js';
import { CrdMetricEmitter } from '../../k8s/metrics/CrdMetricEmitter.js';
import { OperatorMetricsServer } from '../../../operator/OperatorMetricsServer.js';
import { HealthServer } from '../HealthServer.js';
import type { ObjectApplier } from '../../k8s/workload/types.js';

export interface OperatorConfig {
  namespace: string;
  kubeconfig: string | undefined;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  leaderElection: boolean;
  leaderElectionNamespace: string;
  metricsPort: number;
  healthPort: number;
}

export function loadConfig(): OperatorConfig {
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

export interface ManagerBundle {
  manager: Manager;
  metricsServer: OperatorMetricsServer;
  healthServer: HealthServer;
}

/** Instantiates all 4 operator controllers. Exported for unit testing. */
export function createControllers(
  applier: ObjectApplier,
  recorder: EventRecorder,
  emitter?: CrdMetricEmitter,
): Record<string, Controller> {
  return {
    workload:      new WorkloadController({ name: 'workload', applier, emitter }),
    application:   new ApplicationController({ name: 'application', applier }),
    scalingPolicy: new ScalingPolicyController({ name: 'scaling-policy', applier }),
    resourceClaim: new ResourceClaimController({ name: 'resource-claim', applier, recorder, emitter }),
  };
}

export async function buildManager(config: OperatorConfig): Promise<ManagerBundle> {
  const kc = new KubeConfig();
  if (config.kubeconfig) {
    kc.loadFromFile(config.kubeconfig);
  } else {
    kc.loadFromCluster();
  }

  const applier = new KubeObjectApplier(kc);
  const recorder = new EventRecorder(applier, 'distributed-core-operator');

  const mgr = new Manager({
    applier,
    namespace: config.leaderElectionNamespace,
    leaderElection: config.leaderElection,
  });

  const ns = config.namespace;
  const metricsServer = new OperatorMetricsServer({ port: config.metricsPort });
  const crdMetricEmitter = new CrdMetricEmitter(metricsServer.getRegistry());
  const controllers = createControllers(applier, recorder, crdMetricEmitter);

  for (const ctrl of Object.values(controllers)) {
    mgr.add(ctrl);
  }

  // Wire event-driven reconciles: informers call controller.enqueue() on watch events.
  // Informers are started only after leader election succeeds so non-leaders stay idle.
  // Application is cluster-scoped (see crds/application.yaml); the rest are namespaced.
  const informers = [
    wireInformer(kc, controllers.workload,      'Workload',      ns),
    wireInformer(kc, controllers.application,   'Application',   ns, undefined, 'cluster'),
    wireInformer(kc, controllers.scalingPolicy, 'ScalingPolicy', ns),
    wireInformer(kc, controllers.resourceClaim, 'ResourceClaim', ns),
  ];

  for (const ctrl of Object.values(controllers)) {
    metricsServer.registerController(ctrl);
  }

  const healthServer = new HealthServer(config.healthPort);

  mgr.onLeader(() => {
    metricsServer.setLeader(true);
    healthServer.setReady(true);
    void Promise.all(informers.map((i) => i.start()));
  });

  return { manager: mgr, metricsServer, healthServer };
}

export async function main(): Promise<void> {
  const config = loadConfig();
  console.log(JSON.stringify({ level: 'info', msg: 'operator starting', config }));

  const { manager: mgr, metricsServer, healthServer } = await buildManager(config);
  await metricsServer.start();
  healthServer.start();
  await mgr.start();
  await healthServer.stop();
  await metricsServer.stop();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
