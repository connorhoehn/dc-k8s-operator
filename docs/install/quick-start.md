# Quick start

Get the distributed-core dashboard running in under five minutes using a local
Kubernetes cluster (Colima, Docker Desktop, or kind).

## Prerequisites

- `kubectl` pointing at a cluster with API access
- Helm 3.12+
- A running Kubernetes cluster (Colima + `colima start --kubernetes` is the
  recommended local setup — see the Tiltfile for dev workflow)

## 1. Install the operator (includes CRDs)

CRDs are embedded in the operator chart. A single install registers all CRDs
and starts the operator:

```bash
helm install dcore-operator ./helm/distributed-core-operator
```

Verify CRDs are registered:

```bash
kubectl get crds | grep distributed-core.dev
```

Wait for the operator to become ready:

```bash
kubectl rollout status deployment/dcore-operator
```

> **CRD management out-of-band:** If you manage CRDs separately (GitOps /
> ArgoCD), skip CRD installation with `--set crds.install=false`.

## 2. Install the dashboard

```bash
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.tokenSecret=change-me
```

> **Production note:** Use `--set auth.existingSecret=<secret-name>` instead
> of an inline token. See [production-checklist.md](production-checklist.md).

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
helm uninstall dcore-dashboard dcore-operator
# CRDs are annotated helm.sh/resource-policy: keep — Helm does NOT delete them.
# To also remove CRDs (destroys all CR instances in the cluster):
kubectl delete crds \
  alerts.distributed-core.dev \
  alertrules.distributed-core.dev \
  applications.distributed-core.dev \
  resourceclaims.distributed-core.dev \
  scalingpolicies.distributed-core.dev \
  workloads.distributed-core.dev
```

## Tilt (dev inner loop)

For local development with hot-reload, run Tilt instead of Helm:

```bash
tilt up
```

The Tiltfile builds and deploys all components automatically. See the Tiltfile
header comment for port assignments and the full dev workflow.
