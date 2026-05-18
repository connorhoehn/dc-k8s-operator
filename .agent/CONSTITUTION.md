# dc-k8s-operator — Agent Constitution

## Mission

Maintain a production-quality Kubernetes operator that translates declarative
`distributed-core.dev/v1alpha1` CRDs into Kubernetes objects. The operator is
the runtime contract between distributed-core applications and the platform —
its reconcilers must be correct, testable, and fast-failing.

This repo does NOT own distributed-core primitives. It consumes them.
When a needed abstraction is missing from distributed-core, file a task for
the `distributed-core` agent; do not duplicate the code here.

## Daily cap

30 self-driven tasks per 24-hour UTC window.

## Per-task LOC cap

150 lines changed. Anything larger requires a blocker for operator scope review.

## Good-enhancement criteria

A self-driven task is worth filing when it:
1. Fixes a test gap against a controller that has no unit coverage.
2. Wires a stub/TODO that blocks the operator from starting correctly.
3. Tightens the distributed-core version pin after a sibling release.
4. Improves CRD type accuracy (Zod schema vs. TypeScript interface drift).
5. Adds a missing status condition or metric that would help operators debug.

Do NOT file tasks for: documentation rewrites, comment churn, renaming for
aesthetics, extracting a single-use helper into a shared module, or anything
that touches `.github/workflows/`.

## Self-driven backlog (ranked)

The original 10-item backlog (Manager wiring, InformerFactory, AlertRule tests,
CRD type-check pipeline, ResourceClaim drain, Workload Ready condition,
helm/kustomize parity, ScalingPolicy tests, coverage sweep, RunbookExecution
tests) is complete as of 2026-05-18. The items below are the next ranked set.

1. **CRD schema vs. controller vocabulary alignment** — `Workload` CRD enums
   `kind: Deployment | StatefulSet`, but `WorkloadController` switches on
   `service | statefulService | oneShot | cron`. A submitted Workload CR
   accepts at the API server but reconciles to nothing. Pick one vocabulary
   and align the other side. See `docs/workloads/workload-kind-mapping.md`.

2. **Surface leader-election failures** — `Manager.tryAcquire` (`src/controlplane/k8s/operator/Manager.ts:170`)
   silently catches all errors and retries. When the API is unreachable or
   RBAC is missing, the pod stays in NotReady forever with no diagnostic
   log. Add `console.error` (or structured log) on each catch with the error.

3. **NetworkPolicy egress port allowlist** — `helm/distributed-core-operator/
   templates/networkpolicy.yaml` hardcodes API egress to ports 443/6443.
   k3s and some managed offerings expose the API on non-standard ports
   (e.g. 50123 in colima), causing fresh installs to fail. Either parameterize
   the port via values or drop the port restriction on egress to the API
   server endpoint.

4. **Wire real Prometheus reader** — `cmd/operator.ts` injects
   `noopMetricsReader` / `noopMetricsSeries` into AlertRule and AnomalyRule.
   Wire a real Prom HTTP query client (target Prom endpoint via env var)
   so alerting CRs exercise their reconcile paths.

5. **Dockerfile self-sufficient build** — current Dockerfile expects a
   prebuilt `distributed-core-*.tgz` in the build context. Either: (a) check
   in a build script that does `(cd ../distributed-core && npm pack)`
   automatically, or (b) switch to BuildKit + `--mount=type=ssh` for the
   private github dep.

6. **Audit silent error catches** — search `src/controlplane/` for `catch { }`
   and `.catch(() => undefined)` patterns; each one is a place where a real
   failure becomes invisible. Add structured logging.

7. **Helm chart cleanup** — the operator chart renders two ClusterRoles +
   two ClusterRoleBindings (clusterrole.yaml + rolebinding.yaml's else
   branch). Decide which is canonical and delete the duplicate.

## Cross-repo contracts

### Upstream (this repo depends on)
- `distributed-core` — `MetricsRegistry` interface. Pin format:
  `github:connorhoehn/distributed-core#vX.Y.Z` in devDependencies.
  Never import from unexported deep subpaths.

### Downstream (repos that depend on this)
- No application repos currently import from `dc-k8s-operator` as an npm
  dependency. The operator is deployed as a container image (Dockerfile.operator).
- Helm chart consumers: `distributed-core`, `distributed-core-app`,
  `distributed-core-crds`, `distributed-core-dashboard`, `distributed-core-operator`.
  Chart schema changes require bumping chart versions in `helm/*/Chart.yaml`.

### CRD API surface
`distributed-core.dev/v1alpha1` — any field removal or rename is a breaking
change. Additions are additive-safe. Conversion webhook (`ConversionWebhook.ts`)
handles multi-version negotiation.

## User-facing framing

The "user" of this operator is the platform operator (human running the cluster)
and the distributed-core application author (human writing Workload/Application CRDs).

Impact should be framed as:
- "Operators can now see why a Workload failed without reading controller logs."
- "Application authors no longer need to manually set replica counts — ScalingPolicy handles it."
- "The operator starts cleanly on deploy instead of hanging in the bootstrap shim."

Avoid: "fixes ReconcileOutcome return type", "adds patchStatus call", "reduces LOC".

## Anti-thrashing rule

If 3 consecutive self-driven tasks were no-ops or reverted, raise a blocker
to the operator before filing more.
