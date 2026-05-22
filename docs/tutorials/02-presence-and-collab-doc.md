# Tutorial 02: Presence + Collaborative Document

In 10 minutes you will:

1. Reuse the kind cluster and operator from Tutorial 01
2. Apply a `PresenceGroup` CR alongside the existing `ChatRoom`
3. See two browser tabs with live presence avatars (who's online)
4. Apply a `CollaborativeDocument` CR — Phase 3 future state — and understand
   what it will provision when the reconciler ships

---

> ## Implementation Status
>
> - **PresenceGroup**: Shipped (operator Phase 2). Steps 1–3 work today.
> - **CollaborativeDocument**: Schema designed, reconciler not yet implemented
>   (Phase 3 work). Steps 4–6 show the intended UX once Phase 3 ships.
>
> See [feature-crds-design.md](../feature-crds-design.md) for the full schema
> reference for both CRDs.

---

## Prerequisites

- **Tutorial 01 completed.** Your kind cluster (`capability-platform-tutorial`)
  is up, the operator is running, and `hello-room` (`ChatRoom`) is in `Ready`
  phase.
- Backing services (Redis + DynamoDB Local) still running from Tutorial 01.
- Gateway (`npm run dev:gw`) and frontend (`npm run dev` in `frontend/`) still
  running on ports 8080 and 15174 respectively.
- Two browser windows open to **http://localhost:15174/chat-demo**.

If you tore down your cluster since Tutorial 01, re-run Steps 1–7 from that
tutorial before continuing here.

---

## Step 1 — Apply a PresenceGroup CR

A `PresenceGroup` declares a presence namespace on the gateway: which WS channel
carries presence updates, what heartbeat interval clients must respect, and how
long a member can be silent before being marked stale.

Apply a presence group for the same `chat:hello-room` channel used in Tutorial 01:

```bash
kubectl apply -f - <<'EOF'
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: hello-presence
  namespace: default
spec:
  channel: "chat:hello-room"
  eventBundle: "presence@1.0.0"
  heartbeatInterval: 15000
  staleTimeout: 45000
  maxMembers: 50
EOF
```

Expected output:

```
presencegroup.platform.connorhoehn.dev/hello-presence created
```

---

## Step 2 — Watch the PresenceGroup reconcile

```bash
kubectl get presencegroup hello-presence -w
```

You should see:

```
NAME              CHANNEL           PHASE         BUNDLE           AGE
hello-presence    chat:hello-room   Pending       presence@1.0.0   0s
hello-presence    chat:hello-room   Provisioning  presence@1.0.0   1s
hello-presence    chat:hello-room   WaitingForChannel  presence@1.0.0  2s
hello-presence    chat:hello-room   Ready         presence@1.0.0   7s
```

> `WaitingForChannel` is normal — the operator synthesizes a child
> `RealtimeChannel` for the presence pub/sub stream and waits for it to reach
> `Ready` before declaring the `PresenceGroup` ready.

Inspect the full status:

```bash
kubectl describe presencegroup hello-presence
```

In the `Status` section look for:

```
Phase:  Ready
Conditions:
  Type                    Status  Reason              Message
  Ready                   True    Reconciled          PresenceGroup provisioned; child RealtimeChannel Ready
  ChildChannelReady       True    ChildReady          RealtimeChannel "hello-presence-channel" is Ready
  BundleResolved          True    BundleResolved      Fingerprint: sha256:...
  ControlPlanePublished   True    Published           Manifest published for PresenceGroup "hello-presence"
Resources:
  Realtimechannel Ref:
    Name:       hello-presence-channel
    Namespace:  default
  Presence Config Key:    presence:chat:hello-room
```

Verify the child `RealtimeChannel` was synthesized:

```bash
kubectl get presencegroup,realtimechannel -n default
```

Expected (alongside the channel from Tutorial 01):

```
NAME                                              CHANNEL           PHASE   BUNDLE           AGE
presencegroup.platform.connorhoehn.dev/hello-presence  chat:hello-room  Ready  presence@1.0.0  30s

NAME                                                     CHANNEL           PHASE   AGE
realtimechannel.platform.connorhoehn.dev/hello-room-channel      chat:hello-room  Ready   5m
realtimechannel.platform.connorhoehn.dev/hello-presence-channel  chat:hello-room  Ready   29s
```

Operator log lines to look for:

```
Reconciling PresenceGroup hello-presence
Created child RealtimeChannel hello-presence-channel
Published presence config to ControlPlane key presence:chat:hello-room
Status: Ready
```

---

## Step 3 — Verify presence wiring in two browser tabs

Navigate to **http://localhost:15174/chat-demo** in **two separate browser windows**
(or a normal window and a private/incognito window so each gets a distinct session).

What you should see:

1. **Presence avatars appear.** Within a few seconds of both windows loading, each
   tab shows the other user in the presence roster (avatar strip or member list,
   depending on your frontend version).

2. **Status changes propagate.** If the frontend exposes a status selector (e.g.
   `Active / Away`), toggling it in window 1 should update window 2's display
   within the `heartbeatInterval` you configured (15 000 ms in Step 1).

3. **Disconnect transition.** Close (or navigate away from) window 2. After
   `staleTimeout` ms (45 000 ms), window 1 should show the other member as
   offline or remove them from the roster.

> **Tip — using `chat:hello-room` vs `chat:demo-room`:** The `/chat-demo` page
> defaults to `chat:demo-room`. To target the `PresenceGroup`'s configured
> channel (`chat:hello-room`), edit
> `frontend/src/pages/ChatDemoPage.tsx` and change
> `useState('chat:demo-room')` → `useState('chat:hello-room')`. The presence
> data flows over Redis pub/sub; the CR channel name is what the gateway uses
> to key the registry. Mismatched names will show no presence data.

Verify Redis presence keys directly:

```bash
redis-cli -h localhost keys "presence:chat:hello-room:*"
```

Expected: one key per connected client, e.g.:

```
presence:chat:hello-room:session-abc123
presence:chat:hello-room:session-def456
```

Each key expires after `staleTimeout` ms if the client stops heartbeating.

---

## Step 4 — Apply a CollaborativeDocument CR (FUTURE STATE)

> **Phase 3 — not yet implemented.** The `CollaborativeDocument` CRD schema is
> defined and the Helm chart template exists, but the reconciler
> (`CollaborativeDocumentController`) has not shipped yet. Applying this CR
> today will create the object in Kubernetes but no reconciliation will happen
> — the operator has no controller registered for this kind.
>
> This step shows the intended configuration so you can plan your implementation
> and understand what the reconciler will provision.

Apply the CR:

```bash
kubectl apply -f - <<'EOF'
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: hello-doc
  namespace: default
spec:
  channel: "docs:hello-doc"
  eventBundle: "crdt-document@1.0.0"
  snapshotStore:
    backend: ddb
    tableName: doc-snapshots-hello-doc
    checkpointIntervalMs: 30000
  permissions:
    editors:
      - role:member
    viewers:
      - role:viewer
EOF
```

Expected output:

```
collaborativedocument.platform.connorhoehn.dev/hello-doc created
```

Check the object exists in the API server:

```bash
kubectl get collaborativedocument hello-doc -o yaml
```

The `status` section will be empty or absent — no reconciler has processed it:

```yaml
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: hello-doc
  namespace: default
  ...
spec:
  channel: docs:hello-doc
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: ddb
    tableName: doc-snapshots-hello-doc
    checkpointIntervalMs: 30000
  ...
status: {}
```

**What the reconciler WILL provision when Phase 3 ships:**

| Action | Detail |
|--------|--------|
| Synthesize child `RealtimeChannel` | Channel `docs:hello-doc` for Y.js update deltas |
| Provision DDB snapshot table | `doc-snapshots-hello-doc` with TTL on snapshot items |
| Configure snapshot interval | `checkpointIntervalMs: 30000` — gateway saves a Y.js state vector every 30 s |
| Register event bundle | `crdt-document@1.0.0` fingerprinted via event-catalog |
| Publish manifest | `ControlPlaneClient.publish(...)` → gateway wires Y.js wire protocol |
| Status transitions | `Pending → Provisioning → WaitingForChannel → Ready` |

---

## Step 5 — Test the collaborative editor (FUTURE STATE)

> **Phase 3 — frontend route not yet implemented.** The steps below describe the
> intended UX. The `/doc-editor` route does not exist in the current frontend.
> This section is a specification for what Tutorial 02 will demonstrate once
> Phase 3 ships.

Once the reconciler and frontend route are implemented:

1. Navigate to **http://localhost:15174/doc-editor?doc=hello-doc** in two browser
   windows.
2. The editor connects to the gateway over WebSocket on channel `docs:hello-doc`.
3. Type text in window 1. Characters appear in window 2 within ~50 ms via the
   Y.js update relay.
4. Cursor awareness: each window shows a colored cursor indicating where the other
   user is editing.
5. The gateway emits Y.js state vectors to DDB every 30 seconds (per
   `checkpointIntervalMs`). You can inspect snapshots:

```bash
aws dynamodb scan \
  --table-name doc-snapshots-hello-doc \
  --endpoint-url http://localhost:8000 \
  --region us-east-1 \
  --no-sign-request \
  --query 'Items[*].{docId:docId.S, savedAt:savedAt.S}'
```

---

## Step 6 — Persistence verification (FUTURE STATE)

> **Phase 3 — requires the reconciler to be shipped.**

Once Phase 3 ships:

1. Refresh both browser tabs.
2. Document content survives the refresh — the gateway loads the latest Y.js
   snapshot from `doc-snapshots-hello-doc` on channel join.
3. The editor status badge shows the last-saved timestamp (from the most recent
   DDB snapshot item).
4. If both tabs are offline for longer than `checkpointIntervalMs`, the next
   join replays from the last persisted snapshot — no content is lost.

---

## Step 7 — Clean up

Delete the `PresenceGroup`:

```bash
kubectl delete presencegroup hello-presence
```

Verify cascade — the child `RealtimeChannel` is garbage-collected via owner reference:

```bash
kubectl get realtimechannel -n default
# hello-presence-channel should be gone within a few seconds
```

Delete the `CollaborativeDocument` (cleanup only — no reconciler ran):

```bash
kubectl delete collaborativedocument hello-doc
```

If you want to also clean up Tutorial 01 resources:

```bash
kubectl delete chatroom hello-room
kubectl get realtimechannel -n default   # hello-room-channel also GC'd
```

To tear down everything (operator, cluster, backing services):

```bash
kind delete cluster --name capability-platform-tutorial

cd /path/to/websocket-gateway
docker compose -f docker-compose.local.yml down
```

---

## Troubleshooting

### PresenceGroup stuck in `Pending`

The reconciler has not processed the watch event yet. Wait 5 seconds and recheck.
If it remains stuck:

```bash
kubectl describe presencegroup hello-presence   # check Events section
```

Common causes:
- CRD not installed: `kubectl get crd presencegroups.platform.connorhoehn.dev` — if
  missing, re-run the `helm install platform-feature-crds` command from Tutorial 01
  Step 3.
- Operator not running as leader: confirm you see
  `[Manager] leader acquired — starting informers` in the operator terminal.
- Operator was started before this CRD was applied: restart the operator process
  so the informer for `PresenceGroup` is wired.

### Two browser tabs don't see each other in presence

The gateway presence registry and the `PresenceGroup` CR must agree on the channel name.

1. Confirm the channel in the `spec` matches what the frontend passes to `GatewaySocketProvider`:
   ```bash
   kubectl get presencegroup hello-presence -o jsonpath='{.spec.channel}'
   ```
2. Check Redis for live presence keys:
   ```bash
   redis-cli -h localhost keys "presence:*"
   ```
   If empty, the gateway is either not running or clients are joining a different channel.
3. Verify `REDIS_URL` in the operator startup matches the Redis URL used by the
   gateway (`REDIS_ENDPOINT` + `REDIS_PORT`). Both must point at the same Redis
   instance.

### PresenceGroup reaches `Failed` with reason `BundleNotFound`

The operator could not resolve `presence@1.0.0` from the event-catalog service.

Options:
1. Start event-catalog locally and set `EVENT_CATALOG_URL` to point at it.
2. Use a bundle name your running event-catalog instance recognizes.
3. As a short-term workaround, restart the operator with `INFRA_DRY_RUN=true` —
   bundle resolution still runs, but infra calls are skipped.

### `ControlPlanePublished: False` on PresenceGroup

The operator failed to publish the presence manifest to Redis. Verify:

```bash
redis-cli -h localhost ping   # should return PONG
```

Then check the operator log for `ControlPlaneClient` errors. Confirm `REDIS_URL`
in the operator environment is correct and reachable from the operator process.

### CollaborativeDocument has no status after apply

This is expected in the current implementation. The `CollaborativeDocumentController`
reconciler has not shipped yet (Phase 3). The CR is stored in the API server but
nothing processes it. See the implementation status callout at the top of this tutorial.

### Awareness cursors flickering (future state)

Once Phase 3 ships, cursor flicker usually indicates `heartbeatInterval` is too long
relative to the client's network RTT. Try reducing `heartbeatInterval` in the
`PresenceGroup` spec to `5000` (5 seconds) and observe whether the flicker resolves.

Cursor position updates are sent over the Y.js awareness protocol, separate from
document updates. If the document syncs correctly but cursors still flicker, check
the gateway presence log for excessive stale-eviction events.

### Document not loading after refresh (future state)

If the editor loads blank after a refresh once Phase 3 ships:

1. Confirm the DDB snapshot table exists and has items:
   ```bash
   aws dynamodb scan \
     --table-name doc-snapshots-hello-doc \
     --endpoint-url http://localhost:8000 \
     --region us-east-1 \
     --no-sign-request \
     --select COUNT
   ```
2. If count is 0, the gateway may not have reached the first `checkpointIntervalMs`
   boundary. Wait 30 seconds, make an edit, wait again, then refresh.
3. Confirm `INFRA_DRY_RUN` is not set on the operator — dry-run mode skips DDB
   table creation, so the snapshot table never exists.

---

## Next Steps

- **Tutorial 03** — Declare an `AgenticPipeline` CR, trigger the OrgIQ researcher
  pipeline via webhook, resolve an approval gate, and observe step events stream
  to the gateway in real time. See `docs/tutorials/03-agentic-pipeline.md`.
- **Tutorial 04** — Wire a `FileUploadEndpoint` CR for presigned S3 uploads with
  optional scan policy.
- **CRD schema reference** — `crds/presencegroup/schema.yaml` for the full
  `PresenceGroup` field catalogue. The `CollaborativeDocument` schema lives in
  `docs/feature-crds-design.md` §3.3 (not yet promoted to `crds/`).
- **Feature CRD design** — `docs/feature-crds-design.md` covers the full
  reconciliation flow, common spec patterns, and open questions for all Phase 3+
  CRDs.
