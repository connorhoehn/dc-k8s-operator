# Local development setup

**One-command bootstrap**: `./scripts/dev-up.sh`

This guide covers everything you need to run `distributed-core` locally on a
real Kubernetes cluster using **Colima** (VM + engine) and **Tilt** (live-reload
dev loop).

---

## Prerequisites (install once)

```bash
brew install colima helm tilt kubectl
brew install --cask docker          # Docker CLI — Colima provides the engine

# Optional: helm-diff plugin for readable upgrade diffs
helm plugin install https://github.com/databus23/helm-diff 2>/dev/null || true
```

Verify:

```bash
colima version && helm version --short && tilt version && kubectl version --client
```

---

## Start the dev stack

```bash
./scripts/dev-up.sh
```

The script is **idempotent** — safe to run multiple times. It:

1. Starts Colima with Kubernetes (`v1.30`, 4 CPU, 8 GB RAM, 60 GB disk).
2. Switches `kubectl` context to `colima`.
3. Installs **cert-manager** via Helm (required for operator webhook TLS).
4. Installs **kube-prometheus-stack** via Helm (Prometheus + Grafana).
5. Runs `tilt up` — the Tiltfile takes over from here.

**Skip Prometheus** (faster cold start):

```bash
SKIP_PROMETHEUS=1 ./scripts/dev-up.sh
```

---

## Tilt live-reload

Once `tilt up` is running, open the Tilt UI at **http://localhost:10350**.

Port-forwards wired by the Tiltfile:

| Service | Local port | URL |
|---------|-----------|-----|
| Dashboard | 9000 | http://localhost:9000 |
| Operator metrics | 8081 | http://localhost:8081/metrics |
| Prometheus | 9090 | http://localhost:9090 |
| Grafana | 3000 | http://localhost:3000 (admin / admin) |

The dashboard frontend hot-module-reloads via Vite — edits to `dashboard/src/`
appear instantly without rebuilding the container image.

---

## Stop / reset

```bash
# Stop Tilt only (Colima stays running — fast restart next time)
./scripts/dev-up.sh --down

# Full reset: stop Tilt + delete Colima VM + restart fresh
./scripts/dev-up.sh --reset
```

---

## Applying CRDs manually

CRDs live in `helm/distributed-core-crds/templates/` once the R1 scaffolding
ships. Until then, apply them individually:

```bash
kubectl apply -f k8s/tls/selfsigned-issuer.yaml
kubectl apply -f k8s/tls/operator-webhook-certificate.yaml
kubectl apply -f k8s/observability/podmonitor-dcore-node.yaml
```

The Tiltfile has a `crd-apply` resource that runs this automatically once
`helm/distributed-core-crds/templates/` exists.

---

## Common issues

| Symptom | Fix |
|---------|-----|
| `colima start` fails with "already running" | Run `colima stop && colima delete --force`, then `dev-up.sh --reset` |
| `kubectl get nodes` shows `NotReady` | Wait ~60 s after Colima starts; CoreDNS takes time |
| Tilt shows cert-manager CRD not found | cert-manager install may be in progress — check `kubectl get pods -n cert-manager` |
| Dashboard returns 401 | No SA token injected locally; use the manual-paste login form |

---

## Architecture notes

- All services run in the `distributed-core` namespace unless noted otherwise.
- The dashboard uses the K8s API directly (no BFF). See
  [docs/dashboard/architecture.md](../dashboard/architecture.md) for auth details.
- Metrics follow the `dcore_` prefix convention — see
  [docs/observability/scrape-labels.md](../observability/scrape-labels.md).
