// test/integration/featurecontroller/fileuploadendpoint-e2e.test.ts
//
// End-to-end reconciliation test for FileUploadEndpoint CRDs against a real K8s cluster.
//
// Opt-in: only runs when KUBECONFIG or CI_HAS_KIND is set. Otherwise all tests
// in this file are skipped via `describe.skip`, so default `npm test` is unaffected.
//
// Run manually:
//   KUBECONFIG=/path/to/kubeconfig npx jest test/integration/featurecontroller --maxWorkers=1
// or via the helper script:
//   ./scripts/test-integration-kind.sh
//
// Architecture:
//   - FileUploadEndpoint CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - BundleResolver talks to a local HTTP stub that fakes event-catalog responses.
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - InfraProvisioner runs with a spy-capable fake S3 client (no real AWS).
//   - Status patches are applied to the real cluster via kubectl patch --subresource=status.
//   - FileUploadEndpoint does NOT produce a child RealtimeChannel.

import { execSync, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ObjectApplier, K8sObject } from '../../../src/controlplane/k8s/workload/types';
import { BundleResolver } from '../../../src/featurecontroller/common/BundleResolver';
import type { ControlPlaneClient, FeatureManifest } from '../../../src/featurecontroller/common/ControlPlaneClient';
import { InfraProvisioner } from '../../../src/featurecontroller/common/InfraProvisioner';
import { FileUploadEndpointReconciler } from '../../../src/featurecontroller/k8s/fileuploadendpoint/FileUploadEndpointReconciler';
import type { FileUploadEndpointCR } from '../../../src/featurecontroller/k8s/fileuploadendpoint/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'FileUploadEndpoint CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_REALTIMECHANNEL = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `fu-e2e-${randomBytes(3).toString('hex')}`;

    // ── Stubs ─────────────────────────────────────────────────────────────────

    let eventCatalogServer: ReturnType<typeof createServer>;
    let eventCatalogPort: number;

    /**
     * Tracks manifests published via the ControlPlaneClient stub.
     */
    const publishedManifests = new Map<string, FeatureManifest>();
    const unpublishedKeys = new Set<string>();

    /** Tracks K8s objects applied via the capturing ObjectApplier. */
    const appliedObjects: K8sObject[] = [];

    /** Tracks S3 bucket creates called on the fake S3 client. */
    const createdBuckets: string[] = [];

    /** Tracks S3 bucket deletes called on the fake S3 client. */
    const deletedBuckets: string[] = [];

    // ── kubectl helpers ───────────────────────────────────────────────────────

    function kctlRaw(
      args: string[],
      extra: string[] = [],
    ): { status: number | null; stdout: string; stderr: string } {
      return spawnSync('kubectl', [...args, `--kubeconfig=${KUBECONFIG}`, ...extra], {
        encoding: 'utf8',
        timeout: 30_000,
      });
    }

    function applyYaml(yaml: string): void {
      const tmp = `/tmp/fu-e2e-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(tmp, yaml);
      try {
        const r = kctlRaw(['apply', '-f', tmp], [`-n=${TEST_NAMESPACE}`]);
        if (r.status !== 0) throw new Error(`kubectl apply failed:\n${r.stderr}`);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }

    function readCrStatus(name: string): Record<string, unknown> | null {
      const r = kctlRaw(
        ['get', `fileuploadendpoint/${name}`, '-o=jsonpath={.status}'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0 || !r.stdout.trim()) return null;
      try {
        return JSON.parse(r.stdout) as Record<string, unknown>;
      } catch {
        return null;
      }
    }

    async function waitUntil(
      predicate: () => boolean,
      timeoutMs = 30_000,
      intervalMs = 500,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise<void>((r) => setTimeout(r, intervalMs));
      }
      throw new Error(`waitUntil: timed out after ${timeoutMs}ms`);
    }

    // ── Event-catalog HTTP stub ───────────────────────────────────────────────

    function startEventCatalogStub(): Promise<number> {
      return new Promise((resolve, reject) => {
        eventCatalogServer = createServer((req: IncomingMessage, res: ServerResponse) => {
          const url = req.url ?? '';
          if (url.match(/\/api\/bundles\/file-upload\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'file-upload',
                version: '1.0.0',
                fingerprint: 'fp-fileupload-stub-abc123',
                schemaUrls: [],
                declaredEvents: [
                  'upload.presigned-url.generated',
                  'upload.file.received',
                  'upload.scan.passed',
                  'upload.scan.quarantined',
                ],
              }),
            );
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'bundle not found' }));
          }
        });

        eventCatalogServer.listen(0, '127.0.0.1', () => {
          const addr = eventCatalogServer.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('eventCatalogServer: unexpected address type'));
            return;
          }
          resolve(addr.port);
        });

        eventCatalogServer.on('error', reject);
      });
    }

    // ── ObjectApplier: patches CR status via kubectl patch --subresource=status

    function makeStatusApplier(): ObjectApplier {
      const recordAndMaybePatchStatus = async (obj: K8sObject): Promise<void> => {
        appliedObjects.push(obj);
        const typed = obj as unknown as {
          metadata: { name: string };
          status?: unknown;
          kind?: string;
        };
        if (!typed.status || typed.kind !== 'FileUploadEndpoint') return;
        const r = kctlRaw(
          [
            'patch',
            'fileuploadendpoint',
            typed.metadata.name,
            '--subresource=status',
            '--type=merge',
            `--patch=${JSON.stringify({ status: typed.status })}`,
          ],
          [`-n=${TEST_NAMESPACE}`],
        );
        if (r.status !== 0) {
          process.stderr.write(`[e2e] status patch failed (non-fatal): ${r.stderr}\n`);
        }
      };
      return {
        async apply(obj: K8sObject): Promise<void> {
          appliedObjects.push(obj);
        },
        applyStatus: recordAndMaybePatchStatus,
        async delete(): Promise<void> { /* not exercised in these tests */ },
        async get(): Promise<K8sObject | null> { return null; },
      };
    }

    // ── ControlPlaneClient stub ───────────────────────────────────────────────

    function makeControlPlaneStub(): ControlPlaneClient {
      return {
        async start(): Promise<void> { /* no-op */ },
        async stop(): Promise<void> { /* no-op */ },
        async publish(key: string, manifest: FeatureManifest): Promise<void> {
          publishedManifests.set(key, manifest);
        },
        async unpublish(key: string): Promise<void> {
          unpublishedKeys.add(key);
          publishedManifests.delete(key);
        },
        async publishConfig(): Promise<{ version: number }> { return { version: 0 }; },
        async getLatest(): Promise<unknown> { return null; },
        async listAcks(): Promise<unknown[]> { return []; },
      } as unknown as ControlPlaneClient;
    }

    // ── Spy DDB client (FileUploadEndpoint doesn't use DDB, but InfraProvisioner requires one) ─

    function makeSpyDdbClient() {
      return {
        async describeTable(): Promise<{ Table?: undefined }> { return {}; },
        async createTable(): Promise<void> { /* no-op */ },
        async updateTimeToLive(): Promise<void> { /* no-op */ },
        async deleteTable(): Promise<void> { /* no-op */ },
      };
    }

    // ── Spy S3 client: starts with "no bucket" state (headBucket throws) ──────

    function makeSpyS3Client(opts?: { bucketExistsOnHead?: boolean }) {
      return {
        async headBucket(): Promise<void> {
          if (opts?.bucketExistsOnHead) return;
          throw Object.assign(new Error('NoSuchBucket'), { name: 'NoSuchBucket' });
        },
        async createBucket(params: { Bucket: string }): Promise<void> {
          createdBuckets.push(params.Bucket);
        },
        async deleteBucket(params: { Bucket: string }): Promise<void> {
          deletedBuckets.push(params.Bucket);
        },
      };
    }

    // ── Reconciler factory ────────────────────────────────────────────────────

    function makeReconciler(opts?: {
      applier?: ObjectApplier;
      cpStub?: ControlPlaneClient;
      s3Client?: ReturnType<typeof makeSpyS3Client>;
      dryRun?: boolean;
    }): FileUploadEndpointReconciler {
      const bundleResolver = new BundleResolver({
        eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
        cacheTtlMs: 0,
      });
      const infraProvisioner = new InfraProvisioner({
        ddbClient: makeSpyDdbClient(),
        s3Client: opts?.s3Client ?? makeSpyS3Client(),
        dryRun: opts?.dryRun ?? false,
      });
      return new FileUploadEndpointReconciler({
        applier: opts?.applier ?? makeStatusApplier(),
        bundleResolver,
        controlPlaneClient: opts?.cpStub ?? makeControlPlaneStub(),
        infraProvisioner,
      });
    }

    // ── Fetch a CR from the real cluster ──────────────────────────────────────

    function fetchCr(name: string): FileUploadEndpointCR {
      const r = kctlRaw(
        ['get', `fileuploadendpoint/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get FileUploadEndpoint CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as FileUploadEndpointCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
      // RealtimeChannel CRD needed for cluster health (not consumed by this suite).
      if (!fs.existsSync(CRD_REALTIMECHANNEL)) {
        throw new Error(`RealtimeChannel CRD schema not found at ${CRD_REALTIMECHANNEL}`);
      }
      execSync(
        `kubectl apply -f ${CRD_REALTIMECHANNEL} --kubeconfig=${KUBECONFIG}`,
        { stdio: 'pipe', timeout: 30_000 },
      );
      execSync(
        `kubectl wait crd realtimechannels.platform.connorhoehn.dev` +
          ` --for=condition=Established --timeout=60s --kubeconfig=${KUBECONFIG}`,
        { stdio: 'pipe', timeout: 70_000 },
      );

      // Apply the FileUploadEndpoint CRD inline.
      const fileUploadCRDYaml = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: fileuploadendpoints.platform.connorhoehn.dev
spec:
  group: platform.connorhoehn.dev
  names:
    kind: FileUploadEndpoint
    listKind: FileUploadEndpointList
    plural: fileuploadendpoints
    singular: fileuploadendpoint
  scope: Namespaced
  versions:
    - name: v1alpha1
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          required: [spec]
          properties:
            apiVersion:
              type: string
            kind:
              type: string
            metadata:
              type: object
            spec:
              type: object
              required: [name, eventBundle, storage, presignedUrl, permissions]
              properties:
                name:
                  type: string
                eventBundle:
                  type: string
                storage:
                  type: object
                  required: [backend]
                  properties:
                    backend:
                      type: string
                      enum: [s3, mns]
                    bucketName:
                      type: string
                    region:
                      type: string
                    pathPrefix:
                      type: string
                presignedUrl:
                  type: object
                  required: [expiresSec]
                  properties:
                    expiresSec:
                      type: integer
                    maxSizeBytes:
                      type: integer
                    allowedContentTypes:
                      type: array
                      items:
                        type: string
                scan:
                  type: object
                  properties:
                    enabled:
                      type: boolean
                    quarantineBucketName:
                      type: string
                permissions:
                  type: object
                  required: [uploaders]
                  properties:
                    uploaders:
                      type: array
                      items:
                        type: string
                    downloaders:
                      type: array
                      items:
                        type: string
                persistence:
                  type: object
                  properties:
                    retainOnDelete:
                      type: boolean
            status:
              type: object
              x-kubernetes-preserve-unknown-fields: true
      subresources:
        status: {}
`;
      const crdTmp = `/tmp/fu-crd-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(crdTmp, fileUploadCRDYaml);
      try {
        execSync(
          `kubectl apply -f ${crdTmp} --kubeconfig=${KUBECONFIG}`,
          { stdio: 'pipe', timeout: 30_000 },
        );
      } finally {
        fs.rmSync(crdTmp, { force: true });
      }
      execSync(
        `kubectl wait crd fileuploadendpoints.platform.connorhoehn.dev` +
          ` --for=condition=Established --timeout=60s --kubeconfig=${KUBECONFIG}`,
        { stdio: 'pipe', timeout: 70_000 },
      );

      execSync(
        `kubectl create namespace ${TEST_NAMESPACE} --kubeconfig=${KUBECONFIG} 2>/dev/null || true`,
        { stdio: 'pipe', timeout: 10_000 },
      );

      eventCatalogPort = await startEventCatalogStub();
    }, 180_000);

    afterAll(async () => {
      await new Promise<void>((resolve) => eventCatalogServer?.close(() => resolve()));
      try {
        execSync(
          `kubectl delete namespace ${TEST_NAMESPACE} --kubeconfig=${KUBECONFIG} --ignore-not-found --timeout=60s`,
          { stdio: 'pipe', timeout: 70_000 },
        );
      } catch {
        // Best-effort.
      }
    });

    afterEach(() => {
      publishedManifests.clear();
      unpublishedKeys.clear();
      appliedObjects.length = 0;
      createdBuckets.length = 0;
      deletedBuckets.length = 0;
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'happy path (S3): reconciles FileUploadEndpoint to phase=Ready + S3 bucket provisioned + config published',
      async () => {
        const crName = `fu-happy-${randomBytes(3).toString('hex')}`;
        const bucketName = `fileupload-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: My Upload Endpoint
  eventBundle: file-upload@1.0.0
  storage:
    backend: s3
  presignedUrl:
    expiresSec: 300
    maxSizeBytes: 104857600
    allowedContentTypes:
      - image/jpeg
      - image/png
      - application/pdf
  permissions:
    uploaders: [role:member]
    downloaders: [role:member]
  persistence:
    retainOnDelete: true
`);

        const cr = fetchCr(crName);
        const spyS3 = makeSpyS3Client();
        await makeReconciler({ s3Client: spyS3 }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // S3 bucket was provisioned.
        expect(createdBuckets).toContain(bucketName);

        // Status.resources includes bucketName + schemaFingerprint.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        expect(resources?.['bucketName']).toBe(bucketName);
        expect(resources?.['schemaFingerprint']).toBe('fp-fileupload-stub-abc123');

        // ControlPlane published the presigned URL service config.
        const cpKey = `FileUploadEndpoint/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.kind).toBe('FileUploadEndpoint');
        expect(published.schemaFingerprint).toBe('fp-fileupload-stub-abc123');
        const publishedSpec = published.spec as Record<string, unknown>;
        expect(publishedSpec['endpointName']).toBe('My Upload Endpoint');
        const storageSpec = publishedSpec['storage'] as Record<string, unknown>;
        expect(storageSpec['bucketName']).toBe(bucketName);
      },
      60_000,
    );

    it(
      'scan enabled → quarantine bucket also provisioned',
      async () => {
        const crName = `fu-scan-${randomBytes(3).toString('hex')}`;
        const bucketName = `fileupload-${TEST_NAMESPACE}-${crName}`;
        const quarantineName = `fileupload-quarantine-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Scanned Upload Endpoint
  eventBundle: file-upload@1.0.0
  storage:
    backend: s3
  presignedUrl:
    expiresSec: 600
  scan:
    enabled: true
  permissions:
    uploaders: [role:member]
  persistence:
    retainOnDelete: true
`);

        const cr = fetchCr(crName);
        const spyS3 = makeSpyS3Client();
        await makeReconciler({ s3Client: spyS3 }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Both primary and quarantine buckets must have been created.
        expect(createdBuckets).toContain(bucketName);
        expect(createdBuckets).toContain(quarantineName);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');
      },
      60_000,
    );

    it(
      'missing bundle → phase=Failed with BundleNotFound condition',
      async () => {
        const crName = `fu-bad-bundle-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Bad Bundle Endpoint
  eventBundle: nonexistent-upload@9.9.9
  storage:
    backend: s3
  presignedUrl:
    expiresSec: 300
  permissions:
    uploaders: [role:member]
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Failed', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Failed');

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const bundleCond = conditions?.find((c) => c['type'] === 'BundleResolved');
        expect(bundleCond?.['reason']).toBe('BundleNotFound');

        // No buckets should be created and ControlPlane must NOT have been called.
        expect(createdBuckets).toHaveLength(0);
        expect(publishedManifests.size).toBe(0);
      },
      60_000,
    );

    it(
      'cascade delete with retain=true → buckets NOT deleted',
      async () => {
        const crName = `fu-retain-true-${randomBytes(3).toString('hex')}`;
        const bucketName = `fileupload-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Retain True Endpoint
  eventBundle: file-upload@1.0.0
  storage:
    backend: s3
  presignedUrl:
    expiresSec: 300
  permissions:
    uploaders: [role:member]
  persistence:
    retainOnDelete: true
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion path with retainOnDelete=true.
        const spyS3ForDelete = {
          async headBucket(): Promise<void> { return; }, // bucket "exists"
          async createBucket(): Promise<void> { /* no-op */ },
          async deleteBucket(params: { Bucket: string }): Promise<void> {
            deletedBuckets.push(params.Bucket);
          },
        };
        const infraSpy = new InfraProvisioner({
          ddbClient: makeSpyDdbClient(),
          s3Client: spyS3ForDelete,
          dryRun: false,
        });
        const reconcilerSpy = new FileUploadEndpointReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        const deletingCr: FileUploadEndpointCR = {
          ...cr,
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { bucketName } },
        };

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=true → no bucket deletions.
        expect(deletedBuckets).toHaveLength(0);

        // ControlPlane must have been unpublished.
        const cpKey = `FileUploadEndpoint/${TEST_NAMESPACE}/${crName}`;
        expect(unpublishedKeys.has(cpKey)).toBe(true);
      },
      60_000,
    );

    it(
      'cascade delete with retain=false → buckets ARE deleted',
      async () => {
        const crName = `fu-retain-false-${randomBytes(3).toString('hex')}`;
        const bucketName = `fileupload-${TEST_NAMESPACE}-${crName}`;
        const quarantineName = `fileupload-quarantine-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Retain False Endpoint
  eventBundle: file-upload@1.0.0
  storage:
    backend: s3
  presignedUrl:
    expiresSec: 300
  scan:
    enabled: true
  permissions:
    uploaders: [role:member]
  persistence:
    retainOnDelete: false
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion path with retainOnDelete=false.
        const spyS3ForDelete = {
          async headBucket(): Promise<void> { return; }, // bucket "exists"
          async createBucket(): Promise<void> { /* no-op */ },
          async deleteBucket(params: { Bucket: string }): Promise<void> {
            deletedBuckets.push(params.Bucket);
          },
        };
        const infraSpy = new InfraProvisioner({
          ddbClient: makeSpyDdbClient(),
          s3Client: spyS3ForDelete,
          dryRun: false,
        });
        const reconcilerSpy = new FileUploadEndpointReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        const deletingCr: FileUploadEndpointCR = {
          ...cr,
          spec: {
            ...cr.spec,
            persistence: { retainOnDelete: false },
          },
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { bucketName } },
        };

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=false → both main + quarantine buckets deleted.
        expect(deletedBuckets).toContain(bucketName);
        expect(deletedBuckets).toContain(quarantineName);
      },
      60_000,
    );
  },
);
