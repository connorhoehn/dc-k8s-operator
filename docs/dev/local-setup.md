# Local development

Node 20 or newer is enough to build and to run the unit tests:

```bash
npm ci
npm run build
npm run lint
npm test
```

`npm test` first compares the Helm charts with the kustomize manifests (skipped without `helm` and `kubectl`) and checks
that `src/generated/crds/index.ts` matches the CRD YAML. After editing a CRD, run `npm run gen:types`. After an intended
change to the generated Kubernetes objects, run `npx jest -u src/controlplane/k8s/workload`.

Relative imports in `src/` follow `"module": "node16"`: end them in `.js`, as the operator's own files do.

## On a throwaway cluster

These need Docker, [kind](https://kind.sigs.k8s.io/), `kubectl` and, for the second, `helm`. Each creates its own kind
cluster and deletes it on exit.

```bash
./scripts/test-integration-kind.sh      # the feature reconcilers against a real API server
./scripts/test-deployment-smoke.sh      # installs both charts, applies all seven feature resources
```

`npm test` skips both suites. To run the first against a cluster you already have:

```bash
KUBECONFIG=~/.kube/config npx jest test/integration/featurecontroller --maxWorkers=1
```

## Running the operator from your checkout

```bash
helm template dcore-operator helm/distributed-core-operator --show-only templates/crds/workload.yaml | kubectl apply -f -
KUBECONFIG=~/.kube/config OPERATOR_NAMESPACE=default LEADER_ELECTION=false INFRA_DRY_RUN=true npm start
```

Apply the other files in `helm/distributed-core-operator/templates/crds/` the same way, and install
`helm/platform-feature-crds` for the feature resources. All variables are in [configuration.md](../configuration.md).
[kind-vs-colima.md](kind-vs-colima.md) helps to choose a local cluster.
