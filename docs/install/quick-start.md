# Quick start

Install the operator from a clone into a cluster `kubectl` already points at. You need Docker, `kubectl` and Helm 3.12 or newer.

## 1. Install the operator (includes CRDs)

No image is published, so build one and make it available to the cluster (`kind load` for kind, a push to your
registry otherwise):

```bash
docker build -f Dockerfile.operator -t dc-k8s-operator:dev .
kind load docker-image dc-k8s-operator:dev --name dcore

helm install dcore-operator ./helm/distributed-core-operator \
  --namespace dcore-system --create-namespace \
  --set fullnameOverride=dcore-operator \
  --set image.repository=dc-k8s-operator --set image.tag=dev
```

The chart keeps its leader lease in `dcore-system`. To install elsewhere, also set `leaderElection.namespace`.
For the feature resources (`ChatRoom` and the rest), install `./helm/platform-feature-crds` as well.

Verify CRDs are registered:

```bash
kubectl get crds | grep distributed-core.dev
```

Wait for the operator to become ready:

```bash
kubectl rollout status -n dcore-system deployment/dcore-operator
```

> **CRD management out-of-band:** If you manage CRDs separately (GitOps /
> ArgoCD), skip CRD installation with `--set crds.install=false`.

## 2. Install the dashboard

This repository has no Dockerfile for the dashboard image, so this step only works if you have a
`distributed-core-dashboard` image of your own.

```bash
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.tokenSecret=change-me
```

> **Production note:** Use `--set auth.existingSecret=<secret-name>` instead
> of an inline token.

## 3. Open the dashboard

Port-forward the dashboard service to your local machine:

```bash
kubectl port-forward svc/dcore-dashboard 9000:9000
```

Then open [http://localhost:9000](http://localhost:9000) in your browser.

## 4. Log in

Use the token you set in step 2 (`change-me`). The dashboard authenticates
against the Kubernetes API using the pod's ServiceAccount token — no separate
backend auth server is required.

## Uninstall

```bash
helm uninstall dcore-dashboard
helm uninstall -n dcore-system dcore-operator
# CRDs are annotated helm.sh/resource-policy: keep — Helm does NOT delete them.
# To also remove CRDs (destroys all CR instances in the cluster):
kubectl delete crds \
  alerts.distributed-core.dev \
  applications.distributed-core.dev \
  resourceclaims.distributed-core.dev \
  scalingpolicies.distributed-core.dev \
  workloads.distributed-core.dev
```
