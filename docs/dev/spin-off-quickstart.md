# Your first Workload

With the operator installed ([quick start](../install/quick-start.md)), apply a `Workload` in the operator's own
namespace; it does not watch `Workload` resources anywhere else.

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: my-service
  namespace: dcore-system
spec:
  image: registry.example.com/my-service:0.1.0
  replicas: 2
  env:
    - name: LOG_LEVEL
      value: info
```

The image must run as a non-root user, work with a read-only root filesystem, and answer `GET /healthz` on port 8080.

```bash
kubectl get workload my-service -n dcore-system -o yaml | grep -A5 status
kubectl get deployment my-service -n dcore-system
kubectl get pods -n dcore-system -l distributed-core.dev/workload=my-service
```

- `kind: StatefulSet`, with `storage`, gives each replica its own volume.
- `probes` changes the health check; see [the workload contract](../integration/spin-off.md#5-liveness--readiness--startup-probes).
- To package a service as a chart, copy `helm/distributed-core-app/`.
