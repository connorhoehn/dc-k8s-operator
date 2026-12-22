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
- **Throwaway clusters** — testing CRD migration; delete and recreate in < 1 min.
- **Scripted tests** — `scripts/test-integration-kind.sh` and `scripts/test-deployment-smoke.sh`
  create a cluster and delete it on exit.

```sh
kind create cluster --name dcore
helm install dcore-operator helm/distributed-core-operator -n dcore-system --create-namespace --set replicaCount=0
kubectl get crds | grep distributed-core
```

## When to use Colima

- **Mac laptop** — Colima persists across reboots and does not fight Docker Desktop
  for `/var/run/docker.sock`.
- **Repeated image builds** — the persistent VM keeps image layers warm between sessions.
- **Shared network** — the VM's IP is stable; services bound to `0.0.0.0` are
  reachable from the Mac host without port-forwarding.

```sh
# Start Colima with enough resources for the operator + dashboard
colima start --cpu 4 --memory 8 --disk 60 --kubernetes
kubectl get nodes  # Colima wires KUBECONFIG automatically
```

## Links

- [kind](https://kind.sigs.k8s.io/) — official docs
- [Colima](https://github.com/abiosoft/colima) — GitHub
- `docs/dev/local-setup.md` — full local dev setup walkthrough
