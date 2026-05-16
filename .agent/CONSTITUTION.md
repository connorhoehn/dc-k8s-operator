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

1. **Wire Manager into operator cmd** — `cmd/operator.ts` has a `TODO(hub#1330)`
   stub. Wire `Manager` + all controllers so the binary actually starts.
   Acceptance: binary exits cleanly on SIGTERM; unit test for SIGTERM path.

2. **InformerFactory → controller wiring** — `InformerFactory.ts` exists but
   no controller registers watchers via it. Wire at least `WorkloadController`
   so reconciles are event-driven, not poll-only.

3. **AlertRule controller unit tests** — `AlertRuleController.ts` has a test
   file but coverage is shallow. Add tests for: normal reconcile, deletion path,
   and status patching.

4. **CRD type pipeline** — `gen:types` and `gen:schemas` scripts exist but
   aren't in CI and aren't verified against actual CRD YAML. Add a `check`
   script that diffs generated types against committed ones and fails if stale.

5. **ResourceClaim drain hardening** — `ResourceClaimDrain.ts` has a
   coverage unit test. Audit for missing edge cases: drain timeout, partial
   drain with errors, already-deleted claim.

6. **Status condition completeness** — `WorkloadController` patches
   `observedGeneration` but doesn't write a `Ready` condition. Add a `Ready`
   condition on each reconcile (True on success, False with reason on error).

7. **Helm/kustomize parity check** — `check:helm-kustomize-parity` script exists.
   Integrate it into `npm test` (or a `pretest` hook) so drift is caught locally.

8. **ScalingPolicy status condition test** — `ScalingPolicyController` writes
   `Ready` conditions but there are no unit tests for the failure/requeue path.

9. **Unit test coverage sweep** — identify modules with zero test coverage
   (grep test files for controller name; flag any controller with no test).

10. **RunbookExecution controller test** — `RunbookExecutionController.ts` exists;
    add happy-path + error unit tests.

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
