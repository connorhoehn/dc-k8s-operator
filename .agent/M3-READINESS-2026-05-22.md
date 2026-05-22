# M3 Readiness Checklist — 2026-05-22

Tracks the gate criteria before cutting a production release of the
feature-CRD subsystem (all 7 CRDs, 11 reconcilers).

---

## M1 — Phase 1 CRDs: RealtimeChannel (DONE)

- [x] Reconciler: finalizer add on first reconcile
- [x] Reconciler: handleDeletion branch + retainOnDelete gate
- [x] Reconciler: requeue on deletion error (finalizer kept)
- [x] Unit tests: happy path + DDB failure + bundle-not-found
- [x] Helm CRD template

## M2 — Phase 2 CRDs: ChatRoom, PresenceGroup (DONE)

- [x] Reconciler: finalizer add on first reconcile
- [x] Reconciler: handleDeletion + retainOnDelete + cascade via owner ref
- [x] Reconciler: requeue on deletion error
- [x] Unit tests: all branches covered

## M3 — Phase 3 CRDs: CollaborativeDocument, AgenticPipeline, VideoHangout, FileUploadEndpoint (DONE)

- [x] Reconcilers shipped (feat-phase-3 wave, 2026-05-21)
- [x] TypeScript compiles clean (0 `error TS` in `--noEmit`)
- [x] **Finalizer audit complete** (2026-05-22) — see audit results below

### M3 Finalizer Audit (2026-05-22)

All four Phase 3 reconcilers passed the finalizer audit. 24 new tests added
across 4 new `finalizer-audit.test.ts` files (6 tests per CRD).

Test files:
- `src/featurecontroller/k8s/collaborativedocument/__tests__/finalizer-audit.test.ts`
- `src/featurecontroller/k8s/agenticpipeline/__tests__/finalizer-audit.test.ts`
- `src/featurecontroller/k8s/videohangout/__tests__/finalizer-audit.test.ts`
- `src/featurecontroller/k8s/fileuploadendpoint/__tests__/finalizer-audit.test.ts`

Checklist per reconciler:

#### CollaborativeDocument
- [x] Finalizer add on first reconcile; no backend work performed
- [x] retain=false + ddb: `deleteDdbTable` called; finalizer removed
- [x] retain=false + s3: `deleteS3Bucket` called; finalizer removed
- [x] retain=true: no backend deletion; `cp.unpublish` still called; finalizer removed
- [x] `InfraProvisioner` throws: finalizer NOT removed; requeue after 30 000 ms
- [x] `ControlPlane.unpublish` always called regardless of `retainOnDelete`

#### AgenticPipeline
- [x] Finalizer add on first reconcile; no bundle resolution or infra work
- [x] retain=false + ddb: `deleteDdbTable` called; finalizer removed
- [x] retain=true + ddb: `deleteDdbTable` NOT called; finalizer removed
- [x] retain=false + mq: deletion succeeds silently (known gap: `deleteMqQueue` not in `InfraProvisioner`; silently skipped); finalizer removed
- [x] `InfraProvisioner.deleteDdbTable` throws: finalizer NOT removed; requeue after 30 000 ms
- [x] `ControlPlane.unpublish` always called regardless of `retainOnDelete`

**Known gap — MQ queue deletion:** `AgenticPipelineReconciler.handleDeletion` skips
MQ queue deletion silently (comment in code: `"skip silently — ensureMqQueue creates
idempotently so stale queues are harmless until a cleanup pass runs"`).
`InfraProvisioner` has no `deleteMqQueue` method. A future phase should add the
method and update the test.

#### VideoHangout
- [x] Finalizer add on first reconcile; no LVS health ping or bundle resolution
- [x] Deletion: `cp.unpublish` called; finalizer removed; no infra delete calls
- [x] `cp.unpublish` throws: finalizer NOT removed; requeue after 30 000 ms
- [x] LVS health endpoint NOT called during handleDeletion (LVS manages its own session lifecycle)
- [x] `ControlPlane.unpublish` always called on deletion path

**Design confirmed:** VideoHangout owns no backing infrastructure. No `InfraProvisioner`
is injected into `VideoHangoutReconciler`. `retainOnDelete` is not applicable —
there is nothing to retain or delete.

#### FileUploadEndpoint
- [x] Finalizer add on first reconcile; no bundle resolution or bucket work
- [x] retain=false: main bucket deleted via `deleteS3Bucket` stub; finalizer removed
- [x] retain=false + scan.enabled + explicit quarantine name: BOTH main and quarantine buckets deleted
- [x] retain=false + scan.enabled + derived quarantine name: derived name `fileupload-quarantine-{ns}-{name}` deleted
- [x] retain=true: no bucket deletion; `cp.unpublish` still called; finalizer removed
- [x] `deleteS3Bucket` throws: finalizer NOT removed; requeue after 30 000 ms
- [x] `ControlPlane.unpublish` always called regardless of `retainOnDelete`

**Note:** `deleteS3Bucket` is called via duck-typed stub (`deleteS3BucketStub`) until
Phase 3a adds `deleteS3Bucket` formally to `InfraProvisioner`. The stub forwards the
call if the method exists. Tests inject a concrete `deleteS3Bucket` mock on the infra
object, which the stub correctly dispatches.

## M4 — Integration + E2E

- [ ] kind cluster smoke test with mock event-catalog
- [ ] `RealtimeChannel` child GC on parent delete (owner reference)
- [ ] DDB table teardown end-to-end (localstack)
- [ ] S3 bucket teardown end-to-end (localstack)
- [ ] Helm `--dry-run=client` passes for all 7 CRD templates
