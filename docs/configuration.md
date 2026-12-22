# Operator configuration

The operator reads environment variables at startup (`loadConfig()` and `buildManager()` in
`src/controlplane/operator/cmd/operator.ts`).

| Variable | Default | Meaning |
|---|---|---|
| `OPERATOR_NAMESPACE` | the pod's own namespace, else `distributed-core` | Where `Workload`, `Application`, `ScalingPolicy` and `ResourceClaim` are watched |
| `WATCH_NAMESPACES` | all | Comma-separated namespaces to watch for the feature resources; empty or `*` means all |
| `KUBECONFIG` | in-cluster credentials | One kubeconfig file, for running outside the cluster |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `LEADER_ELECTION` | on | Only the value `false` turns it off |
| `LEADER_ELECTION_NAMESPACE` | `OPERATOR_NAMESPACE` | Where the Lease lives |
| `METRICS_PORT` | `8080` | `/metrics` |
| `HEALTH_PORT` | `8081` | `/healthz` and `/readyz` |
| `REDIS_URL` | `redis://localhost:6379` | Where feature configuration is published; when it is not reachable within 5 seconds of startup, or a publish fails, a ConfigMap is written instead |
| `EVENT_CATALOG_URL` | `http://event-catalog:4000` | Resolves `spec.eventBundle` of the feature resources |
| `MQ_BASE_URL` | `http://message-queue:3001` | Queues for resources that ask for them |
| `DYNAMODB_ENDPOINT` | AWS | A local DynamoDB-compatible store |
| `AWS_REGION` | `us-east-1` | Region for tables |
| `INFRA_DRY_RUN` | off | `true` logs the tables, buckets and queues it would create and creates none |
| `KUBE_API_SERVER` | `https://kubernetes.default.svc` | Used by the token and access reviewers |

The Helm chart sets most of these from `helm/distributed-core-operator/values.yaml`. It has no value for `REDIS_URL`,
`EVENT_CATALOG_URL`, `MQ_BASE_URL` or `WATCH_NAMESPACES`; set those on the Deployment:

```bash
# with the chart installed as in the README (fullnameOverride=dcore-operator)
kubectl set env -n dcore-system deployment/dcore-operator EVENT_CATALOG_URL=http://event-catalog:4000
```

## What the application's pods receive

A pod made from a `Workload` gets exactly the variables in `spec.env` and `spec.envFrom`. The operator adds none: no
node id, seed list, secret path or transport setting. Name the seeds yourself, or copy the `helm/distributed-core-app`
chart, which sets `DCORE_SEED_NODES` or `DCORE_SEEDS_FILE` for its own StatefulSet.
