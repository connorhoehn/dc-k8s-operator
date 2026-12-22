# How the operator is put together

The entry point is `src/controlplane/operator/cmd/operator.ts`. It loads the configuration
([configuration.md](configuration.md)), builds eleven controllers and hands them to a `Manager`.

Two API groups are reconciled:

- `distributed-core.dev/v1alpha1`: `Workload`, `Application`, `ScalingPolicy`, `ResourceClaim`. Watched only in the
  operator's own namespace. The CRDs ship in the `helm/distributed-core-operator` chart.
- `platform.connorhoehn.dev/v1alpha1`: `RealtimeChannel`, `ChatRoom`, `PresenceGroup`, `CollaborativeDocument`,
  `AgenticPipeline`, `VideoHangout`, `FileUploadEndpoint`. Watched in every namespace unless `WATCH_NAMESPACES` says
  otherwise. The CRDs ship in the `helm/platform-feature-crds` chart; the design is in
  [feature-crds-design.md](feature-crds-design.md).

## Controller

Every controller extends `Controller` (`src/controlplane/k8s/operator/Controller.ts`) and implements one method,
`reconcile(req): Promise<ReconcileOutcome>`. The base class owns the work queue, the worker loop, exponential backoff
after a failure, and metrics through distributed-core's `MetricsRegistry`.

## ObjectApplier

Controllers do not import `@kubernetes/client-node`. They change the cluster through the `ObjectApplier` interface
(`apply`, `delete`, `get`). Production uses `KubeObjectApplier`; unit tests use an in-memory one, so they need no cluster.

## Manager and leader election

`Manager` takes a `coordination.k8s.io/v1` Lease named `dcore-operator-leader` and starts the controllers and watches
only once it holds it. It renews every 10 seconds, and gives the lease up and tries again when a renewal fails. A
replica that is not the leader does not report ready.

## Workload kinds

`spec.kind` picks what a `Workload` becomes: `Deployment` (the default), `StatefulSet`, `Job` or `CronJob`. The older
`spec.stateful: true` still gives a StatefulSet. Containers always run as non-root with a read-only root filesystem and
no capabilities. Unless `spec.probes` overrides them, the probes expect the application to answer `GET /healthz` on port 8080.
The field-by-field mapping is in [workloads/workload-kind-mapping.md](workloads/workload-kind-mapping.md).

## ScalingPolicy modes

`manual` patches the Workload's `spec.replicas`. `hpa` creates or updates an `autoscaling/v2` HorizontalPodAutoscaler.

## Deleting a feature resource

Each feature resource carries a finalizer. On deletion the reconciler withdraws the published configuration, then
deletes the backing tables and buckets unless `retainOnDelete` is set. If that fails, the finalizer stays and the
operator tries again after 30 seconds. `VideoHangout` owns no infrastructure, so it has nothing to retain.
What is not cleaned up yet is listed in [known-gaps.md](known-gaps.md).
