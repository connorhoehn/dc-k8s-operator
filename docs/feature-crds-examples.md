# Feature CRD Examples

Concrete YAML examples for every feature CRD in `platform.connorhoehn.dev/v1alpha1`.

Status: Phase 2 shipped — RealtimeChannel (Phase 1) + ChatRoom + PresenceGroup (Phase 2) reconcilers active. Both compose child RealtimeChannel CRs via owner references.

See also:
- Design: [feature-crds-design.md](./feature-crds-design.md)
- Bundles: [event-catalog feature-bundles-design.md](https://github.com/connorhoehn/event-catalog/blob/main/docs/feature-bundles-design.md)
- App guide: [build-an-app.md](https://github.com/connorhoehn/realtime-examples/blob/main/docs/guides/build-an-app.md)

---

## Table of Contents

1. [RealtimeChannel](#1-realtimechannel)
2. [ChatRoom](#2-chatroom)
3. [PresenceGroup](#3-presencegroup)
4. [CollaborativeDocument](#4-collaborativedocument)
5. [AgenticPipeline](#5-agenticpipeline)
6. [VideoHangout](#6-videohangout)
7. [FileUploadEndpoint](#7-fileuploadendpoint)

---

## 1. RealtimeChannel — `apiVersion: platform.connorhoehn.dev/v1alpha1`

### Use case

Foundational real-time primitive for a workspace notification feed. Other feature
CRDs compose this; you can also declare one directly when you need a bare
pub/sub channel without the higher-level opinionation of ChatRoom or PresenceGroup.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: RealtimeChannel
metadata:
  name: workspace-notifications
  namespace: my-app
  annotations:
    platform.connorhoehn.dev/deletion-protection: "true"
spec:
  channelName: "notifications:workspace"   # WS namespace path on gateway
  permissions:
    publishers:
      - role:service                        # only backend services publish
    subscribers:
      - role:member
  persistence:
    enabled: true
    backend: ddb
    tableName: workspace-notification-events
    retentionDays: 30
  eventBundle: "realtime@1.0.0"
  rateLimit:
    publishesPerSecond: 200
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "DDB table verified; gateway channel registered"
      lastTransitionTime: "2026-05-21T09:14:22Z"
    - type: BundleResolved
      status: "True"
      reason: BundleFound
      message: "realtime@1.0.0 fingerprint: sha256:a1b2c3"
      lastTransitionTime: "2026-05-21T09:14:20Z"
  resources:
    gatewayChannelId: "notifications:workspace"
    schemaFingerprint: "sha256:a1b2c3"
    ddbTableArn: "arn:aws:dynamodb:us-east-1:123456789012:table/workspace-notification-events"
```

### What gets provisioned

- DDB table `workspace-notification-events` (PK: channelId, SK: eventId, TTL: 30d)
- Gateway WS namespace `notifications:workspace` registered via `ControlPlaneChannel`
- Event-catalog schema fingerprint pinned at `realtime@1.0.0` (verified at reconcile time)
- Redis rate-limiter bucket at 200 pub/s (enforced on gateway ingress)

### When ready

```
$ kubectl get realtimechannel -n my-app
NAME                       CHANNEL                      PHASE   AGE
workspace-notifications    notifications:workspace      Ready   45s
```

### Variations

**Minimal (in-memory, no persistence):**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: RealtimeChannel
metadata:
  name: ephemeral-feed
  namespace: default
spec:
  channelName: "feed:ephemeral"
  eventBundle: "realtime@1.0.0"
  permissions:
    publishers:
      - role:member
    subscribers:
      - role:member
```

**High-throughput with Redis backend:**
```yaml
spec:
  channelName: "stream:firehose"
  eventBundle: "realtime@1.0.0"
  persistence:
    enabled: true
    backend: redis
    retentionDays: 1
  rateLimit:
    publishesPerSecond: 5000
  permissions:
    publishers:
      - role:service
    subscribers:
      - role:member
```

### References

- Event bundle: `event-catalog/declarations/bundles/realtime.ts`
- Gateway service: `RealtimeChannelController` → `ControlPlaneChannel` publish
- Reconciler: `src/featurecontroller/k8s/realtimechannel/RealtimeChannelController.ts`
- Design: [feature-crds-design.md §3.1](./feature-crds-design.md)

---

## 2. ChatRoom — `apiVersion: platform.connorhoehn.dev/v1alpha1`

### Use case

Team chat room with persistent message history (90-day retention) and
moderator-only message deletion, composing a `RealtimeChannel` child resource
for the underlying pub/sub transport.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: engineering-general
  namespace: my-app
  annotations:
    platform.connorhoehn.dev/deletion-protection: "true"
spec:
  channel: "chat:engineering-general"
  persistence:
    backend: ddb
    tableName: chat-messages-engineering
    retentionDays: 90
    retainOnDelete: true               # DDB table survives CRD deletion
  eventBundle: "chat@1.0.0"
  permissions:
    publishers:
      - role:member
    subscribers:
      - role:member
  moderation:
    maxMessageLength: 4000
    bannedPatterns: []                 # future: regex list
    deleteRole: role:moderator
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "DDB table verified; child RealtimeChannel Ready"
      lastTransitionTime: "2026-05-21T10:02:11Z"
    - type: ChildChannelReady
      status: "True"
      reason: ChildReady
      message: "RealtimeChannel chat-engineering-general is Ready"
      lastTransitionTime: "2026-05-21T10:02:09Z"
    - type: BundleResolved
      status: "True"
      reason: BundleFound
      message: "chat@1.0.0 fingerprint: sha256:d4e5f6"
      lastTransitionTime: "2026-05-21T10:02:08Z"
  resources:
    table: chat-messages-engineering
    schemaFingerprint: "sha256:d4e5f6"
    realtimeChannelRef:
      name: chat-engineering-general   # synthesized child resource name
      namespace: my-app
```

### What gets provisioned

- DDB table `chat-messages-engineering` (PK: channelId, SK: messageId, TTL: 90d via DDB TTL attribute)
- Child `RealtimeChannel` named `chat-engineering-general` (owner reference set; GC'd on parent delete)
- Gateway WS namespace `chat:engineering-general` registered via child channel reconciliation
- Event-catalog schema fingerprint pinned at `chat@1.0.0`
- Moderation config (max length, delete-role) published to gateway alongside channel manifest

### When ready

```
$ kubectl get chatroom -n my-app
NAME                    CHANNEL                        PHASE   AGE
engineering-general     chat:engineering-general       Ready   2m

$ kubectl get realtimechannel -n my-app
NAME                         CHANNEL                        PHASE   AGE
chat-engineering-general     chat:engineering-general       Ready   2m
```

### Variations

**Minimal:**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: hello-room
  namespace: default
spec:
  channel: "chat:hello-room"
  eventBundle: "chat@1.0.0"
  permissions:
    publishers:
      - role:member
    subscribers:
      - role:member
```

**With audit log (separate table):**
```yaml
spec:
  channel: "chat:compliance-room"
  eventBundle: "chat@1.0.0"
  persistence:
    backend: ddb
    tableName: chat-messages-compliance
    retentionDays: 365
  moderation:
    maxMessageLength: 2000
    deleteRole: role:compliance-officer
  permissions:
    publishers:
      - role:member
    subscribers:
      - role:member
      - role:compliance-officer
```

### References

- Event bundle: `event-catalog/declarations/bundles/chat.ts`
- Gateway service: `realtime-fanout/chat/ChatService`
- Reconciler: `src/featurecontroller/k8s/chatroom/ChatRoomController.ts`
- Design: [feature-crds-design.md §3.2](./feature-crds-design.md)

---

## 3. PresenceGroup — `apiVersion: platform.connorhoehn.dev/v1alpha1`

### Use case

Workspace-level presence registry showing which users are online, composing a
`RealtimeChannel` for the presence pub/sub stream and a Redis backend for TTL-based
heartbeat tracking.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: workspace-presence
  namespace: my-app
spec:
  groupId: workspace
  channel: "presence:workspace"
  registry:
    backend: redis
    ttlSeconds: 30
    heartbeatIntervalSeconds: 10
  permissions:
    members:
      - role:member
  maxMembers: 500
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "Redis keyspace configured; child RealtimeChannel Ready"
      lastTransitionTime: "2026-05-21T10:15:44Z"
    - type: ChildChannelReady
      status: "True"
      reason: ChildReady
      message: "RealtimeChannel presence-workspace is Ready"
      lastTransitionTime: "2026-05-21T10:15:42Z"
  resources:
    redisKeyPrefix: "presence:workspace:"
    realtimeChannelRef:
      name: presence-workspace
      namespace: my-app
```

### What gets provisioned

- Redis keyspace under prefix `presence:workspace:` with ACL policy scoped to the namespace service account
- TTL policy of 30s per member key; heartbeat at 10s interval enforced by gateway presence subsystem
- Child `RealtimeChannel` named `presence-workspace` for the pub/sub event stream (GC'd on parent delete)
- Gateway presence subsystem configured with max-members cap of 500

### When ready

```
$ kubectl get presencegroup -n my-app
NAME                 CHANNEL              PHASE   MAX-MEMBERS   AGE
workspace-presence   presence:workspace   Ready   500           1m
```

### Variations

**Minimal (in-memory backend, small team):**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: small-team-presence
  namespace: default
spec:
  groupId: small-team
  channel: "presence:small-team"
  registry:
    backend: in-memory
    ttlSeconds: 60
    heartbeatIntervalSeconds: 20
  permissions:
    members:
      - role:member
  maxMembers: 25
```

**Large-room with long TTL:**
```yaml
spec:
  groupId: public-lobby
  channel: "presence:public-lobby"
  registry:
    backend: redis
    ttlSeconds: 120
    heartbeatIntervalSeconds: 30
  permissions:
    members:
      - role:guest
      - role:member
  maxMembers: 5000
```

### References

- Gateway service: `realtime-fanout/presence/PresenceService`
- Reconciler: `src/featurecontroller/k8s/presencegroup/PresenceGroupController.ts`
- Design: [feature-crds-design.md §3.4](./feature-crds-design.md)

---

## 4. CollaborativeDocument — `apiVersion: platform.connorhoehn.dev/v1alpha1`

### Use case

Y.js-backed shared document for real-time collaborative editing of project notes.
Snapshots are persisted to DDB every 30 seconds so the document survives server
restarts without full CRDT replay.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: project-notes
  namespace: my-app
  annotations:
    platform.connorhoehn.dev/deletion-protection: "true"
spec:
  documentId: project-notes
  channel: "collab:project-notes"
  persistence:
    snapshotBackend: ddb
    snapshotTableName: collab-snapshots-my-app
    snapshotIntervalSeconds: 30
    retainOnDelete: true
  wireFormat: yjs
  eventBundle: "collab@1.0.0"
  permissions:
    editors:
      - role:member
    viewers:
      - role:viewer
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "Snapshot table verified; child RealtimeChannel Ready"
      lastTransitionTime: "2026-05-21T11:00:05Z"
    - type: ChildChannelReady
      status: "True"
      reason: ChildReady
      message: "RealtimeChannel collab-project-notes is Ready"
      lastTransitionTime: "2026-05-21T11:00:03Z"
    - type: BundleResolved
      status: "True"
      reason: BundleFound
      message: "collab@1.0.0 fingerprint: sha256:g7h8i9"
      lastTransitionTime: "2026-05-21T11:00:01Z"
  resources:
    snapshotTable: collab-snapshots-my-app
    schemaFingerprint: "sha256:g7h8i9"
    realtimeChannelRef:
      name: collab-project-notes
      namespace: my-app
```

### What gets provisioned

- DDB table `collab-snapshots-my-app` (PK: documentId, SK: snapshotTimestamp) for Y.js binary snapshots
- Child `RealtimeChannel` named `collab-project-notes` for the Y.js update stream (awareness + update messages)
- Snapshot interval of 30s configured on the gateway Y.js document host via `ControlPlaneChannel`
- Editor/viewer permission split published alongside channel manifest; gateway enforces write-gating

### When ready

```
$ kubectl get collaborativedocument -n my-app
NAME            CHANNEL                 WIRE-FORMAT   PHASE   AGE
project-notes   collab:project-notes    yjs           Ready   3m
```

### Variations

**Minimal (no snapshot persistence — ephemeral, session only):**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: scratch-doc
  namespace: default
spec:
  documentId: scratch-doc
  channel: "collab:scratch-doc"
  wireFormat: yjs
  eventBundle: "collab@1.0.0"
  permissions:
    editors:
      - role:member
    viewers:
      - role:member
```

**With aggressive snapshotting (high-churn spreadsheet):**
```yaml
spec:
  documentId: budget-2026
  channel: "collab:budget-2026"
  persistence:
    snapshotBackend: ddb
    snapshotTableName: collab-snapshots-finance
    snapshotIntervalSeconds: 5
    retainOnDelete: true
  wireFormat: yjs
  eventBundle: "collab@1.0.0"
  permissions:
    editors:
      - role:finance-editor
    viewers:
      - role:finance-viewer
```

### References

- Event bundle: `event-catalog/declarations/bundles/collab.ts`
- Gateway service: `realtime-fanout/collab/CollaborativeDocumentService`
- Reconciler: `src/featurecontroller/k8s/collaborativedocument/CollaborativeDocumentController.ts`
- Design: [feature-crds-design.md §3.3](./feature-crds-design.md)

---

## 5. AgenticPipeline — `apiVersion: platform.connorhoehn.dev/v1alpha1`

> **Bundle migration note (v0.3.45):** `eventBundle: "agentic-pipeline@1.0.0"` is
> deprecated. Use `agentic-pipeline-signal@1.0.0` as the primary bundle. If the
> pipeline uses human-in-the-loop approval, also reference
> `agentic-pipeline-durable@1.0.0` for approval gate events on the durable bus.
> The CRD schema currently accepts a single `eventBundle` string; array support
> (`eventBundles: [...]`) is planned for the next CRD schema revision.

### Use case

Scheduled report-generation pipeline that runs weekday mornings at 09:00, can
also be triggered by a webhook, and writes a full audit trail to DDB with
365-day retention. No human approval required for this pipeline variant.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: report-generator
  namespace: my-app
spec:
  pipelineDefinitionRef:
    name: report-generator-v2          # name in platform-api pipeline registry
    version: "2.1.0"
  triggers:
    - type: schedule
      cron: "0 9 * * 1-5"             # weekdays at 09:00 UTC
    - type: webhook
      secretRef:
        name: report-webhook-secret    # K8s Secret with HMAC signing key
  approval:
    required: false
  audit:
    destination: ddb
    tableName: pipeline-audit-log-my-app
    retentionDays: 365
  # Primary signal bundle — WS lifecycle events (run, step, join, breakpoint)
  eventBundle: "agentic-pipeline-signal@1.0.0"
  # NOTE: no approval events needed here (approval.required: false)
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "Pipeline definition verified; audit table ready; webhook registered"
      lastTransitionTime: "2026-05-21T08:50:01Z"
    - type: PipelineDefinitionFound
      status: "True"
      reason: ProbeSuccess
      message: "platform-api confirms report-generator-v2@2.1.0 exists"
      lastTransitionTime: "2026-05-21T08:49:59Z"
    - type: BundleResolved
      status: "True"
      reason: BundleFound
      message: "agentic-pipeline-signal@1.0.0 fingerprint resolved"
      lastTransitionTime: "2026-05-21T08:49:57Z"
  resources:
    auditTable: pipeline-audit-log-my-app
    webhookRouteId: "pipeline-webhook-report-generator"
```

### What gets provisioned

- DDB table `pipeline-audit-log-my-app` (PK: pipelineRunId, SK: eventTimestamp, TTL: 365d)
- Webhook route registered on gateway with HMAC verification key from `report-webhook-secret`
- Cron trigger entry published to platform-api scheduler via `ControlPlaneChannel`
- `AgenticPipeline` manifest pushed to platform-api so the pipeline executor can look up its definition

### When ready

```
$ kubectl get agenticpipeline -n my-app
NAME               PIPELINE-DEF              VERSION   PHASE   AGE
report-generator   report-generator-v2       2.1.0     Ready   4m
```

### Variations

**Minimal (manual trigger only, no audit):**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: ad-hoc-summarizer
  namespace: default
spec:
  pipelineDefinitionRef:
    name: summarizer-v1
    version: "1.0.0"
  eventBundle: "agentic-pipeline-signal@1.0.0"
```

**With human-in-the-loop approval:**
```yaml
spec:
  pipelineDefinitionRef:
    name: deploy-promotion-v1
    version: "1.2.0"
  triggers:
    - type: webhook
      secretRef:
        name: deploy-webhook-secret
  approval:
    required: true
    approvers:
      - role:admin
    timeoutSeconds: 3600              # 1-hour window; auto-reject on timeout
  audit:
    destination: ddb
    tableName: deploy-audit-log
    retentionDays: 730
  # Signal bundle covers WS lifecycle frames.
  # agentic-pipeline-durable@1.0.0 covers approval.{requested,recorded,resolved}
  # on the durable bus — reference both once eventBundles array support lands.
  eventBundle: "agentic-pipeline-signal@1.0.0"
  # TODO(next-wave): replace with eventBundles:
  #   - agentic-pipeline-signal@1.0.0
  #   - agentic-pipeline-durable@1.0.0
```

> **Deprecated reference (do not use for new CRDs):**
> `eventBundle: "agentic-pipeline@1.0.0"` — this single bundle excluded
> approval events due to transport mismatch. Replaced by the signal/durable
> split in event-catalog v0.3.45. Old fingerprint pins remain valid but
> ec-lint-crd will emit a deprecation warning.

### References

- Event bundles: `event-catalog/src/declarations/bundles/agentic-pipeline-signal.ts`,
  `event-catalog/src/declarations/bundles/agentic-pipeline-durable.ts`
- Deprecated: `event-catalog/src/declarations/bundles/agentic-pipeline.ts`
- Platform-api service: `PipelineExecutionService` (pipeline definition lookup + run orchestration)
- Reconciler: `src/featurecontroller/k8s/agenticpipeline/AgenticPipelineController.ts`
- Design: [feature-crds-design.md §3.5](./feature-crds-design.md)

---

## 6. VideoHangout — `apiVersion: platform.connorhoehn.dev/v1alpha1`

### Use case

Persistent team standup room with a companion signaling channel. LVS manages
the actual session lifecycle; this CRD declares intent (max participants, region,
recording policy) and keeps the configuration in sync via the LVS config
endpoint. Up to 20 participants; recording off.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: team-standup
  namespace: my-app
spec:
  sessionId: team-standup             # immutable after creation
  lvsConfig:
    maxParticipants: 20
    recordingEnabled: false
    region: us-east-1
  channel: "video:team-standup"       # companion signaling channel (WS)
  permissions:
    hosts:
      - role:admin
    participants:
      - role:member
  eventBundle: "video@1.0.0"
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "LVS config pushed; signaling channel Ready"
      lastTransitionTime: "2026-05-21T13:20:30Z"
    - type: LvsConfigAccepted
      status: "True"
      reason: ConfigPushed
      message: "LVS confirmed session config for team-standup"
      lastTransitionTime: "2026-05-21T13:20:28Z"
    - type: ChildChannelReady
      status: "True"
      reason: ChildReady
      message: "RealtimeChannel video-team-standup is Ready"
      lastTransitionTime: "2026-05-21T13:20:27Z"
    - type: BundleResolved
      status: "True"
      reason: BundleFound
      message: "video@1.0.0 fingerprint: sha256:m4n5o6"
      lastTransitionTime: "2026-05-21T13:20:25Z"
  resources:
    signalingChannelRef:
      name: video-team-standup
      namespace: my-app
    schemaFingerprint: "sha256:m4n5o6"
```

### What gets provisioned

- Child `RealtimeChannel` named `video-team-standup` for WebRTC signaling (offer/answer/ICE) and in-call chat
- LVS session configuration pushed to `POST /api/sessions/config` with maxParticipants, region, recordingEnabled
- Event-catalog schema fingerprint pinned at `video@1.0.0`
- Gateway WS namespace `video:team-standup` registered for signaling traffic

Note: LVS is the execution authority for the video session itself. The operator
does not create or destroy LVS sessions — it declares their configuration.

### When ready

```
$ kubectl get videohangout -n my-app
NAME           SESSION-ID     MAX-PARTICIPANTS   RECORDING   PHASE   AGE
team-standup   team-standup   20                 false       Ready   90s
```

### Variations

**Minimal (defaults: 10 participants, no recording):**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: quick-call
  namespace: default
spec:
  sessionId: quick-call
  channel: "video:quick-call"
  eventBundle: "video@1.0.0"
  lvsConfig:
    maxParticipants: 10
    recordingEnabled: false
    region: us-east-1
  permissions:
    hosts:
      - role:admin
    participants:
      - role:member
```

**Large webinar with recording:**
```yaml
spec:
  sessionId: all-hands-q3
  channel: "video:all-hands-q3"
  lvsConfig:
    maxParticipants: 500
    recordingEnabled: true
    region: us-east-1
  permissions:
    hosts:
      - role:presenter
    participants:
      - role:member
      - role:guest
  eventBundle: "video@1.0.0"
```

### References

- Event bundle: `event-catalog/declarations/bundles/video.ts`
- LVS integration: REST push to LVS config endpoint (Path B — declarative config, not workload ownership)
- Reconciler: `src/featurecontroller/k8s/videohangout/VideoHangoutController.ts`
- Design: [feature-crds-design.md §3.6](./feature-crds-design.md)

---

## 7. FileUploadEndpoint — `apiVersion: platform.connorhoehn.dev/v1alpha1`

### Use case

S3-backed user avatar upload surface. Clients request a presigned URL from the
gateway, upload directly to S3 (max 5 MB, JPEG/PNG/WebP only), then the gateway
confirms the upload via an event. Virus scanning is disabled for avatar images;
see the variation below for a document-upload use case with scanning enabled.

### YAML

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: user-avatars
  namespace: my-app
  annotations:
    platform.connorhoehn.dev/deletion-protection: "true"
spec:
  bucket:
    name: my-app-user-avatars          # S3 / MNS bucket name (immutable)
    region: us-east-1
    backend: s3                        # s3 | mns (immutable)
    autoCreate: false                  # bucket pre-provisioned via IaC
  presignedUrl:
    ttlSeconds: 900                    # 15-minute upload window
    maxSizeBytes: 5242880              # 5 MB
    allowedMimeTypes:
      - image/jpeg
      - image/png
      - image/webp
  scan:
    enabled: false
  permissions:
    uploaders:
      - role:member
    readers:
      - role:member
  eventBundle: "file-upload@1.0.0"
status:
  phase: Ready
  conditions:
    - type: Ready
      status: "True"
      reason: Provisioned
      message: "S3 bucket verified; presigned URL route registered on gateway"
      lastTransitionTime: "2026-05-21T14:05:18Z"
    - type: BucketAccessible
      status: "True"
      reason: HeadBucketSuccess
      message: "s3://my-app-user-avatars is accessible"
      lastTransitionTime: "2026-05-21T14:05:16Z"
    - type: BundleResolved
      status: "True"
      reason: BundleFound
      message: "file-upload@1.0.0 fingerprint: sha256:p7q8r9"
      lastTransitionTime: "2026-05-21T14:05:14Z"
  resources:
    bucketArn: "arn:aws:s3:::my-app-user-avatars"
    presignedUrlServiceEndpoint: "https://gateway.example.com/api/upload/user-avatars"
    schemaFingerprint: "sha256:p7q8r9"
```

### What gets provisioned

- S3 bucket verified accessible via `HeadBucket` (or created if `spec.bucket.autoCreate: true`)
- Presigned URL service route registered on gateway at `POST /api/upload/user-avatars` (returns a presigned PUT URL with TTL 900s and enforced size/MIME constraints)
- Upload endpoint manifest published via `ControlPlaneChannel` so gateway enforces uploaders permission list
- Event-catalog schema fingerprint pinned at `file-upload@1.0.0`

### When ready

```
$ kubectl get fileuploadendpoint -n my-app
NAME           BUCKET                     BACKEND   PHASE   AGE
user-avatars   my-app-user-avatars        s3        Ready   75s
```

### Variations

**Minimal (MNS backend, no scan, small files):**
```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: thumbnail-uploads
  namespace: default
spec:
  bucket:
    name: my-app-thumbnails
    region: us-east-1
    backend: mns
    autoCreate: true
  presignedUrl:
    ttlSeconds: 300
    maxSizeBytes: 524288               # 512 KB
    allowedMimeTypes:
      - image/jpeg
      - image/png
  permissions:
    uploaders:
      - role:member
    readers:
      - role:member
  eventBundle: "file-upload@1.0.0"
```

**Document upload with ClamAV scan:**
```yaml
spec:
  bucket:
    name: my-app-documents
    region: us-east-1
    backend: s3
    autoCreate: false
  presignedUrl:
    ttlSeconds: 1800                   # 30-minute window for large docs
    maxSizeBytes: 52428800             # 50 MB
    allowedMimeTypes:
      - application/pdf
      - application/vnd.openxmlformats-officedocument.wordprocessingml.document
  scan:
    enabled: true
    provider: clamav
    quarantinePrefix: quarantine/
  permissions:
    uploaders:
      - role:member
    readers:
      - role:member
      - role:admin
  eventBundle: "file-upload@1.0.0"
```

### References

- Event bundle: `event-catalog/declarations/bundles/file-upload.ts`
- Gateway service: `FileUploadService` (presigned URL generation + upload confirmation events)
- Reconciler: `src/featurecontroller/k8s/fileuploadendpoint/FileUploadEndpointController.ts`
- Design: [feature-crds-design.md §3.7](./feature-crds-design.md)

---

## Phase 2 — Composition via Owner References

Both `ChatRoom` and `PresenceGroup` synthesize a child `RealtimeChannel` CR.
The owner reference means K8s GC cascades: deleting the parent deletes the child.

### ChatRoom + auto-synthesized RealtimeChannel

Apply the parent:

```bash
kubectl apply -f - <<EOF
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: engineering-general
  namespace: my-app
spec:
  channel: "chat:engineering-general"
  eventBundle: "chat@1.0.0"
  permissions:
    publishers:
      - role:member
    subscribers:
      - role:member
  persistence:
    backend: ddb
    tableName: chat-messages-engineering
    retentionDays: 90
  moderation:
    maxMessageLength: 4000
    deleteRole: role:moderator
EOF
```

Watch both resources:

```bash
$ kubectl get chatroom,realtimechannel -n my-app

NAME                                           CHANNEL                        PHASE               AGE
chatroom.platform.connorhoehn.dev/engineering-general  chat:engineering-general  WaitingForChannel   2s

NAME                                                             CHANNEL                        PHASE         AGE
realtimechannel.platform.connorhoehn.dev/engineering-general-channel  chat:engineering-general  Provisioning  1s

# After child channel is Ready:
$ kubectl get chatroom,realtimechannel -n my-app

NAME                                           CHANNEL                        PHASE   AGE
chatroom.platform.connorhoehn.dev/engineering-general  chat:engineering-general  Ready   15s

NAME                                                             CHANNEL                        PHASE   AGE
realtimechannel.platform.connorhoehn.dev/engineering-general-channel  chat:engineering-general  Ready   14s
```

Verify owner reference cascade (delete parent → child GC'd):

```bash
kubectl delete chatroom engineering-general -n my-app
# K8s GC removes engineering-general-channel RealtimeChannel automatically.
```

### PresenceGroup + auto-synthesized RealtimeChannel

```bash
kubectl apply -f - <<EOF
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: workspace-presence
  namespace: my-app
spec:
  channel: "presence:workspace"
  eventBundle: "presence@1.0.0"
  heartbeatInterval: 10000
  staleTimeout: 30000
  maxMembers: 500
EOF
```

Watch both resources:

```bash
$ kubectl get presencegroup,realtimechannel -n my-app

NAME                                                 CHANNEL              PHASE   MAX-MEMBERS   AGE
presencegroup.platform.connorhoehn.dev/workspace-presence  presence:workspace  Ready   500           20s

NAME                                                            CHANNEL              PHASE   AGE
realtimechannel.platform.connorhoehn.dev/workspace-presence-channel  presence:workspace  Ready   19s
```

The child `RealtimeChannel` is named `{presencegroup-name}-channel` and carries an
`ownerReference` pointing back to the `PresenceGroup` with `controller: true` and
`blockOwnerDeletion: true`. The presence config (heartbeat, stale timeout, maxMembers)
is published to the ControlPlane alongside the child channel manifest.
