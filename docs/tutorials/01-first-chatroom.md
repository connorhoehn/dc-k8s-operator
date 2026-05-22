# Tutorial 01: Your First ChatRoom

In 10 minutes you will:

1. Spin up a kind cluster with Redis and DynamoDB Local
2. Install the operator CRDs and start the operator out-of-cluster
3. Apply a `ChatRoom` CR and watch it reconcile to `Ready`
4. Open the gateway chat demo in two browser tabs and send a message

---

## Prerequisites

| Tool | Minimum version | Install |
|------|-----------------|---------|
| Docker | 24+ | docker.com |
| kind | any | `brew install kind` |
| kubectl | 1.28+ | `brew install kubectl` |
| Helm | 3.12+ | `brew install helm` |
| Node | 20+ | `brew install node` |

You also need the two sibling repos checked out side-by-side:

```
Projects/
  distributed-core/   # peer library — must be built first
  dc-k8s-operator/    # this repo
  websocket-gateway/  # gateway runtime
```

---

## Step 1 — Build the operator

```bash
# 1a. Build the peer library (operator imports it).
cd /path/to/distributed-core
npm install && npm run build

# 1b. Build the operator.
cd /path/to/dc-k8s-operator
npm install && npm run build
```

Expected output from `npm run build`:

```
> tsc
# (no errors; dist/ is populated)
```

---

## Step 2 — Start backing services

The gateway needs Redis and DynamoDB Local. The simplest path is the gateway's
self-contained compose file, which starts both:

```bash
cd /path/to/websocket-gateway
docker compose -f docker-compose.local.yml up redis dynamodb -d
```

Verify both are up:

```bash
docker ps --filter "name=local-redis" --filter "name=dynamodb" --format "table {{.Names}}\t{{.Status}}"
```

Expected:

```
NAMES             STATUS
dynamodb          Up N seconds
local-redis       Up N seconds
```

---

## Step 3 — Create a kind cluster and install the CRDs

```bash
kind create cluster --name capability-platform-tutorial
export KUBECONFIG="$(kind get kubeconfig-path --name capability-platform-tutorial 2>/dev/null || echo ~/.kube/config)"
kubectl config use-context kind-capability-platform-tutorial
```

Install the operator CRDs (includes `Workload`, `Application`, `ScalingPolicy`, `ResourceClaim`)
and then the platform feature CRDs (`ChatRoom`, `RealtimeChannel`, `PresenceGroup`):

```bash
cd /path/to/dc-k8s-operator

# Operator CRDs (embedded in the operator chart)
helm install dcore-operator ./helm/distributed-core-operator \
  --namespace dcore-system --create-namespace \
  --set crds.install=true

# Platform feature CRDs (ChatRoom / RealtimeChannel / PresenceGroup)
helm install platform-feature-crds ./helm/platform-feature-crds \
  --namespace dcore-system
```

Verify:

```bash
kubectl get crd | grep -E 'platform.connorhoehn.dev|distributed-core.dev'
```

Expected (partial):

```
chatrooms.platform.connorhoehn.dev                        2026-05-22T...
realtimechannels.platform.connorhoehn.dev                 2026-05-22T...
presencegroups.platform.connorhoehn.dev                   2026-05-22T...
workloads.distributed-core.dev                            2026-05-22T...
```

Wait for all CRDs to be `Established`:

```bash
kubectl wait crd chatrooms.platform.connorhoehn.dev \
  realtimechannels.platform.connorhoehn.dev \
  --for=condition=Established --timeout=60s
```

---

## Step 4 — Start the operator out-of-cluster

Run the operator locally, pointed at the kind cluster and your local Redis:

```bash
cd /path/to/dc-k8s-operator

KUBECONFIG="$(kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null; kubectl config view --minify --raw | grep -o '/tmp/[^ ]*' | head -1)" \
OPERATOR_NAMESPACE=default \
LEADER_ELECTION=false \
REDIS_URL=redis://localhost:6379 \
EVENT_CATALOG_URL=http://localhost:4000 \
INFRA_DRY_RUN=true \
node dist/controlplane/operator/cmd/operator.js
```

> **INFRA_DRY_RUN=true** tells the operator to skip real AWS DDB calls — it logs
> what it *would* create instead. Remove this flag (and wire a real DDB client)
> when you want actual table provisioning.
>
> **EVENT_CATALOG_URL** is used to resolve the `eventBundle` field. If you don't
> have event-catalog running locally, the `BundleResolved` condition will fail
> and the ChatRoom will land in `Failed` phase. Either start event-catalog, or
> see the troubleshooting section below for how to proceed without it.
>
> **LEADER_ELECTION=false** is correct for a single out-of-cluster instance; the
> operator becomes leader immediately without fighting over a Lease.

Expected startup log lines:

```json
{"level":"info","msg":"operator starting","config":{"namespace":"default","leaderElection":false,...}}
{"level":"info","msg":"[Manager] leader acquired — starting informers"}
{"level":"info","msg":"[Manager] informers started"}
```

Leave this terminal running. Open a new terminal for the next steps.

---

## Step 5 — Apply the ChatRoom CR

```bash
kubectl apply -f - <<'EOF'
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
EOF
```

Expected output:

```
chatroom.platform.connorhoehn.dev/hello-room created
```

---

## Step 6 — Watch the reconciler

Watch the ChatRoom phase progress:

```bash
kubectl get chatroom hello-room -w
```

You should see the phase transition through:

```
NAME         CHANNEL           PHASE        BUNDLE        AGE
hello-room   chat:hello-room   Pending      chat@1.0.0    0s
hello-room   chat:hello-room   Provisioning chat@1.0.0    1s
hello-room   chat:hello-room   WaitingForChannel chat@1.0.0  2s
hello-room   chat:hello-room   Ready        chat@1.0.0    8s
```

> `WaitingForChannel` is normal — the operator creates a child `RealtimeChannel`
> and waits for it to reach `Ready` before proceeding. Both usually flip to
> `Ready` within a few seconds.

Inspect the full status:

```bash
kubectl describe chatroom hello-room
```

In the `Status` section, look for:

```
Phase:  Ready
Conditions:
  Type                    Status  Reason              Message
  Ready                   True    Reconciled          ChatRoom provisioned; child RealtimeChannel Ready
  ChildChannelReady       True    ChildReady          RealtimeChannel "hello-room-channel" is Ready
  InfraProvisioned        True    NoPersistence       No DDB persistence configured
  BundleResolved          True    BundleResolved      Fingerprint: sha256:...
  ControlPlanePublished   True    Published           Manifest published for ChatRoom "hello-room"
Resources:
  Realtimechannel Ref:
    Name:       hello-room-channel
    Namespace:  default
```

Verify the child `RealtimeChannel` was synthesised:

```bash
kubectl get chatroom,realtimechannel -n default
```

Expected:

```
NAME                                       CHANNEL           PHASE   BUNDLE        AGE
chatroom.platform.connorhoehn.dev/hello-room  chat:hello-room  Ready  chat@1.0.0   30s

NAME                                                  CHANNEL           PHASE   AGE
realtimechannel.platform.connorhoehn.dev/hello-room-channel  chat:hello-room  Ready   29s
```

Operator log lines to look for (in the terminal from Step 4):

```
Reconciling ChatRoom hello-room
Created child RealtimeChannel hello-room-channel
Published config to ControlPlane key ChatRoom/default/hello-room
Status: Ready
```

---

## Step 7 — Start the gateway

In a new terminal, start the gateway with auth disabled and pointing at your local services:

```bash
cd /path/to/websocket-gateway
npm run dev:gw
```

The `dev:gw` script sets:

- `REDIS_ENDPOINT=localhost` / `REDIS_PORT=6379`
- `LOCALSTACK_ENDPOINT=http://localhost:8000`
- `SKIP_AUTH=true` (no Cognito required)
- `AWS_REGION=us-east-1`

Gateway listens on port `8080` by default (`PORT` env var).

Expected log line:

```
{"level":"info","msg":"HTTP server listening (initializing services)","port":8080}
```

---

## Step 8 — Open the gateway chat demo in two browser tabs

In a separate terminal, start the frontend dev server:

```bash
cd /path/to/websocket-gateway/frontend
npm run dev
```

The Vite dev server starts on port `15174`.

Navigate to **http://localhost:15174/chat-demo** in **two separate browser windows**.

The `/chat-demo` route renders a standalone `ChatDemoPage` that connects its own
`GatewaySocketProvider` to `ws://localhost:8080`. It is hardwired to channel
`chat:demo-room` in the page component. To use `chat:hello-room` instead, you can:

- Edit `frontend/src/pages/ChatDemoPage.tsx` line with `useState('chat:demo-room')`
  → `useState('chat:hello-room')`, or
- Use `chat:demo-room` as-is (the operator manages `hello-room`; the demo page
  channel name is just the WS namespace you join — it doesn't require a CR to
  exist for messages to flow through Redis pub/sub).

---

## Step 9 — Send a message

In browser window 1:

1. Type "Hello platform" in the message input.
2. Click **Send** (or press Enter).

You should see "Hello platform" appear immediately in window 1 and within
under 100 ms in window 2 via the Redis pub/sub relay.

---

## Step 10 — Verify the child RealtimeChannel owner reference

The child `RealtimeChannel` carries an owner reference back to the `ChatRoom`.
Kubernetes garbage-collects it automatically when the parent is deleted:

```bash
kubectl get realtimechannel hello-room-channel -o jsonpath='{.metadata.ownerReferences}' | python3 -m json.tool
```

Expected:

```json
[
  {
    "apiVersion": "platform.connorhoehn.dev/v1alpha1",
    "blockOwnerDeletion": true,
    "controller": true,
    "kind": "ChatRoom",
    "name": "hello-room",
    "uid": "<uid>"
  }
]
```

---

## Step 11 — (Optional) Verify DDB persistence

To enable real DDB persistence, add `spec.persistence` to the CR:

```bash
kubectl apply -f - <<'EOF'
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: hello-room
  namespace: default
spec:
  channel: "chat:hello-room"
  eventBundle: "chat@1.0.0"
  persistence:
    backend: ddb
    retentionDays: 7
  permissions:
    publishers:
      - role:member
    subscribers:
      - role:member
EOF
```

> Remove `INFRA_DRY_RUN=true` from the operator launch command when doing this.
> The default DDB table name is `chatroom-default-hello-room` (pattern:
> `chatroom-{namespace}-{name}`).

Verify the table via DynamoDB Local:

```bash
aws dynamodb describe-table \
  --table-name chatroom-default-hello-room \
  --endpoint-url http://localhost:8000 \
  --region us-east-1 \
  --no-sign-request \
  --query 'Table.TableStatus'
```

Expected: `"ACTIVE"`

---

## Step 12 — Clean up

Delete the ChatRoom:

```bash
kubectl delete chatroom hello-room
```

Verify cascade:

```bash
kubectl get chatroom            # gone
kubectl get realtimechannel     # hello-room-channel GC'd via owner reference
```

Tear down the kind cluster:

```bash
kind delete cluster --name capability-platform-tutorial
```

Stop backing services:

```bash
cd /path/to/websocket-gateway
docker compose -f docker-compose.local.yml down
```

---

## Troubleshooting

### ChatRoom stuck in `Pending`

The informer has not delivered the watch event yet. Wait 5 seconds and re-check.
If still stuck:

```bash
kubectl describe chatroom hello-room   # look at Events section
```

Check operator logs for errors. Common causes:

- CRDs not established: `kubectl get crd | grep platform.connorhoehn.dev` — if
  missing, re-run the `helm install platform-feature-crds` command from Step 3.
- Operator not running as leader: confirm you see
  `[Manager] leader acquired — starting informers` in the operator terminal.

### ChatRoom stuck in `WaitingForChannel`

The child `RealtimeChannel` is not reaching `Ready`. Check its status:

```bash
kubectl describe realtimechannel hello-room-channel
```

The `RealtimeChannelController` reconciles independently. Check operator logs for
lines referencing `realtime-channel`. Common causes:

- `BundleResolved: False` with reason `BundleNotFound` — event-catalog is not
  reachable at `EVENT_CATALOG_URL`. Either start event-catalog, or temporarily
  use a valid bundle name that the catalog recognises.

### ChatRoom reaches `Failed` with reason `BundleNotFound`

The operator calls event-catalog to resolve `spec.eventBundle`. If the service is
not running at `EVENT_CATALOG_URL`, every reconcile fails at the bundle-resolution
step.

Options:
1. Start event-catalog locally and point `EVENT_CATALOG_URL` at it.
2. Use a bundle name that your running event-catalog instance knows (e.g. `realtime@1.0.0`).

### `ControlPlanePublished: False`

The operator failed to publish the feature manifest to Redis. Verify Redis is
reachable from the operator process:

```bash
redis-cli -h localhost ping   # should return PONG
```

If `REDIS_URL` is pointing at the wrong address, restart the operator with the
correct value.

### ChatRoom `Ready` but messages don't appear in the browser

The gateway's Redis pub/sub and the operator use the same Redis instance. Check:

1. Gateway is running (`npm run dev:gw`) and logs show the WebSocket server started.
2. Both browser tabs show the same channel in the `GatewaySocketProvider`.
3. `REDIS_ENDPOINT=localhost` in the gateway matches the Redis container port
   (`6379`). If Docker Compose remapped the port, adjust accordingly.

### DDB table not created

When `INFRA_DRY_RUN=true`, the operator logs the table it *would* create but
does not make a real AWS call. Remove that env var to enable real provisioning.
If the DDB client is still the Phase 1 stub (see `operator.ts` comments), real
table creation requires wiring `@aws-sdk/client-dynamodb` in place of the
no-op stub.

---

## Next steps

- **Tutorial 02** — Add a `PresenceGroup` and see the online-member roster in
  the chat demo.
- **Tutorial 03** — Declare an `AgenticPipeline` CR and trigger it via webhook.
- **Tutorial 04** — Wire a `FileUploadEndpoint` CR for presigned S3 uploads.
- **Helm values reference** — `helm/distributed-core-operator/values.yaml` for
  all operator tuning knobs (leader election, metrics ports, network policy).
- **CRD schema reference** — `crds/chatroom/schema.yaml` and
  `crds/realtimechannel/schema.yaml` for the full field catalogue.
