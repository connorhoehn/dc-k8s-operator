// ResourceClaimController — reconciles ResourceClaim CRs into real K8s objects.
//
// Replaces MockResourceProvider from the API path. Each ResourceClaim type
// maps to a concrete K8s object graph:
//
//   redis    → StatefulSet (1 replica, redis:7-alpine) + ClusterIP Service
//   postgres → StatefulSet (1 replica, postgres:16-alpine) + ClusterIP Service
//   sqs      → StatefulSet (1 replica, dcore/sqs-compat:latest) + ClusterIP Service
//   kafka    → StatefulSet (1 replica, bitnami/kafka:3) + ClusterIP Service + ConfigMap
//
// All provisioned objects carry ownerReferences pointing at the ResourceClaim so
// garbage collection is automatic on CR deletion.
//
// Connection strings are written back to ResourceClaim.status.connectionString
// so consumers can read them without knowing the Service name.

import { Controller, ControllerOptions, ReconcileRequest, ReconcileOutcome } from '../operator/Controller';
import { EventRecorder } from '../operator/EventRecorder';
import { CrdMetricEmitter } from '../metrics/CrdMetricEmitter';
import { isDeletionPending } from '../operator/Finalizers';
import { handleDrain } from './ResourceClaimDrain';
import type { K8sObject, OwnerReference } from '../workload/types';

const RESOURCE_CLAIM_API_VERSION = 'distributed-core.dev/v1alpha1';

export type ResourceClaimType = 'redis' | 'sqs' | 'postgres' | 'kafka';
export type ResourceClaimPhase = 'Pending' | 'Bound' | 'Lost' | 'Released';

export interface ResourceClaim {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'ResourceClaim';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    annotations?: Record<string, string>;
  };
  spec: {
    workload: string;
    type: ResourceClaimType;
    tier?: string;
  };
  status?: {
    phase?: ResourceClaimPhase;
    connectionString?: string;
    conditions?: unknown[];
  };
}

export type ResourceClaimControllerOptions = Omit<ControllerOptions, 'apiVersion' | 'kind'> & {
  recorder: EventRecorder;
  emitter?: CrdMetricEmitter;
};

export class ResourceClaimController extends Controller {
  private readonly recorder: EventRecorder;
  private readonly emitter?: CrdMetricEmitter;

  constructor(opts: ResourceClaimControllerOptions) {
    super({ ...opts, apiVersion: RESOURCE_CLAIM_API_VERSION, kind: 'ResourceClaim' });
    this.recorder = opts.recorder;
    this.emitter = opts.emitter;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const claim = await this.applier.get(
      RESOURCE_CLAIM_API_VERSION, 'ResourceClaim', req.namespace, req.name,
    ) as ResourceClaim | null;
    if (!claim) {
      this.emitter?.clearResourceClaim(req.name, req.namespace);
      return { reason: `${req.namespace}/${req.name}: not found (likely deleted)` };
    }

    const { name, namespace, uid } = claim.metadata;
    const key = `${namespace}/${name}`;

    const drain = await handleDrain(this.applier, this.recorder, claim as K8sObject & { spec?: { consumers?: Array<{ name: string; namespace?: string }> } });
    if (drain.blocked) {
      this.emitter?.onResourceClaim({ name, namespace, phase: 'Released' });
      return { requeueAfterMs: 5_000, reason: `${key}: drain pending — waiting for consumers: ${drain.consumers.join(', ')}` };
    }
    if (isDeletionPending(claim as K8sObject)) {
      this.emitter?.onResourceClaim({ name, namespace, phase: 'Released' });
      return { reason: `${key}: finalizer removed, deletion proceeding` };
    }

    if (claim.metadata.annotations?.['distributed-core.dev/delete-requested'] === 'true') {
      this.emitter?.onResourceClaim({ name, namespace, phase: 'Released' });
      return { reason: `${key}: delete-requested` };
    }

    try {
      const ownerRef = uid
        ? [{ apiVersion: RESOURCE_CLAIM_API_VERSION, kind: 'ResourceClaim', name, uid, controller: true, blockOwnerDeletion: true }]
        : [];

      await this.provision(claim, namespace, ownerRef);
      await this.patchStatus(claim, 'Bound', this.connectionString(claim, namespace), 'True', 'Provisioned', `${claim.spec.type} provisioned`);
      this.emitter?.onResourceClaim({ name, namespace, phase: 'Bound' });
      return { reason: `${key}: provisioned ${claim.spec.type}` };
    } catch (err) {
      const msg = (err as Error).message;
      await this.patchStatus(claim, 'Pending', undefined, 'False', 'ProvisionFailed', msg);
      this.emitter?.onResourceClaim({ name, namespace, phase: 'Pending' });
      return { requeueAfterMs: 15_000, reason: `${key}: provision failed — ${msg}` };
    }
  }

  private async provision(
    claim: ResourceClaim,
    namespace: string,
    ownerRefs: OwnerReference[],
  ): Promise<void> {
    const { name, type } = { name: claim.metadata.name, type: claim.spec.type };

    switch (type) {
      case 'redis':    return this.provisionRedis(name, namespace, ownerRefs);
      case 'postgres': return this.provisionPostgres(name, namespace, ownerRefs);
      case 'sqs':      return this.provisionSqs(name, namespace, ownerRefs);
      case 'kafka':    return this.provisionKafka(name, namespace, ownerRefs);
      default: {
        const _exhaustive: never = type;
        throw new Error(`Unknown ResourceClaim type: ${String(_exhaustive)}`);
      }
    }
  }

  // ── Redis ────────────────────────────────────────────────────────────────────

  private async provisionRedis(name: string, namespace: string, ownerRefs: OwnerReference[]): Promise<void> {
    const svcName = `${name}-redis`;
    await this.applier.apply(redisStatefulSet(name, namespace, ownerRefs));
    await this.applier.apply(headlessService(svcName, namespace, `${name}-redis`, 6379, ownerRefs));
  }

  // ── PostgreSQL ───────────────────────────────────────────────────────────────

  private async provisionPostgres(name: string, namespace: string, ownerRefs: OwnerReference[]): Promise<void> {
    const svcName = `${name}-postgres`;
    await this.applier.apply(postgresStatefulSet(name, namespace, ownerRefs));
    await this.applier.apply(headlessService(svcName, namespace, `${name}-postgres`, 5432, ownerRefs));
  }

  // ── SQS-compat ───────────────────────────────────────────────────────────────

  private async provisionSqs(name: string, namespace: string, ownerRefs: OwnerReference[]): Promise<void> {
    const svcName = `${name}-sqs`;
    await this.applier.apply(sqsStatefulSet(name, namespace, ownerRefs));
    await this.applier.apply(headlessService(svcName, namespace, `${name}-sqs`, 9324, ownerRefs));
  }

  // ── Kafka ────────────────────────────────────────────────────────────────────

  private async provisionKafka(name: string, namespace: string, ownerRefs: OwnerReference[]): Promise<void> {
    const svcName = `${name}-kafka`;
    await this.applier.apply(kafkaConfigMap(name, namespace, ownerRefs));
    await this.applier.apply(kafkaStatefulSet(name, namespace, ownerRefs));
    await this.applier.apply(headlessService(svcName, namespace, `${name}-kafka`, 9092, ownerRefs));
  }

  // ── Status patching ──────────────────────────────────────────────────────────

  private async patchStatus(
    claim: ResourceClaim,
    phase: ResourceClaimPhase,
    connectionString: string | undefined,
    readyStatus: 'True' | 'False',
    readyReason: string,
    readyMessage: string,
  ): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: 'distributed-core.dev/v1alpha1',
        kind: 'ResourceClaim',
        metadata: { name: claim.metadata.name, namespace: claim.metadata.namespace },
        status: {
          phase,
          connectionString,
          observedGeneration: claim.metadata.generation,
          conditions: [{
            type: 'Ready',
            status: readyStatus,
            reason: readyReason,
            message: readyMessage,
            lastTransitionTime: new Date().toISOString(),
          }],
        },
      } as K8sObject);
    } catch (err) {
      console.error('[ResourceClaimController] patchStatus failed', err);
    }
  }

  private connectionString(claim: ResourceClaim, namespace: string): string {
    const { name, type } = { name: claim.metadata.name, type: claim.spec.type };
    switch (type) {
      case 'redis':    return `redis://${name}-redis.${namespace}.svc.cluster.local:6379`;
      case 'postgres': return `postgresql://postgres@${name}-postgres.${namespace}.svc.cluster.local:5432/${name}`;
      case 'sqs':      return `http://${name}-sqs.${namespace}.svc.cluster.local:9324`;
      case 'kafka':    return `${name}-kafka.${namespace}.svc.cluster.local:9092`;
      default:         return '';
    }
  }
}

// ── Object generators ─────────────────────────────────────────────────────────

function baseLabels(appName: string, component: string): Record<string, string> {
  return {
    'app.kubernetes.io/name': appName,
    'app.kubernetes.io/component': component,
    'app.kubernetes.io/managed-by': 'distributed-core-operator',
  };
}

function headlessService(
  name: string,
  namespace: string,
  selector: string,
  port: number,
  ownerRefs: OwnerReference[],
): K8sObject {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name,
      namespace,
      labels: baseLabels(name, 'service'),
      ownerReferences: ownerRefs,
    },
    spec: {
      clusterIP: 'None',
      selector: { 'app.kubernetes.io/name': selector },
      ports: [{ name: 'client', port, targetPort: port, protocol: 'TCP' }],
    },
  };
}

function redisStatefulSet(name: string, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
  const appName = `${name}-redis`;
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: appName, namespace, labels: baseLabels(appName, 'redis'), ownerReferences: ownerRefs },
    spec: {
      replicas: 1,
      serviceName: appName,
      selector: { matchLabels: { 'app.kubernetes.io/name': appName } },
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': appName } },
        spec: {
          containers: [{
            name: 'redis',
            image: 'redis:7-alpine',
            ports: [{ name: 'redis', containerPort: 6379 }],
            resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '256Mi' } },
            volumeMounts: [{ name: 'data', mountPath: '/data' }],
          }],
        },
      },
      volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } }],
    },
  };
}

function postgresStatefulSet(name: string, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
  const appName = `${name}-postgres`;
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: appName, namespace, labels: baseLabels(appName, 'postgres'), ownerReferences: ownerRefs },
    spec: {
      replicas: 1,
      serviceName: appName,
      selector: { matchLabels: { 'app.kubernetes.io/name': appName } },
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': appName } },
        spec: {
          containers: [{
            name: 'postgres',
            image: 'postgres:16-alpine',
            ports: [{ name: 'postgres', containerPort: 5432 }],
            env: [
              { name: 'POSTGRES_DB', value: name },
              { name: 'POSTGRES_HOST_AUTH_METHOD', value: 'trust' },
              { name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' },
            ],
            resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { memory: '512Mi' } },
            volumeMounts: [{ name: 'data', mountPath: '/var/lib/postgresql/data' }],
          }],
        },
      },
      volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '2Gi' } } } }],
    },
  };
}

function sqsStatefulSet(name: string, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
  const appName = `${name}-sqs`;
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: appName, namespace, labels: baseLabels(appName, 'sqs'), ownerReferences: ownerRefs },
    spec: {
      replicas: 1,
      serviceName: appName,
      selector: { matchLabels: { 'app.kubernetes.io/name': appName } },
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': appName } },
        spec: {
          containers: [{
            name: 'sqs',
            image: 'softwaremill/elasticmq-native:latest',
            ports: [{ name: 'http', containerPort: 9324 }, { name: 'ui', containerPort: 9325 }],
            resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '256Mi' } },
          }],
        },
      },
    },
  };
}

function kafkaConfigMap(name: string, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
  const appName = `${name}-kafka`;
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: `${appName}-config`, namespace, labels: baseLabels(appName, 'kafka'), ownerReferences: ownerRefs },
    data: {
      'KAFKA_ENABLE_KRAFT': 'yes',
      'KAFKA_CFG_PROCESS_ROLES': 'controller,broker',
      'KAFKA_CFG_LISTENERS': 'PLAINTEXT://:9092,CONTROLLER://:9093',
      'KAFKA_CFG_LISTENER_SECURITY_PROTOCOL_MAP': 'PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT',
      'KAFKA_CFG_CONTROLLER_LISTENER_NAMES': 'CONTROLLER',
      'KAFKA_CFG_NODE_ID': '0',
      'KAFKA_CFG_CONTROLLER_QUORUM_VOTERS': `0@${appName}-0.${appName}.${namespace}.svc.cluster.local:9093`,
    },
  } as unknown as K8sObject;
}

function kafkaStatefulSet(name: string, namespace: string, ownerRefs: OwnerReference[]): K8sObject {
  const appName = `${name}-kafka`;
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name: appName, namespace, labels: baseLabels(appName, 'kafka'), ownerReferences: ownerRefs },
    spec: {
      replicas: 1,
      serviceName: appName,
      selector: { matchLabels: { 'app.kubernetes.io/name': appName } },
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': appName } },
        spec: {
          containers: [{
            name: 'kafka',
            image: 'bitnami/kafka:3',
            ports: [{ name: 'kafka', containerPort: 9092 }],
            envFrom: [{ configMapRef: { name: `${appName}-config` } }],
            resources: { requests: { cpu: '200m', memory: '256Mi' }, limits: { memory: '1Gi' } },
            volumeMounts: [{ name: 'data', mountPath: '/bitnami/kafka' }],
          }],
        },
      },
      volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '5Gi' } } } }],
    },
  };
}
