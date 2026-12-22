# Local dev troubleshooting

Common failures on a local cluster.

---

## Image not found / ImagePullBackOff

**Symptom**: the operator pod is stuck in `ImagePullBackOff`.

**Cause**: no operator image is published, and the cluster cannot see the one you built.

**Fix**: build it and load it into the cluster, then install with the same name.
```sh
docker build -f Dockerfile.operator -t dc-k8s-operator:dev .
kind load docker-image dc-k8s-operator:dev --name <cluster>
```
Colima's own Kubernetes shares the Docker daemon, so it needs no load step.

---

## CRD not established / "no matches for kind"

**Symptom**: `kubectl apply` or Helm returns:
`no matches for kind "Workload" in version "distributed-core.dev/v1alpha1"`

**Cause**: CRDs were not applied before deploying the operator.

**Fix**:
1. Apply CRDs manually:
   ```sh
   helm upgrade --install dcore-operator helm/distributed-core-operator \
     -n dcore-system --create-namespace
   ```
2. Verify: `kubectl get crd | grep distributed-core.dev`

---

## Operator CrashLoopBackOff — metrics endpoint not bound

**Symptom**: Operator pod restarts with exit 1; logs show:
`Error: listen EADDRINUSE: address already in use :::8080`

**Cause**: Another process is using the metrics port (8080) or the health port (8081). This happens when the operator runs on your
machine, not in a pod.

**Fix**:
1. Check what holds the port: `lsof -i :8080`
2. If a stale operator pod from a previous run: `kubectl delete pod -l app.kubernetes.io/name=dcore-operator -n dcore-system`
3. Or pick other ports: `METRICS_PORT=8083 HEALTH_PORT=8084`.

---

## Operator not becoming leader

**Symptom**: Operator logs show repeated `[Manager] trying to acquire lease...` with no `leader acquired` message.

**Cause**: The `coordination.k8s.io/v1 Lease` already exists from a crashed previous run with a non-expired `renewTime`.

**Fix**:
```sh
kubectl delete lease dcore-operator-leader -n dcore-system
```
The operator will re-acquire within 5 seconds.

---

## Colima starts but kubectl shows no nodes

**Symptom**: `colima status` says Running, but `kubectl get nodes` returns `The connection was refused`.

**Cause**: `kubectl` context points to a stale cluster config (e.g., from a previous `kind` session).

**Fix**:
```sh
kubectl config use-context colima
kubectl get nodes
```
If that fails, check `colima list` and `colima start` output for the socket path.

---

## kind cluster fails to start on Apple Silicon

**Symptom**: `kind create cluster` exits with `failed to pull image kindest/node`.

**Cause**: Docker/Colima is not running, or the `linux/arm64` node image variant is missing.

**Fix**:
```sh
# Pull the arm64 variant explicitly:
docker pull kindest/node:v1.29.0 --platform linux/arm64
# Then retry:
kind create cluster --name dcore-envtest --kubeconfig /tmp/dcore-kind.kubeconfig
```

---

## Helm template render fails with "nil pointer evaluating"

**Symptom**: `helm template` exits with `Error: nil pointer evaluating interface {}.someField`.

**Cause**: A chart template references a value that is not set in `values.yaml`.

**Fix**:
1. Compare the template against `helm/*/values.yaml`; add the missing default.
2. Or supply the value on the command line:
   ```sh
   helm template dcore-operator helm/distributed-core-operator \
     --set image.tag=latest
   ```

---

## cert-manager webhook not ready

**Symptom**: `kubectl apply` of a CRD with a webhook annotation returns:
`Error from server (InternalError): Internal error occurred: failed calling webhook "webhook.cert-manager.io"`.

**Cause**: cert-manager pods are still initializing after `helm install`.

**Fix**:
```sh
kubectl rollout status deployment/cert-manager -n cert-manager --timeout=120s
kubectl rollout status deployment/cert-manager-webhook -n cert-manager --timeout=120s
```
Then retry the apply.
