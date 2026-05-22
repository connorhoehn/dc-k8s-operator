# dc-k8s-operator

Kubernetes operator for distributed-core applications.

Provides CRD reconcilers (Workload, AlertRule, ScalingPolicy, Application,
Policy, Runbook, ResourceClaim) that translate declarative intent into
Pod/StatefulSet/Job manifests and orchestrate pod lifecycle, scaling, and
monitoring.

Depends on `distributed-core` as a peer. Does NOT ship distributed-core
primitives — it only manages DC applications running in Kubernetes.

## Status

**M4 COMPLETE (2026-05-22)** — All 7 feature CRDs (RealtimeChannel, ChatRoom,
PresenceGroup, CollaborativeDocument, AgenticPipeline, VideoHangout,
FileUploadEndpoint) ship with reconcilers + controllers + Helm + RBAC + finalizers
+ kind e2e + deployment smoke + validating webhook. 617 unit tests green.

Extracted from `distributed-core` on 2026-05-14 (history preserved via
`git subtree split` on six prefixes: `src/controlplane`, `src/operator`,
`crds`, `helm`, `deploy`, `k8s`).

## Layout

```
src/
  controlplane/      Reconcile controllers + K8s informers + workload/scaling/...
    k8s/             Per-CRD controllers (alerting, application, auth, metrics,
                     operator, policy, resources, runbook, scaling, webhooks, workload)
    operator/        Operator entry point (cmd/operator.ts), leader election, reconciler steps
    ui/              Static dashboard assets (HTML/CSS/JS) for the operator UI
    index.ts         Public barrel
  operator/          Operator-level infrastructure (metrics server, K8s event recorder)
crds/                CRD TypeScript type definitions (~12 groups)
helm/                Helm charts (3 charts):
                       distributed-core-operator  — operator binary + embedded CRDs
                       distributed-core-dashboard — control plane dashboard
                       distributed-core-app       — spin-off consumer app template
deploy/              Raw K8s deploy assets (RBAC, kustomize overlays, Grafana,
                     audit policies, netpol)
k8s/                 Raw K8s manifests (StatefulSet, Service, ConfigMap, observability)
Dockerfile.operator  Container image for the operator
scripts/             Build, CRD codegen, helm release, image build
```

## Build & Test

Sibling-repo layout assumed:

```
Projects/
  distributed-core/      # peer dependency, must build first
  dc-k8s-operator/       # this repo
```

```bash
# In distributed-core first:
cd ../distributed-core
npm install
npm run build

# Then here:
cd ../dc-k8s-operator
npm install
npm run build      # tsc -> dist/
npm test           # jest unit tests
```

## Bootstrap Config (operator → app contract)

The operator injects these env vars into Workload pods. The application is
responsible for reading them and instantiating its DC cluster.

### Node identity (from StatefulSet ordinal + pod name)

- `NODE_ID` — e.g. `my-cluster-0`
- `NODE_HOSTNAME` — e.g. `my-cluster-0.my-cluster.default.svc.cluster.local`
- `NODE_POD_INDEX` — StatefulSet ordinal
- `ZONE_NAME` — for multi-AZ topology

### Peer discovery (derived from headless Service)

- `SEED_ADDRESSES` — comma-separated `host:port` list
- `PEER_DISCOVERY_MODE` — `dns` | `static`

### Secrets (mounted by operator)

- `DC_CLUSTER_PASSWORD_PATH` — default `/etc/dcore-secrets/cluster-password`
- `DC_JWT_KEY_PATH` — default `/etc/dcore-secrets/jwt-private-key`
- `DC_TLS_CERT_PATH`, `DC_TLS_KEY_PATH`

### PubSub transport (injected by operator)

- `PUBSUB_TRANSPORT` — e.g. `redis`
- `PUBSUB_REDIS_ENDPOINT`

### Storage (optional)

- `STORAGE_BACKEND` — e.g. `dynamodb`
- `STORAGE_DYNAMODB_TABLE`, `STORAGE_DYNAMODB_REGION`
- `AWS_ROLE_ARN`

### Observability

- `METRICS_PORT` — default `8080` (app metrics); operator's own metrics on `DCORE_METRICS_PORT` (default `8081`)
- `DCORE_HEALTH_PORT` — operator health/readiness port (default `8082`)
- `LOG_LEVEL`

### Operator identity (read-only, for debugging)

- `OPERATOR_POD_NAME`
- `OPERATOR_NAMESPACE`
- `DCORE_LEADER_ELECT` — `1` enables leader election (default), `0` disables
- `DCORE_LEADER_ELECT_NAMESPACE` — default `dcore-system`

## Integration tests (optional)

Requires Docker + [kind](https://kind.sigs.k8s.io/) installed. The suite spins
up a throwaway cluster, installs the feature CRDs, runs reconciler tests
against them, and tears down on exit.

Seven e2e suites live under `test/integration/featurecontroller/`:

| Suite file | Kind / CRD | Tests | Phase |
|---|---|---|---|
| `realtimechannel-e2e.test.ts` | RealtimeChannel | 3 | 1 |
| `chatroom-e2e.test.ts` | ChatRoom + RealtimeChannel child | 5 | 2 |
| `presencegroup-e2e.test.ts` | PresenceGroup + RealtimeChannel child | 4 | 2 |
| `collaborativedocument-e2e.test.ts` | CollaborativeDocument + RealtimeChannel child + DDB/S3 snapshot | 6 | 3 |
| `agenticpipeline-e2e.test.ts` | AgenticPipeline + DDB/MQ audit + definition validation | 5 | 3 |
| `videohangout-e2e.test.ts` | VideoHangout + RealtimeChannel child + LVS health | 4 | 3 |
| `fileuploadendpoint-e2e.test.ts` | FileUploadEndpoint + S3 bucket + quarantine bucket | 5 | 3 |

```bash
# Requires Docker + kind installed
./scripts/test-integration-kind.sh
```

Tests are skipped by default (`npm test` is unaffected). To run against an
existing cluster, point `KUBECONFIG` at it:

```bash
KUBECONFIG=~/.kube/config npx jest test/integration/featurecontroller --maxWorkers=1
```

## Deployment smoke (M4 sign-off)

```bash
./scripts/test-deployment-smoke.sh
```

Validates: helm install everything + apply all 7 CRDs + reconcile to Ready.

The script spins up a throwaway kind cluster, runs `helm install
platform-feature-crds` + `helm install distributed-core-operator`, then
executes `test/integration/deployment/full-stack-deploy.test.ts`. The
cluster is deleted on exit (even on failure). Requires Docker, kind, kubectl,
helm, and node ≥ 20.

The test suite is skip-friendly: without `KUBECONFIG` + `CI_HAS_KIND` set,
all tests are skipped so `npm test` is unaffected.

## Open Items

- DC's `src/cli/commands/operator.ts` + `src/cli/commands/dashboard.ts`
  still reference operator code. They need to either move here as a new
  CLI entry point or be removed from DC.
- CRD versioning strategy (v1alpha1 → v1beta1 → v1) is TBD.
- WorkloadController vocabulary (`service` / `statefulService` / `cron` /
  `oneShot`) does not match the published `Workload` CRD enum
  (`kind: Deployment | StatefulSet`). Either align the CRD schema to the
  controller or the reverse. See `docs/workloads/workload-kind-mapping.md`.
- AlertRule / AnomalyRule run with stub metrics readers in `cmd/operator.ts`
  — wire a real Prometheus reader before exercising alerting end-to-end.
- `Manager.tryAcquire` swallows leader-election errors silently
  (`src/controlplane/k8s/operator/Manager.ts:170`). Add an error log.

## License

MIT. See LICENSE.
