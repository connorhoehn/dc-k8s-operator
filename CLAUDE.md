# dc-k8s-operator — CLAUDE.md

Kubernetes operator for distributed-core applications. Reconciles CRDs into
Deployment/StatefulSet/Job/HPA objects and manages pod lifecycle, scaling,
and monitoring. Does NOT ship distributed-core primitives — it only manages
DC applications running in Kubernetes.

Extracted from `distributed-core` on 2026-05-14 (history preserved via
`git subtree split`).

## Build & test

```bash
# Peer dependency must be built first (sibling repo):
cd ../distributed-core && npm install && npm run build

# This repo:
npm install
npm run build          # tsc → dist/
npm test               # jest unit tests (no k8s cluster required)
npm run lint           # eslint
```

E2e/RBAC tests require a running cluster and are opt-in:
```bash
npm run test:e2e       # OPERATOR_E2E=1
npm run test:k8s-rbac
```

## Layout

```
src/
  controlplane/
    k8s/
      application/     Application controller (namespace + SA provisioning)
      auth/            TokenReviewer, SubjectAccessReviewer, NodeKeySecretManager
      metrics/         CrdMetricEmitter
      operator/        Controller base class, Manager, Workqueue, InformerFactory, Finalizers
      resources/       ResourceClaim controller + drain
      scaling/         ScalingPolicy controller + HpaBuilder, types
      webhooks/        ConversionWebhook
      workload/        WorkloadController + Deployment/StatefulSet/Job/CronJob generators, types
    operator/
      cmd/operator.ts  Binary entry point (4 active controllers: Workload, Application, ScalingPolicy, ResourceClaim)
      leaderElection.ts
    index.ts           Empty barrel (controllers imported directly by submodule)
  operator/
    OperatorMetricsServer.ts  Prometheus /metrics endpoint
    EventRecorder.ts
crds/                  CRD TypeScript type definitions (4 survivors: Workload, Application, ScalingPolicy, ResourceClaim)
helm/                  Five Helm charts (distributed-core, dc-app, dc-crds, dc-dashboard, dc-operator)
deploy/                Raw K8s assets (RBAC, kustomize overlays, Grafana, netpol)
k8s/                   Raw K8s manifests (StatefulSet, Service, ConfigMap, observability)
scripts/               CRD codegen, helm release, image build
```

## Key architectural patterns

### Controller base class
All reconcilers extend `Controller` (`src/controlplane/k8s/operator/Controller.ts`).
Subclasses implement one method: `reconcile(req: ReconcileRequest): Promise<ReconcileOutcome>`.
The base class owns the Workqueue, worker loop, exponential backoff on failure, and
optional Prometheus metrics via `distributed-core`'s `MetricsRegistry`.

### ObjectApplier interface
No controller imports `@kubernetes/client-node` directly. All K8s mutations go
through `ObjectApplier` (`apply`, `delete`, `get`). Production: wraps client-node.
Tests: `InMemoryObjectApplier`. This keeps unit tests cluster-free.

### Manager
`Manager` orchestrates controllers and leader election. Acquires a `coordination.k8s.io/v1`
Lease (`dcore-operator-leader`) and starts controllers only after becoming leader.
Renews every 10s; relinquishes and re-acquires on renewal failure.

### CRD API version
All custom resources use `apiVersion: distributed-core.dev/v1alpha1`.

### Workload kinds
`WorkloadSpec.kind` drives which generator is used (matches CRD enum):
- `Deployment` → Deployment (default)
- `StatefulSet` → StatefulSet
- `Job` → batch/v1.Job (run-to-completion)
- `CronJob` → batch/v1.CronJob (scheduled)

Note: the legacy `spec.stateful=true` flag still triggers StatefulSet for back-compat (deprecated).

### ScalingPolicy modes
- `manual` → patches `Workload.spec.replicas` directly
- `hpa` → creates/updates `autoscaling/v2.HorizontalPodAutoscaler`

## distributed-core dependency contract

- Peer dep, pinned via `github:connorhoehn/distributed-core#<tag>` in devDependencies.
- Current pin: `distributed-core-v0.34.0`.
- This repo consumes: `MetricsRegistry` (metrics integration in Controller).
- When distributed-core releases a new version the agent bumps the pin as a
  dedicated commit: `chore(dc-k8s-operator): bump distributed-core to vX.Y.Z`.
- Never import from deep subpaths that aren't in distributed-core's exports map.

## Bootstrap env vars (operator → app contract)

The operator injects into Workload pods:

| Var | Example |
|-----|---------|
| `NODE_ID` | `my-cluster-0` |
| `NODE_HOSTNAME` | `my-cluster-0.my-cluster.default.svc.cluster.local` |
| `NODE_POD_INDEX` | `0` |
| `ZONE_NAME` | `us-east-1a` |
| `SEED_ADDRESSES` | `host1:7000,host2:7000` |
| `PEER_DISCOVERY_MODE` | `dns` \| `static` |

## Operator runtime env vars

| Var | Default |
|-----|---------|
| `OPERATOR_NAMESPACE` | downward API file or `distributed-core` |
| `KUBECONFIG` | in-cluster |
| `LOG_LEVEL` | `info` |
| `LEADER_ELECTION` | `true` |
| `METRICS_PORT` | `8080` |
| `HEALTH_PORT` | `8081` |

## TypeScript config

- `"module": "node16"`, `"moduleResolution": "node16"` — `.js` extensions required on relative imports.
- `typescript ~5.6.3`, `eslint v9`.
- Golden snapshots live under `test/` — update with `npm test -- -u` after generator changes.
