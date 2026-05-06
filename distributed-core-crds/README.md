# distributed-core-crds

Helm chart that installs the Kubernetes CustomResourceDefinitions (CRDs) for
the distributed-core platform. Install this chart **before** the operator or
dashboard charts.

## CRDs installed

| Kind | Group | API Version |
|---|---|---|
| Application | distributed-core.dev | v1alpha1 |
| Workload | distributed-core.dev | v1alpha1 |
| ClusterMember | distributed-core.dev | v1alpha1 |
| ResourceClaim | distributed-core.dev | v1alpha1 |
| AlertRule | distributed-core.dev | v1alpha1 |

## Installation

```bash
helm install dcore-crds ./helm/distributed-core-crds
```

## Why a separate CRD chart?

CRDs are cluster-scoped and must exist before any CR instances are created.
Bundling CRDs inside the operator chart creates a race condition on upgrades:
Helm applies templates in an unspecified order, so the operator pod may start
before its CRDs are registered.

A dedicated CRD chart installs CRDs first, then the operator chart starts the
controller that reconciles those CRDs.

## Retention on uninstall

All CRDs carry the `helm.sh/resource-policy: keep` annotation. Running
`helm uninstall dcore-crds` will NOT delete the CRDs — this prevents
accidental data loss (all CR instances would be deleted along with the CRD).

To remove CRDs and all their instances, delete them manually:

```bash
kubectl delete crd \
  applications.distributed-core.dev \
  workloads.distributed-core.dev \
  clustermembers.distributed-core.dev \
  resourceclaims.distributed-core.dev \
  alertrules.distributed-core.dev
```

## Values

| Key | Default | Description |
|---|---|---|
| `crds.keep` | `true` | Controls whether `helm.sh/resource-policy: keep` annotation is documented in this chart's values. The annotation is hard-coded in the CRD templates; this key is a documentation toggle only. |
