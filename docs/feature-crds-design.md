# Feature CRD Subsystem — Design Document

**Status:** Draft  
**Date:** 2026-05-21  
**Author:** connorhoehn  

---

## 1. Goal

Add a **feature-CRD subsystem** to the existing dc-k8s-operator that lets
application teams declare logical _capabilities_ — chat rooms, realtime
channels, collaborative documents, agentic pipelines, etc. — as Kubernetes
custom resources.

The operator reconciles these declarations into concrete backing infrastructure
(DDB tables, Redis keyspaces, event-catalog schema registrations) and publishes
derived configuration to the runtime tier (realtime-examples, platform-api) via
a new `ControlPlaneChannel` DC primitive. Capabilities are namespace-scoped and
lifecycle-owned by the namespace they live in.

This extends the operator binary — it does not fork a separate process. The
existing `Manager` / `Controller` / `KubeObjectApplier` plumbing is reused
unchanged.

---

## 2. API Group Separation

The existing workload CRDs live under:

```
distributed-core.dev/v1alpha1
```

Feature CRDs live under a new group:

```
platform.connorhoehn.dev/v1alpha1
```

**Rationale:**

- Separating API groups lets RBAC policies grant teams access to feature CRDs
  without giving them any authority over workload CRDs (Workload, Application,
  ScalingPolicy, ResourceClaim).
- Distinct groups allow the two surfaces to evolve and version independently.
  Workload CRDs are infrastructure primitives that change infrequently; feature
  CRDs are higher-level and will iterate more quickly as new capability types
  are added.
- A future dedicated `platform-feature-operator` process (if ever warranted by
  scale) can consume `platform.connorhoehn.dev` exclusively without touching
  the workload RBAC surface.

The existing naming conventions from `docs/crds/api-group.md` apply:
- PascalCase singular kinds.
- camelCase spec/status fields.
- `fooRef` for cross-object references.
- `status.conditions[]` matching `metav1.Condition` shape.
- `status.phase` enum: `Pending | Provisioning | Ready | Failed | Terminating`.

Annotation and label keys use the `platform.connorhoehn.dev/` prefix
(e.g., `platform.connorhoehn.dev/deletion-protection: "true"`).

---

## 3. Initial CRDs

### 3.1 `RealtimeChannel`

The foundational primitive. All other realtime feature CRDs compose it.

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: RealtimeChannel
metadata:
  name: chat-general
  namespace: my-app
spec:
  channelName: "chat:general"        # WS namespace path registered on gateway
  permissions:
    publishers: ["role:member"]
    subscribers: ["role:member"]
  persistence:
    enabled: true
    backend: ddb                     # ddb | redis | none
    tableName: realtime-events
    retentionDays: 90
  eventBundle: "realtime@1.0.0"     # event-catalog FeatureBundle ref
  rateLimit:
    publishesPerSecond: 100
status:
  phase: Ready
  conditions: [...]
  resources:
    gatewayChannelId: "chat:general"
    schemaFingerprint: "abc123"
```

Reconciler actions:
- Validate `channelName` uniqueness within the namespace.
- Provision DDB table or Redis keyspace if `persistence.enabled`.
- Register `eventBundle` with event-catalog.
- Publish channel manifest to gateway via `ControlPlaneChannel`.
- Write `status.resources.schemaFingerprint` from event-catalog response.

### 3.2 `ChatRoom`

Composes `RealtimeChannel` + a chat message store + moderation policy.

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: general
  namespace: my-app
spec:
  channel: chat:general             # channelName; operator creates RealtimeChannel
  persistence:
    backend: ddb
    tableName: chat-messages
    retentionDays: 90
  eventBundle: "chat@1.0.0"
  permissions:
    publishers: ["role:member"]
    subscribers: ["role:member"]
  moderation:
    maxMessageLength: 4000
    bannedPatterns: []              # future: regex list
status:
  phase: Ready
  conditions: [...]
  resources:
    table: chat-messages
    schemaFingerprint: abc123
    realtimeChannelRef:
      name: chat-general            # synthesized RealtimeChannel name
```

Reconciler actions:
- Upsert a `RealtimeChannel` child resource (owner reference set).
- Provision the chat messages DDB table.
- Register `chat@1.0.0` event bundle.
- Publish moderation config alongside channel manifest.

### 3.3 `CollaborativeDocument`

Composes `RealtimeChannel` + a Y.js snapshot store backend.

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: project-notes
  namespace: my-app
spec:
  documentId: project-notes
  channel: collab:project-notes
  persistence:
    snapshotBackend: ddb
    snapshotTableName: collab-snapshots
    snapshotIntervalSeconds: 30
  wireFormat: yjs                   # yjs | custom
  eventBundle: "collab@1.0.0"
  permissions:
    editors: ["role:member"]
    viewers: ["role:viewer"]
status:
  phase: Ready
  conditions: [...]
  resources:
    snapshotTable: collab-snapshots
    schemaFingerprint: def456
    realtimeChannelRef:
      name: collab-project-notes
```

Reconciler actions:
- Upsert a `RealtimeChannel` child for the Yjs update stream.
- Provision DDB snapshot table.
- Configure snapshot interval on gateway via `ControlPlaneChannel`.

### 3.4 `PresenceGroup`

Composes `RealtimeChannel` + a presence registry configuration.

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: workspace-presence
  namespace: my-app
spec:
  groupId: workspace
  channel: presence:workspace
  registry:
    backend: redis                  # redis | in-memory
    ttlSeconds: 30
    heartbeatIntervalSeconds: 10
  permissions:
    members: ["role:member"]
  maxMembers: 500
status:
  phase: Ready
  conditions: [...]
  resources:
    redisKeyPrefix: "presence:workspace:"
    realtimeChannelRef:
      name: presence-workspace
```

Reconciler actions:
- Upsert `RealtimeChannel` child for the presence pub/sub stream.
- Configure Redis TTL policy.
- Publish `PresenceGroup` manifest to gateway presence subsystem.

### 3.5 `AgenticPipeline`

Declares a pipeline definition, triggers, approval gates, and audit destination.
References existing pipeline definitions in platform-api; does not own execution.

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: report-generator
  namespace: my-app
spec:
  pipelineDefinitionRef:
    name: report-generator-v2      # name in platform-api pipeline registry
    version: "2.1.0"
  triggers:
    - type: schedule
      cron: "0 9 * * 1-5"
    - type: webhook
      secretRef:
        name: report-webhook-secret
  approval:
    required: false
    # required: true
    # approvers: ["role:admin"]
    # timeoutSeconds: 3600
  audit:
    destination: ddb
    tableName: pipeline-audit-log
    retentionDays: 365
  eventBundle: "pipeline@1.0.0"
status:
  phase: Ready
  conditions: [...]
  resources:
    auditTable: pipeline-audit-log
    schemaFingerprint: ghi789
```

Reconciler actions:
- Validate `pipelineDefinitionRef` exists in platform-api registry (HTTP probe).
- Provision audit DDB table.
- Register trigger webhooks (create K8s Secret + route manifest).
- Publish pipeline capability manifest to platform-api via `ControlPlaneChannel`.

### 3.6 `VideoHangout`

Declares a video session configuration via LVS (Path B: declarative session
config, not LVS workload management).

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: team-standup
  namespace: my-app
spec:
  sessionId: team-standup
  lvsConfig:
    maxParticipants: 20
    recordingEnabled: false
    region: us-east-1
  channel: video:team-standup       # companion signaling channel
  permissions:
    hosts: ["role:admin"]
    participants: ["role:member"]
  eventBundle: "video@1.0.0"
status:
  phase: Ready
  conditions: [...]
  resources:
    signalingChannelRef:
      name: video-team-standup
    schemaFingerprint: jkl012
```

Reconciler actions:
- Upsert `RealtimeChannel` child for signaling.
- Publish session config to LVS config endpoint (REST call, not CRD ownership).
- Register event bundle for video events.

**Path B rationale:** LVS manages its own session lifecycle; the operator
declares intent, not workloads. LVS remains the execution authority.

### 3.7 `FileUploadEndpoint`

Declares an S3-backed file upload surface with presigned URL configuration and
scan policy.

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: user-avatars
  namespace: my-app
spec:
  bucket:
    name: my-app-user-avatars      # S3 / MNS bucket name
    region: us-east-1
    backend: s3                    # s3 | mns
  presignedUrl:
    ttlSeconds: 900
    maxSizeBytes: 5242880          # 5 MB
    allowedMimeTypes: ["image/jpeg", "image/png", "image/webp"]
  scan:
    enabled: false
    # enabled: true
    # provider: clamav
    # quarantinePrefix: quarantine/
  permissions:
    uploaders: ["role:member"]
    readers: ["role:member"]
  eventBundle: "file-upload@1.0.0"
status:
  phase: Ready
  conditions: [...]
  resources:
    bucketArn: "arn:aws:s3:::my-app-user-avatars"
    presignedUrlServiceEndpoint: "https://gateway.example.com/api/upload/user-avatars"
    schemaFingerprint: mno345
```

Reconciler actions:
- Verify bucket exists (or create if `spec.bucket.autoCreate: true`).
- Register presigned URL service route on gateway.
- Publish upload endpoint manifest via `ControlPlaneChannel`.
- Configure scan policy if `spec.scan.enabled`.

---

## 4. Common Spec Patterns

All feature CRDs share:

| Field | Type | Purpose |
|---|---|---|
| `spec.eventBundle` | `string` | `name@version` reference to an event-catalog FeatureBundle |
| `spec.permissions` | `object` | Role-based publisher/subscriber/member lists |
| `status.phase` | enum | `Pending \| Provisioning \| Ready \| Failed \| Terminating` |
| `status.conditions[]` | `metav1.Condition[]` | Detailed readiness signals |
| `status.resources` | `object` | CRD-specific: table names, ARNs, fingerprints, child refs |

CRDs that compose `RealtimeChannel` include a `status.resources.realtimeChannelRef`
pointing to the synthesized child resource. All child resources carry owner
references so garbage collection follows the parent.

Immutable fields (enforced via CEL `x-kubernetes-validations` on the CRD schema):
- `spec.channel` (RealtimeChannel, ChatRoom, CollaborativeDocument, PresenceGroup)
- `spec.sessionId` (VideoHangout)
- `spec.bucket.name` + `spec.bucket.backend` (FileUploadEndpoint)
- `spec.pipelineDefinitionRef.name` (AgenticPipeline)

Deletion protection via annotation:
```
platform.connorhoehn.dev/deletion-protection: "true"
```
Reconciler checks this annotation before tearing down backing infrastructure.

---

## 5. Reconciliation Flow

```
kubectl apply ChatRoom/general
        │
        ▼
  K8s API Server
        │  ADDED event
        ▼
  KubeInformer (platform.connorhoehn.dev ChatRoom)
        │  enqueue("my-app/general")
        ▼
  Workqueue (per-controller, exponential backoff on failure)
        │
        ▼
  ChatRoomController.reconcile(req)
        │
        ├─► BundleResolver.resolve("chat@1.0.0")
        │       → calls event-catalog HTTP API
        │       → returns schema fingerprint
        │
        ├─► InfraProvisioner.ensureTable(spec.persistence)
        │       → DDB CreateTable (idempotent)
        │
        ├─► InfraProvisioner.upsertChildChannel(spec.channel)
        │       → creates/patches child RealtimeChannel
        │       → sets ownerReference → auto-GC on parent delete
        │
        ├─► ControlPlaneClient.publish("chat-room:my-app/general", derivedConfig)
        │       → gateway subscribes → registers WS route
        │       → platform-api subscribes → registers pipeline context
        │
        └─► applier.patch status (phase=Ready, conditions, resources)
```

On delete (without deletion-protection annotation):
1. Finalizer blocks deletion until reconciler tears down backing infra.
2. Child `RealtimeChannel` is garbage-collected via owner reference.
3. DDB table deleted (or retained if `spec.persistence.retainOnDelete: true`).
4. `ControlPlaneClient.unpublish(...)` signals runtime tier to deregister.

Requeue policy: `requeueAfterMs: 30_000` on `Ready` so drift is corrected
within 30 seconds if backing infra is externally mutated.

---

## 6. Reuse from Existing Operator

| Component | Source file | How it's reused |
|---|---|---|
| `Manager` | `src/controlplane/k8s/operator/Manager.ts` | Registers feature controllers alongside workload controllers in `buildManager()`. No changes. |
| `Controller` | `src/controlplane/k8s/operator/Controller.ts` | Each per-CRD reconciler extends `Controller`. No changes. |
| `KubeObjectApplier` | `src/controlplane/k8s/operator/KubeObjectApplier.ts` | Used for status patches and child resource upserts. `kindToPlural` already handles compound kinds correctly. |
| `Finalizers` | `src/controlplane/k8s/operator/Finalizers.ts` | Deletion-protection and infra teardown gating. |
| `EventRecorder` | `src/controlplane/k8s/operator/EventRecorder.ts` | Emits K8s events on provision success/failure. |
| `KubeInformer` / `wireInformer` | `src/controlplane/k8s/operator/KubeInformer.ts` | Wire feature CRD informers in `buildManager()`; the new group/version is passed as a parameter. |
| `CrdMetricEmitter` | `src/controlplane/k8s/metrics/CrdMetricEmitter.ts` | Feature controllers registered with the same emitter — metrics surface automatically. |
| `zod` CRD schema pattern | `crds/_shared/conditions.ts`, `crds/workload/types.ts` | Feature CRD type files follow the exact same `conditionSchema` + `phaseEnum` + `objectMetaSchema` pattern. |
| Helm packaging | `helm/distributed-core-{crds,operator}/` | New Helm sub-chart: `platform-feature-crds` + entries in the operator chart. |

The only modification to existing files is in
`src/controlplane/operator/cmd/operator.ts` (`createControllers` and
`buildManager`): feature controllers are added to the controller map and
feature informers are wired alongside workload informers.

---

## 7. New Components

### 7.1 Subsystem Layout

```
src/featurecontroller/
  k8s/
    chatroom/
      ChatRoomController.ts
      __tests__/ChatRoomController.test.ts
    realtimechannel/
      RealtimeChannelController.ts
      __tests__/RealtimeChannelController.test.ts
    collaborativedocument/
      CollaborativeDocumentController.ts
      __tests__/CollaborativeDocumentController.test.ts
    presencegroup/
      PresenceGroupController.ts
      __tests__/PresenceGroupController.test.ts
    agenticpipeline/
      AgenticPipelineController.ts
      __tests__/AgenticPipelineController.test.ts
    videohangout/
      VideoHangoutController.ts
      __tests__/VideoHangoutController.test.ts
    fileuploadendpoint/
      FileUploadEndpointController.ts
      __tests__/FileUploadEndpointController.test.ts
  common/
    BundleResolver.ts         # HTTP client → event-catalog bundle API
    ControlPlaneClient.ts     # publishes derived config via ControlPlaneChannel (DC)
    InfraProvisioner.ts       # DDB table + Redis keyspace creation (idempotent)
    featureConditions.ts      # condition type constants for feature CRDs
    featurePhase.ts           # phase transition helpers

crds/
  chatroom/types.ts
  realtimechannel/types.ts
  collaborativedocument/types.ts
  presencegroup/types.ts
  agenticpipeline/types.ts
  videohangout/types.ts
  fileuploadendpoint/types.ts

helm/
  platform-feature-crds/
    Chart.yaml
    templates/
      chatroom.yaml
      realtimechannel.yaml
      collaborativedocument.yaml
      presencegroup.yaml
      agenticpipeline.yaml
      videohangout.yaml
      fileuploadendpoint.yaml
```

Per-CRD reconcilers are the only substantive new business logic. Common
utilities are thin adapters — no new frameworks.

### 7.2 `BundleResolver`

Calls the event-catalog HTTP bundle-lookup API:

```
GET /api/bundles/:name/:version
→ { fingerprint, schemaUrls[], declaredEvents[] }
```

Caches responses in-process with a 60-second TTL to avoid hammering event-catalog
on every reconcile loop. Returns `null` on 404; reconciler sets phase=Failed
with condition `BundleNotFound`.

### 7.3 `ControlPlaneClient`

Wraps the `ControlPlaneChannel` DC primitive (see section 10) to publish
derived feature manifests to subscribers. Interface:

```typescript
interface FeatureManifest {
  kind: string;          // 'ChatRoom' | 'RealtimeChannel' | ...
  namespace: string;
  name: string;
  spec: unknown;         // CRD-specific derived config
  schemaFingerprint: string;
  deletedAt?: string;    // ISO 8601; present on delete notification
}

class ControlPlaneClient {
  publish(key: string, manifest: FeatureManifest): Promise<void>;
  unpublish(key: string): Promise<void>;
}
```

Subscribers (gateway, platform-api) maintain a local in-memory cache of
active manifests, rebuilt from `ControlPlaneChannel` on startup.

### 7.4 `InfraProvisioner`

Idempotent infra operations. Each method is a no-op if the resource already
exists at the target spec:

- `ensureDdbTable(params)` — calls DDB `CreateTable` / `DescribeTable`
- `ensureRedisKeyspace(params)` — sets Redis keyspace config (ACL / prefix policy)
- `deleteDdbTable(tableName, options)` — respects deletion-protection; logs skip
- `deleteRedisKeyspace(prefix)` — flushes keys under prefix

`InfraProvisioner` is injected into controllers via constructor so tests can
substitute a stub without mocking AWS SDK globally.

---

## 8. Single Binary vs Separate Operator

**Decision: single binary.**

Feature controllers run inside the same `distributed-core-operator` process,
registered with the existing `Manager` via `mgr.add(...)`.

Rationale:
- Leader election, RBAC, metrics, health, and Helm packaging are already in
  place. Duplicating them for a second binary costs 1-2 weeks of plumbing.
- The `Manager` accepts an unlimited number of `Controller` instances; adding
  7 more is mechanical.
- Feature CRDs are low-throughput (dozens of objects per cluster, not thousands).
  Reconcile latency from queue contention with workload controllers is not a
  concern at current scale.
- Splitting can be deferred until there is evidence of interference (latency
  spikes, memory contention). The subsystem layout in section 7.1 is already
  designed to extract to a separate `cmd/feature-operator.ts` if needed.

---

## 9. Dependencies on Other Repos

| Repo | Dependency | Status |
|---|---|---|
| **event-catalog** | `FeatureBundle` concept — bundle-lookup API endpoint + bundle schema | **Needs design + implementation.** `BundleResolver` cannot ship until event-catalog exposes `/api/bundles/:name/:version`. |
| **distributed-core** | `ControlPlaneChannel` primitive — pub/sub channel for operator→runtime derived-config push | **DONE (DC v0.36.0).** `ControlPlaneClient` now delegates to `ControlPlaneChannel` (Phase 3, see Phase 3 section below). ConfigMap path preserved as `fallbackToConfigMap` safety net. |
| **realtime-examples** | Subscribe to `ControlPlaneChannel` for runtime route registration on new `RealtimeChannel` / `ChatRoom` manifests | **Needs WS route registration hook.** Gateway already has channel infrastructure; adding a control-plane subscriber is ~1 day of work once DC primitive exists. |
| **platform-api** | Subscribe to `ControlPlaneChannel` for `AgenticPipeline` manifest reconciliation (pipeline definition lookup) | **Needs control-plane subscriber.** Pipeline definition validation probe can be implemented as a simple HTTP health check in the interim. |

The operator subsystem can be built and tested locally against kind with the
ConfigMap fallback (`fallbackToConfigMap: true` in `ControlPlaneClientOptions`).
DC `ControlPlaneChannel` is now the primary path (v0.36.0); ConfigMap is the
safety net when Redis is unreachable.

---

## 10. `ControlPlaneChannel` — DC Primitive (SHIPPED v0.36.0)

**Status: DONE.** `ControlPlaneChannel` shipped in distributed-core v0.36.0 and
`ControlPlaneClient` was wired in Phase 3 (see commit `feat(control-plane): swap
ConfigMap fallback for DC ControlPlaneChannel (Phase 3) + bump DC v0.36`).

Primary path: Redis Pub/Sub + snapshot caching via `ControlPlaneChannel`.
Fallback: ConfigMap write when Redis is unreachable (`fallbackToConfigMap: true`).

The original stub design is preserved below for reference:

```typescript
// In distributed-core — to be designed
interface ControlPlaneChannelOptions {
  redis: RedisClient;
  channelPrefix: string;     // e.g. "platform-feature:"
}

class ControlPlaneChannel {
  // Operator side
  publish(key: string, value: JsonObject): Promise<void>;
  delete(key: string): Promise<void>;

  // Runtime side (gateway / platform-api)
  subscribe(pattern: string, handler: (key: string, value: JsonObject | null) => void): void;
  // Delivers current state snapshot on subscribe, then incremental updates.
  snapshot(): Promise<Map<string, JsonObject>>;
}
```

Likely implementation: Redis Pub/Sub for incremental updates +
Redis Hash for the snapshot. Consumers rebuild state from `HGETALL` on startup,
then apply incremental deltas. Consistent with existing DC Redis transport patterns.

---

## 11. Implementation Phasing

### Phase 1 — M2.1: Common Scaffolding + `RealtimeChannel` end-to-end

Deliverables:
- `crds/realtimechannel/types.ts` — Zod schema
- `src/featurecontroller/common/` — `BundleResolver`, `ControlPlaneClient`
  (ConfigMap fallback), `InfraProvisioner` (DDB only)
- `RealtimeChannelController` — full reconcile loop
- RBAC entries for `platform.connorhoehn.dev` in operator ClusterRole
- Helm CRD template: `platform-feature-crds/templates/realtimechannel.yaml`
- Gateway `ControlPlaneChannel` subscriber stub (reads ConfigMap, not Redis)
- Unit tests: `RealtimeChannelController` happy path + DDB failure mode
- Integration test: kind cluster + mock event-catalog + `RealtimeChannel` CRUD

Acceptance: `kubectl apply -f realtimechannel.yaml` → gateway registers WS
namespace → `status.phase=Ready`.

### Phase 2 — M2.2: `ChatRoom` + `PresenceGroup`

Deliverables:
- `crds/chatroom/types.ts`, `crds/presencegroup/types.ts`
- `ChatRoomController` + `PresenceGroupController`
- Child `RealtimeChannel` synthesis (owner references + finalizers)
- `InfraProvisioner.ensureRedisKeyspace` for presence backend
- Unit tests for both controllers
- Helm CRD templates

Acceptance: `ChatRoom` CRUD end-to-end with child channel garbage collection.

### Phase 3 — Control-plane swap (DONE)

`ControlPlaneClient` now delegates to DC `ControlPlaneChannel` (Redis Pub/Sub +
snapshot). ConfigMap path preserved as `fallbackToConfigMap` safety net.
DC pin bumped to v0.36.0. Operator bootstraps `start()`/`stop()` lifecycle.
11 new ControlPlaneClient unit tests added.

### Phase 3 — M2.3: `CollaborativeDocument` + `AgenticPipeline` (DONE)

Deliverables — all shipped (commits 097ab0d1, 5ad79f09):
- `crds/collaborativedocument/types.ts`, `crds/agenticpipeline/types.ts`
- `CollaborativeDocumentController` (Y.js snapshot table provisioning)
- `AgenticPipelineController` (pipeline definition probe + audit table)
- Unit tests for both controllers
- Registered in `operator.ts` + informer wired + Helm enabled

### Phase 4 — M3: `VideoHangout` + `FileUploadEndpoint` (DONE)

Deliverables — all shipped (controllers wired 2026-05-22):
- `crds/videohangout/types.ts`, `crds/fileuploadendpoint/types.ts`
- `VideoHangoutController` (LVS config push + child RealtimeChannel)
- `FileUploadEndpointController` (S3 bucket provisioning + presigned URL route)
- Scan policy integration (duck-typed stub; real InfraProvisioner method deferred to Phase 3a)
- Helm CRD templates for all 4 new CRDs
- All 4 Phase 3 controllers registered in `operator.ts` + informers wired (11 total)

---

## 12. Open Questions

### Q1: Status sync latency (operator → gateway via ControlPlaneChannel)

The ConfigMap fallback (Phase 1) has ~30-second reconcile-loop latency before
gateway sees new channel manifests. With the real `ControlPlaneChannel` (Redis
Pub/Sub), propagation should be sub-second. The question is: what latency SLA
is acceptable for the initial Phase 1 ship? If 30 seconds is too slow for any
planned use case, the ConfigMap approach should be replaced with a direct
gateway HTTP call in Phase 1 and the DC primitive deferred to Phase 3.

### Q2: Multi-tenancy model (per-namespace vs global)

Currently all feature CRDs are namespace-scoped, matching the Workload/Application
pattern. But `RealtimeChannel.spec.channelName` is a string that must be unique
across the entire gateway — not just within a namespace. Two namespaces could
declare the same `channel: chat:general` and collide at the gateway level.

Options:
- (a) Enforce global uniqueness via a validating admission webhook (new
  infrastructure: cert-manager + webhook server).
- (b) Prefix the gateway channel name with the namespace automatically:
  `{namespace}:{channelName}` — transparent to the operator, opaque to
  end users. Simplest; no webhook needed.
- (c) Add a `Cluster`-scoped `ChannelNamespace` CRD that acts as a registry.

Option (b) is the default recommendation. Decide before Phase 1 ships.

### Q3: CRD deletion semantics — cascade and deletion-protection granularity — RESOLVED

**Status: RESOLVED (2026-05-22)**

When a `ChatRoom` or `RealtimeChannel` is deleted, the finalizer
`platform.connorhoehn.dev/feature-cleanup` (defined in
`src/featurecontroller/common/finalizers.ts`) gates K8s GC until cleanup runs.

**Decisions:**

1. **Default: retain.** `spec.persistence.retainOnDelete` defaults to `true`
   (already enforced by CRD schema `default: true`). Infra is only torn down
   when `retainOnDelete: false` is explicitly set.

2. **Scope: per-field.** The `spec.persistence.retainOnDelete` boolean field is
   used — not a per-object annotation. This is readable during the finalizer
   phase before the object is GC'd (the spec is still present in the CR while
   `deletionTimestamp` is set).

3. **Cascade:** Each CRD reconciler owns its own infra:
   - `RealtimeChannelReconciler.handleDeletion()` tears down its DDB table
     (if `retainOnDelete=false`).
   - `ChatRoomReconciler.handleDeletion()` tears down the messages DDB table
     (if `retainOnDelete=false`). The child `RealtimeChannel` is GC'd via owner
     reference, which triggers the `RealtimeChannelReconciler` finalizer for its
     own infra.
   - `PresenceGroupReconciler.handleDeletion()` calls `deleteRedisKeyspace()`
     (Phase 1 no-op) and unpublishes. Child `RealtimeChannel` cascades via
     owner reference.

4. **Error retry:** On any error in `handleDeletion`, the finalizer is **not**
   removed and the workqueue retries after 30 seconds.

5. **Unpublish always:** `ControlPlaneClient.unpublish()` is always called on
   deletion regardless of `retainOnDelete`, so the runtime tier (gateway)
   deregisters the channel immediately.

**Phase 3 CRD cleanup actions (audited 2026-05-22):**

| CRD | Resources cleaned when `retainOnDelete=false` | Notes |
|---|---|---|
| `CollaborativeDocument` | DDB snapshot table (`spec.snapshotStore.backend=ddb`) OR S3 snapshot bucket (`backend=s3`) — whichever was provisioned | Reads resource name from `status.resources.snapshotTable` / `status.resources.snapshotBucket` |
| `AgenticPipeline` | DDB audit table (`spec.audit.destination=ddb`) | MQ audit queue deletion is a **known gap**: `InfraProvisioner` has no `deleteMqQueue`; skipped silently. A future phase adds `deleteMqQueue` |
| `VideoHangout` | **None** — LVS sessions are external; the reconciler owns no backing infra | `InfraProvisioner` is not injected; `retainOnDelete` does not apply |
| `FileUploadEndpoint` | Primary S3 bucket + quarantine S3 bucket (if `spec.scan.enabled=true`) | `deleteS3Bucket` called via duck-typed stub until Phase 3a adds the method formally to `InfraProvisioner` |

All four Phase 3 reconcilers have dedicated `finalizer-audit.test.ts` files
(24 tests, 6 per CRD) verifying the retain gate, error→requeue path, and
unconditional `cp.unpublish` call.

---

## 13. Test Strategy

### Unit tests (per-CRD reconciler)

Each controller has tests covering:
- Happy path: spec in → status.phase=Ready + correct `applier.patch` calls
- Backing infra failure: `InfraProvisioner` throws → status.phase=Failed + condition
- Bundle not found: `BundleResolver` returns null → phase=Failed + `BundleNotFound` condition
- Child resource synthesis: `ChatRoom` reconcile produces correct `RealtimeChannel` spec
- Deletion with finalizer: infra teardown called once, finalizer removed

Use the existing `testHelpers.ts` pattern from
`src/controlplane/k8s/operator/__tests__/testHelpers.ts` with a stub `ObjectApplier`.

### Integration tests

- **kind cluster** + mocked event-catalog (static HTTP server) + mocked AWS
  (localstack or stub) + feature CRD CRUD flow.
- Assert: `status.phase` transitions through `Provisioning → Ready`.
- Assert: child resource ownership (delete parent → child GC'd within 30s).
- Assert: deletion-protection annotation blocks infra teardown.

Extend `test/operator-e2e/crd-smoke.test.ts` with a `feature-crd-smoke.test.ts`
counterpart.

### Helm chart smoke test

`helm template` output for `platform-feature-crds` validated against `kubectl
--dry-run=client`. Added to the existing chart test job.

---

## 14. RBAC Additions

The operator's `ClusterRole` (in `helm/distributed-core-operator/templates/clusterrole.yaml`)
gains:

```yaml
- apiGroups: ["platform.connorhoehn.dev"]
  resources:
    - realtimechannels
    - chatrooms
    - collaborativedocuments
    - presencegroups
    - agenticpipelines
    - videohangouts
    - fileuploadendpoints
  verbs: ["get", "list", "watch", "patch", "update"]
- apiGroups: ["platform.connorhoehn.dev"]
  resources:
    - realtimechannels/status
    - chatrooms/status
    - collaborativedocuments/status
    - presencegroups/status
    - agenticpipelines/status
    - videohangouts/status
    - fileuploadendpoints/status
  verbs: ["patch", "update"]
```

Status subresource access is separate so the controller can update status
without re-triggering informer events on spec.
