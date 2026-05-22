# Changelog

## v0.30.0 (2026-05-22)

This is the first true operator release. The previous tag `v0.20.0` was
inherited from the DC version at the time of extraction and did not reflect
the operator's own surface area. v0.30.0 continues the numeric lineage
from v0.20.0 without colliding with DC's v0.2x tags (which also exist in
this repo's tag namespace from the extraction).

### Added
- New `platform.connorhoehn.dev/v1alpha1` API group
- 7 feature CRDs: RealtimeChannel, ChatRoom, PresenceGroup, CollaborativeDocument, AgenticPipeline, VideoHangout, FileUploadEndpoint
- Phase 1: RealtimeChannel reconciler + controller (BundleResolver 60s TTL, InfraProvisioner DDB+S3+MQ, ControlPlaneClient DC integration)
- Phase 2: ChatRoom + PresenceGroup controllers with RealtimeChannel composition via owner refs; 59-test suite
- Phase 3: CollaborativeDocument, AgenticPipeline, VideoHangout, FileUploadEndpoint reconcilers + RBAC + Helm enablement
- Finalizer-based deletion with `retainOnDelete` gate across all 7 CRDs
- Finalizer audit: Phase 3 CRD cleanup-action coverage (test suite)
- Validating admission webhook (opt-in via Helm `featureWebhook.enabled`)
- cert-manager integration recipe + Helm Certificate template for webhook TLS
- ControlPlaneClient wraps DC ControlPlaneChannel for operator → fleet config push
- BundleResolver: HTTP client for event-catalog FeatureBundle resolution
- InfraProvisioner: DDB table + S3 bucket + MQ queue provisioning
- Kind-based e2e tests for Phase 1 (RealtimeChannel), Phase 2 (ChatRoom + PresenceGroup), Phase 3 (all 4 CRDs)
- Deployment smoke test: Helm install + all 7 CRDs reconcile (M4 sign-off)
- YAML examples for all 7 CRDs (with variations per kind)
- Tutorial 01: first ChatRoom end-to-end
- Tutorial 02: presence + collaborative document
- Tutorial 03: AgenticPipeline with OrgIQ researcher pipeline example
- 5 Helm charts consolidated to 3 (operator+CRDs combined, umbrella deleted)
- Helm `platform-feature-crds/` sub-chart with all 7 feature CRD templates, gated by values.yaml

### Changed
- DC pin bumped from v0.20.0 → v0.37.2 (peerDep range `^0.37.0`)
- ControlPlaneClient: swapped ConfigMap fallback for real DC ControlPlaneChannel
- Workload kind enum aligned with K8s idiom (Deployment | StatefulSet | Job | CronJob)
- AgenticPipeline examples updated for `agentic-pipeline-signal`/`durable` bundle split (EC v0.3.45)

### Removed
- 8 dead controllers: AlertRule, AnomalyRule, Policy, PolicyExecution, Runbook, RunbookExecution, ClusterMember, ResourceClass
- ~7619 LOC of dead code removed

### Known issues
- DDB client in InfraProvisioner is a no-op stub — replace with real AWS SDK calls
- Gateway-side channel subscribe uses literal wildcard (Wave 15 fix in flight)
- E2E tests stub ControlPlaneClient — real round-trip never validated against a live cluster
- No production cluster deployment has occurred; all validation is kind-cluster

---

## v0.20.0 (inherited from DC extraction)

Initial extraction of the operator from distributed-core. Pre-feature-CRD baseline.
Retained as a historical anchor only; not a true operator release.
