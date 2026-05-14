# Tiltfile Extension Recipe — Joining the distributed-core Tilt Session

> **Audience**: Developers on a sibling repo (e.g. `websocket-gateway`,
> `live-video-streaming`) that depends on `distributed-core`. This guide
> shows how to wire your repo's `Tiltfile` so that `tilt up` in your
> repo starts your service inside the same Colima cluster where the
> distributed-core operator is already running.

---

## Prerequisites

| Requirement | How to check |
|---|---|
| Colima running | `colima status` |
| distributed-core `tilt up` already running | http://localhost:10350 shows operator healthy |
| Your repo has `helm/<repo-name>/` chart | See `docs/integration/spin-off.md` §1 |
| `tilt` ≥ 0.33 | `tilt version` |

---

## 1. Minimal Tiltfile

Copy this to the root of your sibling repo and adjust the three
constants at the top:

```python
# Tiltfile — sibling repo joining the distributed-core Tilt session

load('ext://helm_resource', 'helm_resource')

CHART  = './helm/<repo-name>'        # path to your Helm chart
IMAGE  = '<registry>/<repo-name>'   # OCI image name (no tag)
NS     = 'distributed-core'         # shared namespace

docker_build(
  IMAGE,
  '.',
  dockerfile='./Dockerfile',
  only=['./src', './package.json', './tsconfig.json'],
  live_update=[
    sync('./src', '/app/src'),
    run('cd /app && npm run build', trigger=['./src']),
  ],
)

helm_resource(
  '<repo-name>',
  CHART,
  namespace=NS,
  image_deps=[IMAGE],
  image_keys=[('image.repository', 'image.tag')],
  flags=['--create-namespace'],
  resource_deps=['distributed-core-operator'],
)

k8s_resource(
  '<repo-name>',
  port_forwards=['8080:8080', '9090:9090'],
)
```

### Key points

- **`resource_deps=['distributed-core-operator']`** — Tilt will wait
  for the operator to report healthy before installing your chart. This
  prevents the Workload CR from landing before the CRD exists.
- **`image_keys`** — matches `image.repository` / `image.tag` in
  `values.yaml`; Tilt rewrites those values with the locally-built
  digest automatically.
- **`live_update`** — syncs `src/` changes without a full image
  rebuild. Remove if your build step is too coarse for incremental sync.

---

## 2. Sharing the Colima kubeconfig

Both `distributed-core` and your repo must target the same cluster.
Colima exports a single kubeconfig by default:

```bash
# One-time: merge Colima context into your default kubeconfig
colima kubernetes start          # only if not already started
kubectl config use-context colima
```

No additional configuration is needed — Tilt reads `~/.kube/config`
and picks up the active context automatically.

---

## 3. Namespace

All workloads share the `distributed-core` namespace. The operator
watches CRs in that namespace only. Your chart must install into it:

```yaml
# values.yaml
namespace: distributed-core
```

Or pass it via the `--set` flag / Helm `--namespace` (the Tiltfile
above uses `namespace=NS`).

---

## 4. Verifying the wiring

Once `tilt up` runs in your repo:

1. Open the Tilt UI at http://localhost:10350 — you should see your
   resource listed alongside `distributed-core-operator`.
2. Check the Workload CR was created:
   ```bash
   kubectl get workloads -n distributed-core
   ```
3. Check the operator created a Deployment:
   ```bash
   kubectl get deployments -n distributed-core
   ```
4. Hit your `/healthz` endpoint:
   ```bash
   curl http://localhost:8080/healthz
   ```
5. Confirm metrics are being scraped:
   ```bash
   curl http://localhost:9090/metrics | grep dc_up
   ```

---

## 5. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `resource_deps` times out | Operator not running | Run `tilt up` in `distributed-core/` first |
| CRD not found on Helm install | Old CRD version | `kubectl apply -f k8s/crds/` in distributed-core |
| Image pull error in pod | Colima registry not configured | Use `docker_build` (Tilt pushes to in-cluster registry automatically with Colima) |
| Pod restarts immediately | `/healthz` returning 503 | Check your startup probe `failureThreshold`; default is 30 attempts (5 min grace) |

---

## 6. Full worked example

See `examples/spin-off-skeleton/Tiltfile` for a copy-pasteable
starting point with all the pieces in place.
