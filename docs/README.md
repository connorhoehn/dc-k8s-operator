# dc-k8s-operator — documentation

Operator-era documentation imported from `distributed-core` during wave5-doc-1.

Covers the Kubernetes operator, CRD authoring, Helm charts, dashboard, and
spin-off workload integration. All files here are specific to the
dc-k8s-operator repo; library-level distributed-core documentation remains in
the `distributed-core` repo.

## Layout

| Directory | Contents |
|-----------|----------|
| `crds/` | CRD authoring stack decisions and API group conventions |
| `k8s-control-plane/` | Control-plane design, release plan, overnight backlog |
| `k8s-crds/` | Deprecation convention, resource-claim and runbook specs |
| `dashboard/` | Dashboard architecture, auth patterns, RBAC |
| `decisions/` | ADRs: TypeScript operator, anomaly-detector kill, publish-as-package |
| `dev/` | Local dev setup, Tilt extension, kind vs Colima, TTFR, troubleshooting |
| `handoff/` | CRD release handoff template, sidecar-to-kubelet, dashboard-cli-to-pod |
| `migration/` | Migration guides for auth, workloads, sidecar, module boundary map |
| `observability/` | K8s observability install, CRD metrics schema, audit log shipping |
| `patterns/` | K8s-specific patterns: deployment, PDB, prestop, ServiceMonitor, image signing |
| `security/` | Kubernetes auth security reference |
| `spinoffs/` | Spin-off RFCs and workload bootstrap plans |
| `workloads/` | Workload CR pattern and WorkloadController kind-mapping table |
| `install/` | K8s quick-start (Helm install of CRDs + operator) |
| `integration/` | Spin-off workload contract |
| `specs/` | K8s helper specs: membership watcher, prestop route helper, seed discovery |
