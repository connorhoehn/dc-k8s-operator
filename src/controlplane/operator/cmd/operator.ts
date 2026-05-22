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
import { RealtimeChannelController } from '../../../featurecontroller/k8s/realtimechannel/RealtimeChannelController.js';
import { ChatRoomController } from '../../../featurecontroller/k8s/chatroom/ChatRoomController.js';
import { PresenceGroupController } from '../../../featurecontroller/k8s/presencegroup/PresenceGroupController.js';
import { CollaborativeDocumentController } from '../../../featurecontroller/k8s/collaborativedocument/CollaborativeDocumentController.js';
import { AgenticPipelineController } from '../../../featurecontroller/k8s/agenticpipeline/AgenticPipelineController.js';
import { VideoHangoutController } from '../../../featurecontroller/k8s/videohangout/VideoHangoutController.js';
import { FileUploadEndpointController } from '../../../featurecontroller/k8s/fileuploadendpoint/FileUploadEndpointController.js';
import { BundleResolver } from '../../../featurecontroller/common/BundleResolver.js';
import { ControlPlaneClient } from '../../../featurecontroller/common/ControlPlaneClient.js';
import { InfraProvisioner } from '../../../featurecontroller/common/InfraProvisioner.js';
import { createDdbClient } from '../../../featurecontroller/common/ddb-client-factory.js';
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
  controlPlaneClient: ControlPlaneClient;
}

export interface FeatureControllerDeps {
  bundleResolver: BundleResolver;
  controlPlaneClient: ControlPlaneClient;
  infraProvisioner: InfraProvisioner;
}

/** Instantiates all operator controllers (workload + feature). Exported for unit testing. */
export function createControllers(
  applier: ObjectApplier,
  recorder: EventRecorder,
  emitter?: CrdMetricEmitter,
  featureDeps?: FeatureControllerDeps,
): Record<string, Controller> {
  const base: Record<string, Controller> = {
    workload:      new WorkloadController({ name: 'workload', applier, emitter }),
    application:   new ApplicationController({ name: 'application', applier }),
    scalingPolicy: new ScalingPolicyController({ name: 'scaling-policy', applier }),
    resourceClaim: new ResourceClaimController({ name: 'resource-claim', applier, recorder, emitter }),
  };

  if (featureDeps) {
    base.realtimeChannel = new RealtimeChannelController({
      name: 'realtime-channel',
      applier,
      bundleResolver: featureDeps.bundleResolver,
      controlPlaneClient: featureDeps.controlPlaneClient,
      infraProvisioner: featureDeps.infraProvisioner,
    });
    base.chatRoom = new ChatRoomController({
      name: 'chat-room',
      applier,
      bundleResolver: featureDeps.bundleResolver,
      controlPlaneClient: featureDeps.controlPlaneClient,
      infraProvisioner: featureDeps.infraProvisioner,
    });
    base.presenceGroup = new PresenceGroupController({
      name: 'presence-group',
      applier,
      controlPlaneClient: featureDeps.controlPlaneClient,
    });
    // Phase 3 controllers
    base.collaborativeDocument = new CollaborativeDocumentController({
      name: 'collaborative-document',
      applier,
      bundleResolver: featureDeps.bundleResolver,
      controlPlaneClient: featureDeps.controlPlaneClient,
      infraProvisioner: featureDeps.infraProvisioner,
    });
    base.agenticPipeline = new AgenticPipelineController({
      name: 'agentic-pipeline',
      applier,
      bundleResolver: featureDeps.bundleResolver,
      controlPlaneClient: featureDeps.controlPlaneClient,
      infraProvisioner: featureDeps.infraProvisioner,
    });
    base.videoHangout = new VideoHangoutController({
      name: 'video-hangout',
      applier,
      bundleResolver: featureDeps.bundleResolver,
      controlPlaneClient: featureDeps.controlPlaneClient,
    });
    base.fileUploadEndpoint = new FileUploadEndpointController({
      name: 'file-upload-endpoint',
      applier,
      bundleResolver: featureDeps.bundleResolver,
      controlPlaneClient: featureDeps.controlPlaneClient,
      infraProvisioner: featureDeps.infraProvisioner,
    });
  }

  return base;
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

  // Build feature controller dependencies (Phase 3: DC ControlPlaneChannel).
  // Falls back to ConfigMap if Redis is unreachable (Phase 1 safety net).
  // EVENT_CATALOG_URL defaults to in-cluster service name; override via env.
  const eventCatalogUrl = process.env.EVENT_CATALOG_URL ?? 'http://event-catalog:4000';
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const localNodeId = process.env.HOSTNAME ?? `operator-${Date.now()}`;
  const controlPlaneClient = new ControlPlaneClient({
    redisUrl,
    localNodeId,
    fallbackToConfigMap: true,
    applier,
    namespace: ns,
  });
  await controlPlaneClient.start();

  const featureDeps: FeatureControllerDeps = {
    bundleResolver: new BundleResolver({ eventCatalogBaseUrl: eventCatalogUrl }),
    controlPlaneClient,
    infraProvisioner: new InfraProvisioner({
      // Real DDB client: points at MNS/dynamodb-local in dev (DYNAMODB_ENDPOINT set),
      // uses IAM credential chain in prod (DYNAMODB_ENDPOINT unset).
      ddbClient: createDdbClient({
        endpoint: process.env['DYNAMODB_ENDPOINT'],
        region: process.env['AWS_REGION'],
      }),
      dryRun: process.env.INFRA_DRY_RUN === 'true',
    }),
  };

  const controllers = createControllers(applier, recorder, crdMetricEmitter, featureDeps);

  for (const ctrl of Object.values(controllers)) {
    mgr.add(ctrl);
  }

  // Wire event-driven reconciles: informers call controller.enqueue() on watch events.
  // Informers are started only after leader election succeeds so non-leaders stay idle.
  // Application is cluster-scoped (see crds/application.yaml); the rest are namespaced.
  const FEATURE_API_VERSION = 'platform.connorhoehn.dev/v1alpha1';
  const informers = [
    wireInformer(kc, controllers.workload,      'Workload',       ns),
    wireInformer(kc, controllers.application,   'Application',    ns, undefined, 'cluster'),
    wireInformer(kc, controllers.scalingPolicy, 'ScalingPolicy',  ns),
    wireInformer(kc, controllers.resourceClaim, 'ResourceClaim',  ns),
    // Feature CRD informers (platform.connorhoehn.dev/v1alpha1).
    ...(controllers.realtimeChannel
      ? [wireInformer(kc, controllers.realtimeChannel, 'RealtimeChannel', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
    ...(controllers.chatRoom
      ? [wireInformer(kc, controllers.chatRoom, 'ChatRoom', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
    ...(controllers.presenceGroup
      ? [wireInformer(kc, controllers.presenceGroup, 'PresenceGroup', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
    // Phase 3 controller informers.
    ...(controllers.collaborativeDocument
      ? [wireInformer(kc, controllers.collaborativeDocument, 'CollaborativeDocument', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
    ...(controllers.agenticPipeline
      ? [wireInformer(kc, controllers.agenticPipeline, 'AgenticPipeline', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
    ...(controllers.videoHangout
      ? [wireInformer(kc, controllers.videoHangout, 'VideoHangout', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
    ...(controllers.fileUploadEndpoint
      ? [wireInformer(kc, controllers.fileUploadEndpoint, 'FileUploadEndpoint', ns, undefined, 'namespaced',
          FEATURE_API_VERSION)]
      : []),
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

  return { manager: mgr, metricsServer, healthServer, controlPlaneClient };
}

export async function main(): Promise<void> {
  const config = loadConfig();
  console.log(JSON.stringify({ level: 'info', msg: 'operator starting', config }));

  const { manager: mgr, metricsServer, healthServer, controlPlaneClient } = await buildManager(config);
  await metricsServer.start();
  healthServer.start();

  // Graceful shutdown: stop control-plane channel after manager exits.
  try {
    await mgr.start();
  } finally {
    await controlPlaneClient.stop().catch(() => { /* best-effort */ });
  }

  await healthServer.stop();
  await metricsServer.stop();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
