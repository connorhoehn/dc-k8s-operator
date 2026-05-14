# Spin-off Quickstart — Five Minutes to a Running Workload

> **Goal**: Start from zero and see your service reconciled by the
> distributed-core operator in under five minutes.

---

## Prerequisites

| Tool | Version | Check |
|---|---|---|
| `colima` (or Docker Desktop) | any | `colima status` |
| `kubectl` | ≥ 1.28 | `kubectl version --client` |
| `helm` | ≥ 3.14 | `helm version` |
| `tilt` | ≥ 0.33 | `tilt version` |
| distributed-core `tilt up` running | — | http://localhost:10350 |

---

## Step 1 — Copy the skeleton

```bash
cp -r examples/spin-off-skeleton/ ../my-service
cd ../my-service
```

---

## Step 2 — Edit three values

Open `helm/my-service/values.yaml` and change:

```yaml
image:
  repository: "registry.example.com/my-service"   # ← your registry path
owner: "platform-team"                             # ← your team name
description: "What this service does."             # ← one-liner
```

Open `Dockerfile` and update the three `LABEL` lines to match:

```dockerfile
LABEL core.distributed.dev/workload="my-service"
LABEL core.distributed.dev/api-version="0.1.0"
LABEL core.distributed.dev/owner="platform-team"
```

Open `Tiltfile` and set the two constants at the top:

```python
CHART  = './helm/my-service'
IMAGE  = 'registry.example.com/my-service'
```

---

## Step 3 — tilt up

```bash
tilt up
```

Tilt will:
1. Build the container image locally.
2. Install the Helm chart into the `distributed-core` namespace.
3. The operator watches for the new `Workload` CR and creates a `Deployment`.

Open the Tilt UI at http://localhost:10350 — you should see your service
listed alongside `distributed-core-operator`.

---

## Step 4 — Verify the Workload reconciled

```bash
# Workload CR exists and has status
kubectl get workload my-service -n distributed-core -o yaml | grep -A5 status

# Deployment was created by the operator
kubectl get deployment my-service -n distributed-core

# Pod is running
kubectl get pods -n distributed-core -l core.distributed.dev/workload=my-service
```

---

## Step 5 — Hit the endpoints

```bash
# Health probe (should return 200 ok)
curl http://localhost:8080/healthz

# Prometheus metrics (should include dc_up 1)
curl http://localhost:9090/metrics | grep dc_up
```

---

## What you built

| File | Purpose |
|---|---|
| `helm/my-service/templates/workload.yaml` | The CR the operator watches |
| `Dockerfile` | Multi-stage build with OCI labels and non-root user |
| `src/index.ts` | `/healthz` (200/503) + `/metrics` wired to `MetricsRegistry` |
| `Tiltfile` | Hot-reload image build + Helm install |

---

## Next steps

- **Go stateful**: uncomment `stateful: true` and `storage:` in
  `helm/my-service/templates/workload.yaml`.
- **Add a ResourceClaim**: declare Redis/SQS dependencies instead of
  running them in-process (see `docs/integration/spin-off.md` §7).
- **Override probes**: if your service uses a different health path or
  port, add a `spec.probes` block (see `docs/integration/spin-off.md`
  §5).
- **Full spec reference**: `docs/integration/spin-off.md`
- **Joining another repo's Tilt session**: `docs/dev/tiltfile-extension.md`
