# dc-k8s-operator

A Kubernetes operator for applications built on [distributed-core](https://github.com/connorhoehn/distributed-core).
You describe what should run in a short YAML resource (a `Workload`, a `ChatRoom`, a `VideoHangout`) and the operator
creates and maintains the Deployments, StatefulSets, autoscalers, tables and queues behind it.
It is for people who run such an application on their own cluster. It is not the application and not the cluster
library: distributed-core works without Kubernetes.

## Paste this into Claude or Codex

```text
Install dc-k8s-operator from https://github.com/connorhoehn/dc-k8s-operator on a throwaway local cluster.

1. Check first that node (20 or newer), docker, kind, kubectl and helm are installed and that Docker is running.
   Tell me what is missing and stop. No GitHub account or token is needed.
2. git clone https://github.com/connorhoehn/dc-k8s-operator.git && cd dc-k8s-operator
3. npm ci && npm run build && npm test
4. docker build -f Dockerfile.operator -t dc-k8s-operator:dev .
5. kind create cluster --name dcore
   kind load docker-image dc-k8s-operator:dev --name dcore
   Use only the kubectl context kind-dcore. Do not touch any other cluster in my kubeconfig.
6. helm install platform-feature-crds helm/platform-feature-crds --kube-context kind-dcore
   helm install dcore-operator helm/distributed-core-operator --kube-context kind-dcore \
     --namespace dcore-system --create-namespace --set fullnameOverride=dcore-operator \
     --set image.repository=dc-k8s-operator --set image.tag=dev --set infra.dryRun=true
7. Verify: "kubectl --context kind-dcore -n dcore-system rollout status deployment/dcore-operator" finishes,
   and "kubectl --context kind-dcore get crd" lists workloads.distributed-core.dev and
   chatrooms.platform.connorhoehn.dev.

Report the test totals, the state of the operator pod, and the last lines of its log if it is not ready.
Delete the cluster when I say so: kind delete cluster --name dcore
Don't deploy anything or create cloud resources. The kind cluster on this machine is the only target.
```

## By hand

```bash
git clone https://github.com/connorhoehn/dc-k8s-operator.git && cd dc-k8s-operator
npm ci && npm run build && npm test
docker build -f Dockerfile.operator -t dc-k8s-operator:dev .
```

Then load the image into a cluster and install the two charts as in steps 5 and 6.

## Example

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: my-service
  namespace: dcore-system   # Workloads are watched only in the operator's namespace
spec:
  image: registry.example.com/my-service:0.1.0
  replicas: 2
```

`kubectl apply -f` this, and the operator creates a two-replica Deployment. Its containers run as non-root with a
read-only filesystem, and must answer `GET /healthz` on port 8080. A chat room on the same cluster is
[the first tutorial](docs/tutorials/01-first-chatroom.md).

With `infra.dryRun` off, the operator creates real DynamoDB tables with whatever AWS credentials its pod has. The
settings are in [docs/configuration.md](docs/configuration.md), and what does not work yet, such as the dashboard image,
is in [docs/known-gaps.md](docs/known-gaps.md).

It works with [event-catalog](https://github.com/connorhoehn/event-catalog) and
[realtime-examples](https://github.com/connorhoehn/realtime-examples).

## License

MIT. See LICENSE.
