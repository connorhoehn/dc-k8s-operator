# Local dev troubleshooting

Common failures when running `./scripts/dev-up.sh` or `tilt up`.

---

## Image not found / ImagePullBackOff

**Symptom**: Pod stuck in `ImagePullBackOff`; `kubectl describe pod` shows
`Failed to pull image "distributed-core-operator:latest"`.

**Cause**: Tilt built the image but Colima's container runtime can't reach it.

**Fix**:
1. Confirm the image was built: `docker images | grep distributed-core-operator`
2. Check Tilt logs: `tilt logs | grep "Build complete"`
3. If using Colima, ensure the docker socket is the Colima one:
   ```sh
   export DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"
   ```
4. Re-run `tilt up` — Tilt will push the image to the in-cluster registry.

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
2. Or run `tilt up` — the `crd-apply` Tilt resource applies them first.
3. Verify: `kubectl get crd | grep distributed-core.dev`

---

## Operator CrashLoopBackOff — metrics endpoint not bound

**Symptom**: Operator pod restarts with exit 1; logs show:
`Error: listen EADDRINUSE: address already in use :::8081`

**Cause**: Another process is using port 8081, or the operator has two replicas
and the second cannot bind the same port.

**Fix**:
1. Check what holds the port: `lsof -i :8081`
2. If a stale operator pod from a previous run: `kubectl delete pod -l app.kubernetes.io/name=dcore-operator -n dcore-system`
3. For port conflict on the host: override via env in Helm values:
   ```yaml
   operator:
     env:
       DCORE_METRICS_PORT: "8083"
   ```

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

## Tilt HMR not reflecting source changes

**Symptom**: You edit a TypeScript file, `tsc` recompiles, but the running container doesn't update.

**Cause**: `live_update` sync requires the `dist/` directory to be rebuilt before Tilt picks it up.

**Fix**:
1. Check that `tsc --watch` (or `npm run build:watch`) is running in a separate terminal.
2. Alternatively, trigger a full rebuild: `tilt trigger tsc-build`.
3. If the container shows the old binary, force a pod restart:
   ```sh
   kubectl rollout restart deployment/dcore-operator -n dcore-system
   ```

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
1. Run `./scripts/dev-doctor.sh` — it prints the render error inline.
2. Compare the template against `helm/*/values.yaml`; add the missing default.
3. Or supply the value on the command line:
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
