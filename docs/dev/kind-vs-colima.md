# kind vs Colima — local Kubernetes decision matrix

Two supported paths for running a local K8s cluster with distributed-core:

| | **kind** | **Colima** |
|---|---|---|
| Runs on | Linux, macOS, Windows | macOS only |
| Ideal for | CI pipelines, scripted e2e | Day-to-day local dev on Mac |
| Container runtime | Docker-in-Docker | Lima VM (QEMU) |
| Startup time | ~30s first run, ~10s warm | ~90s cold VM boot |
| Image caching | `kind load image-archive` | Shares Mac Docker daemon |
| Resource isolation | Full — cluster dies with process | Persistent VM — survives terminal close |
| Multi-cluster | Easy — create N named clusters | Harder — one VM per profile |
| Ingress | NodePort or `cloud-provider-kind` | NodePort works; LoadBalancer needs Tailscale |
| Memory overhead | ~500 MiB per cluster | ~1.5 GiB (VM) |
| Port-forward | Works | Works |

## When to use kind

- **CI** — GitHub Actions runners are Linux; kind is the only option there.
  The `helm-kind-smoke` job in `.github/workflows/ci.yml` uses kind.
- **Throwaway clusters** — testing CRD migration; delete and recreate in < 1 min.
- **Scripted setup** — `scripts/kind-up.sh` creates a cluster, installs CRDs,
  creates the `dcore-system` namespace, and prints a KUBECONFIG path.

```sh
# Start a throwaway kind cluster with CRDs installed
bash scripts/kind-up.sh
export KUBECONFIG=/tmp/kubeconfig-dcore-dev
kubectl get crds | grep distributed-core
```

## When to use Colima

- **Mac laptop** — Colima persists across reboots and does not fight Docker Desktop
  for `/var/run/docker.sock`.
- **Tilt dev loop** — `tilt up` watches files and hot-reloads; Colima's persistent
  VM keeps image layers warm between sessions.
- **Shared network** — the VM's IP is stable; services bound to `0.0.0.0` are
  reachable from the Mac host without port-forwarding.

```sh
# Start Colima with enough resources for the operator + dashboard
colima start --cpu 4 --memory 8 --disk 60 --kubernetes
kubectl get nodes  # Colima wires KUBECONFIG automatically
tilt up
```

## Compatibility note

The `OPERATOR_E2E_KIND=1` flag in `test/e2e/operator/envtest.ts` selects kind
mode. When running locally on Mac with Colima, omit that flag — the test harness
will fall back to `setup-envtest` (in-process apiserver, no Docker required).

## Links

- [kind](https://kind.sigs.k8s.io/) — official docs
- [Colima](https://github.com/abiosoft/colima) — GitHub
- `docs/dev/local-setup.md` — full local dev setup walkthrough
