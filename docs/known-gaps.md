# Known gaps

- No image is published. Build one with `Dockerfile.operator`; the chart's default `image.repository` does not exist.
- The dashboard chart needs a `distributed-core-dashboard` image, and the `helm/distributed-core-app` chart's
  `seeds.headlessService` option needs a `distributed-core-bootstrap` image. Neither has a Dockerfile in this repository.
- `Workload` container resources cannot be set. The CRD defines `spec.resources` as a list of `ResourceClaim`
  references and `spec.resourceRequirements` as the CPU and memory settings, but the pod builder reads
  `spec.resources.requests` and `.limits`.
- S3 buckets are only ever dry-run: `operator.ts` gives `InfraProvisioner` no S3 client, so with `INFRA_DRY_RUN` off,
  `FileUploadEndpoint` and S3-backed `CollaborativeDocument` resources fail.
- `AgenticPipeline` with a message-queue audit backend creates its queue but does not delete it.
- The validating webhook (`src/featurecontroller/webhook/`) is tested, but the operator process does not start it.
  Leave `featureWebhook.enabled` off.
- There is no controller for the `Alert` CRD the chart installs, and no `AlertRule` or `Runbook` CRD.
- `npm run test:e2e` and `npm run test:k8s-rbac` do not run anything: `jest.config.js` ignores their folders, and
  `test/operator-e2e/crd-install.ts` reads CRDs from a chart that was merged into the operator chart.
- `v1alpha1` is the only version of every CRD. How they move to `v1beta1` is undecided.
- While Redis is unreachable the operator publishes to ConfigMaps. Those manifests are not sent to Redis when it comes
  back, only the next change is, and the process may take the pod's whole 30-second grace period to stop.
