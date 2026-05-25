// test/integration/featurecontroller/collaborativedocument-e2e.test.ts
//
// End-to-end reconciliation test for CollaborativeDocument CRDs against a real K8s cluster.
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
//   - CollaborativeDocument CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - RealtimeChannel CRD is also applied (CollaborativeDocument creates a child RealtimeChannel).
//   - BundleResolver talks to a local HTTP stub that fakes event-catalog responses.
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - InfraProvisioner runs with spy-capable fake DDB + S3 clients (no real AWS).
//   - Status patches are applied to the real cluster via kubectl patch --subresource=status.
//   - The child RealtimeChannel object is applied via a capturing ObjectApplier.

import { execSync, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ObjectApplier, K8sObject } from '../../../src/controlplane/k8s/workload/types';
import { BundleResolver } from '../../../src/featurecontroller/common/BundleResolver';
import type { ControlPlaneClient, FeatureManifest } from '../../../src/featurecontroller/common/ControlPlaneClient';
import { InfraProvisioner } from '../../../src/featurecontroller/common/InfraProvisioner';
import { CollaborativeDocumentReconciler } from '../../../src/featurecontroller/k8s/collaborativedocument/CollaborativeDocumentReconciler';
import type { CollaborativeDocumentCR } from '../../../src/featurecontroller/k8s/collaborativedocument/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'CollaborativeDocument CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_REALTIMECHANNEL = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `cd-e2e-${randomBytes(3).toString('hex')}`;

    // ── Stubs ─────────────────────────────────────────────────────────────────

    let eventCatalogServer: ReturnType<typeof createServer>;
    let eventCatalogPort: number;

    /**
     * Tracks manifests published via the ControlPlaneClient stub.
     * Key: publish key ("CollaborativeDocument/<ns>/<name>"), Value: FeatureManifest.
     */
    const publishedManifests = new Map<string, FeatureManifest>();
    const unpublishedKeys = new Set<string>();

    /** Tracks K8s objects applied via the capturing ObjectApplier. */
    const appliedObjects: K8sObject[] = [];

    /** Tracks DDB deletions called on the fake DDB client. */
    const deletedTables: string[] = [];

    /** Tracks S3 deletions called on the fake S3 client. */
    const deletedBuckets: string[] = [];

    /** Tracks S3 bucket creates called on the fake S3 client. */
    const createdBuckets: string[] = [];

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
      const tmp = `/tmp/cd-e2e-${randomBytes(4).toString('hex')}.yaml`;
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
        ['get', `collaborativedocument/${name}`, '-o=jsonpath={.status}'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0 || !r.stdout.trim()) return null;
      try {
        return JSON.parse(r.stdout) as Record<string, unknown>;
      } catch {
        return null;
      }
    }

    function crExists(name: string): boolean {
      const r = kctlRaw(['get', `collaborativedocument/${name}`], [`-n=${TEST_NAMESPACE}`]);
      return r.status === 0;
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
          if (url.match(/\/api\/bundles\/crdt-document\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'crdt-document',
                version: '1.0.0',
                fingerprint: 'fp-crdt-stub-abc123',
                schemaUrls: [],
                declaredEvents: ['doc.operation.applied', 'doc.snapshot.saved', 'doc.session.joined'],
              }),
            );
          } else {
            // All other bundles → 404.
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
    // and captures child object applies in memory for assertion.

    function makeStatusApplier(): ObjectApplier {
      const recordAndMaybePatchStatus = async (obj: K8sObject): Promise<void> => {
        appliedObjects.push(obj);
        const typed = obj as unknown as {
          metadata: { name: string };
          status?: unknown;
          kind?: string;
        };
        // Only forward status patches to the cluster (child channel create is in-memory only).
        if (!typed.status || typed.kind !== 'CollaborativeDocument') return;
        const r = kctlRaw(
          [
            'patch',
            'collaborativedocument',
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
        async get(
          _apiVersion: string,
          kind: string,
          _namespace: string,
          name: string,
        ): Promise<K8sObject | null> {
          // Simulate the child RealtimeChannel being Ready immediately after apply.
          if (kind === 'RealtimeChannel') {
            return {
              apiVersion: 'platform.connorhoehn.dev/v1alpha1',
              kind: 'RealtimeChannel',
              metadata: { name, namespace: TEST_NAMESPACE },
              status: { phase: 'Ready' },
            };
          }
          return null;
        },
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

    // ── Spy DDB client ────────────────────────────────────────────────────────

    function makeSpyDdbClient() {
      return {
        async describeTable(): Promise<{ Table?: undefined }> { return {}; },
        async createTable(): Promise<void> { /* no-op */ },
        async updateTimeToLive(): Promise<void> { /* no-op */ },
        async deleteTable(params: { TableName: string }): Promise<void> {
          deletedTables.push(params.TableName);
        },
      };
    }

    // ── Spy S3 client ─────────────────────────────────────────────────────────

    function makeSpyS3Client() {
      return {
        async headBucket(): Promise<void> { throw Object.assign(new Error('NoSuchBucket'), { name: 'NoSuchBucket' }); },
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
      dryRun?: boolean;
      s3Client?: ReturnType<typeof makeSpyS3Client>;
    }): CollaborativeDocumentReconciler {
      const bundleResolver = new BundleResolver({
        eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
        cacheTtlMs: 0,
      });
      const infraProvisioner = new InfraProvisioner({
        ddbClient: makeSpyDdbClient(),
        s3Client: opts?.s3Client ?? makeSpyS3Client(),
        dryRun: opts?.dryRun ?? true,
      });
      return new CollaborativeDocumentReconciler({
        applier: opts?.applier ?? makeStatusApplier(),
        bundleResolver,
        controlPlaneClient: opts?.cpStub ?? makeControlPlaneStub(),
        infraProvisioner,
      });
    }

    // ── Fetch a CR from the real cluster ──────────────────────────────────────

    function fetchCr(name: string): CollaborativeDocumentCR {
      const r = kctlRaw(
        ['get', `collaborativedocument/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get CollaborativeDocument CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as CollaborativeDocumentCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
      // Apply the RealtimeChannel CRD first (CollaborativeDocument creates children).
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

      // Apply the CollaborativeDocument CRD inline (no Helm conditionals).
      const collabDocCRDYaml = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: collaborativedocuments.platform.connorhoehn.dev
spec:
  group: platform.connorhoehn.dev
  names:
    kind: CollaborativeDocument
    listKind: CollaborativeDocumentList
    plural: collaborativedocuments
    singular: collaborativedocument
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
              required: [channel, eventBundle, snapshotStore, permissions]
              properties:
                channel:
                  type: string
                eventBundle:
                  type: string
                snapshotStore:
                  type: object
                  required: [backend]
                  properties:
                    backend:
                      type: string
                      enum: [ddb, s3]
                    tableName:
                      type: string
                    bucketName:
                      type: string
                    checkpointIntervalMs:
                      type: integer
                    retentionDays:
                      type: integer
                    retainOnDelete:
                      type: boolean
                awareness:
                  type: object
                  properties:
                    debounceMs:
                      type: integer
                    heartbeatMs:
                      type: integer
                permissions:
                  type: object
                  required: [editors]
                  properties:
                    editors:
                      type: array
                      items:
                        type: string
                    viewers:
                      type: array
                      items:
                        type: string
            status:
              type: object
              x-kubernetes-preserve-unknown-fields: true
      subresources:
        status: {}
`;
      const crdTmp = `/tmp/collab-doc-crd-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(crdTmp, collabDocCRDYaml);
      try {
        execSync(
          `kubectl apply -f ${crdTmp} --kubeconfig=${KUBECONFIG}`,
          { stdio: 'pipe', timeout: 30_000 },
        );
      } finally {
        fs.rmSync(crdTmp, { force: true });
      }
      execSync(
        `kubectl wait crd collaborativedocuments.platform.connorhoehn.dev` +
          ` --for=condition=Established --timeout=60s --kubeconfig=${KUBECONFIG}`,
        { stdio: 'pipe', timeout: 70_000 },
      );

      // Create an isolated test namespace.
      execSync(
        `kubectl create namespace ${TEST_NAMESPACE} --kubeconfig=${KUBECONFIG} 2>/dev/null || true`,
        { stdio: 'pipe', timeout: 10_000 },
      );

      // Start the event-catalog HTTP stub.
      eventCatalogPort = await startEventCatalogStub();
    }, 180_000);

    afterAll(async () => {
      // Stop the HTTP stub.
      await new Promise<void>((resolve) => eventCatalogServer?.close(() => resolve()));

      // Delete the test namespace (cascades all CRs created during the suite).
      try {
        execSync(
          `kubectl delete namespace ${TEST_NAMESPACE} --kubeconfig=${KUBECONFIG} --ignore-not-found --timeout=60s`,
          { stdio: 'pipe', timeout: 70_000 },
        );
      } catch {
        // Best-effort namespace cleanup.
      }
    });

    afterEach(() => {
      publishedManifests.clear();
      unpublishedKeys.clear();
      appliedObjects.length = 0;
      deletedTables.length = 0;
      deletedBuckets.length = 0;
      createdBuckets.length = 0;
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'reconciles CollaborativeDocument (ddb backend) to phase=Ready + synthesizes child RealtimeChannel',
      async () => {
        const crName = `collab-doc-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR to the real cluster (ddb snapshot backend).
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: docs:my-doc
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: ddb
    retainOnDelete: true
  awareness:
    debounceMs: 50
    heartbeatMs: 5000
  permissions:
    editors: [role:editor]
    viewers: [role:viewer]
`);

        // 2. Fetch the CR and reconcile inline.
        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        // 3. Wait for status.phase === 'Ready'.
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // 4. Verify child RealtimeChannel was synthesized.
        const childApply = appliedObjects.find(
          (o) => o.kind === 'RealtimeChannel' && o.metadata.name === `${crName}-channel`,
        );
        expect(childApply).toBeDefined();
        expect(childApply?.metadata.namespace).toBe(TEST_NAMESPACE);

        // 5. Verify awareness config was forwarded to the child channel spec.
        const childSpec = childApply?.spec as Record<string, unknown> | undefined;
        expect(childSpec?.['awareness']).toBeDefined();
        const awarenessSpec = childSpec?.['awareness'] as Record<string, unknown>;
        expect(awarenessSpec['debounceMs']).toBe(50);
        expect(awarenessSpec['heartbeatMs']).toBe(5000);

        // 6. Verify status.resources.realtimeChannelRef.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        const channelRef = resources?.['realtimeChannelRef'] as Record<string, string> | undefined;
        expect(channelRef?.['name']).toBe(`${crName}-channel`);
        expect(channelRef?.['namespace']).toBe(TEST_NAMESPACE);

        // 7. Verify schemaFingerprint from the stub bundle.
        expect(resources?.['schemaFingerprint']).toBe('fp-crdt-stub-abc123');

        // 8. Verify ControlPlane published the manifest.
        const cpKey = `CollaborativeDocument/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.kind).toBe('CollaborativeDocument');
        expect(published.schemaFingerprint).toBe('fp-crdt-stub-abc123');
        const publishedSpec = published.spec as Record<string, unknown>;
        expect(publishedSpec['channel']).toBe('docs:my-doc');
        expect(publishedSpec['childRealtimeChannel']).toBe(`${crName}-channel`);
      },
      60_000,
    );

    it(
      'S3 backend: ensureS3Bucket called + bucket ref appears in status.resources',
      async () => {
        const crName = `collab-s3-${randomBytes(3).toString('hex')}`;
        const spyS3 = makeSpyS3Client();

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: docs:s3-doc
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: s3
    bucketName: my-custom-bucket-${crName}
    retainOnDelete: true
  permissions:
    editors: [role:editor]
`);

        const cr = fetchCr(crName);
        const bundleResolver = new BundleResolver({
          eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
          cacheTtlMs: 0,
        });
        const infraProvisioner = new InfraProvisioner({
          ddbClient: makeSpyDdbClient(),
          s3Client: spyS3,
          dryRun: false,
        });
        const reconciler = new CollaborativeDocumentReconciler({
          applier: makeStatusApplier(),
          bundleResolver,
          controlPlaneClient: makeControlPlaneStub(),
          infraProvisioner,
        });

        await reconciler.reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // S3 bucket was created.
        expect(createdBuckets).toContain(`my-custom-bucket-${crName}`);

        // Status includes snapshotBucket.
        const status = readCrStatus(crName);
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        expect(resources?.['snapshotBucket']).toBe(`my-custom-bucket-${crName}`);
      },
      60_000,
    );

    it(
      'missing bundle → phase=Failed with BundleNotFound condition',
      async () => {
        const crName = `bad-bundle-cd-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: docs:bad-bundle
  eventBundle: nonexistent-bundle@1.0.0
  snapshotStore:
    backend: ddb
  permissions:
    editors: [role:editor]
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => {
          const phase = readCrStatus(crName)?.['phase'];
          return phase === 'Failed' || phase === 'WaitingForChannel';
        }, 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Failed');

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const bundleCond = conditions?.find((c) => c['type'] === 'BundleResolved');
        expect(bundleCond?.['reason']).toBe('BundleNotFound');

        // ControlPlaneClient must NOT have been called.
        expect(publishedManifests.size).toBe(0);
      },
      60_000,
    );

    it(
      'cascade delete with retain=true → snapshot table NOT deleted',
      async () => {
        const crName = `retain-true-cd-${randomBytes(3).toString('hex')}`;
        const tableName = `collab-doc-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: docs:retain-true
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: ddb
    retainOnDelete: true
  permissions:
    editors: [role:editor]
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion path.
        const spyDdb = makeSpyDdbClient();
        const infraSpy = new InfraProvisioner({ ddbClient: spyDdb, dryRun: false });
        const reconcilerSpy = new CollaborativeDocumentReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        const deletingCr: CollaborativeDocumentCR = {
          ...cr,
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { snapshotTable: tableName } },
        };

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=true → deleteTable must NOT have been called.
        expect(deletedTables).toHaveLength(0);
      },
      60_000,
    );

    it(
      'cascade delete with retain=false → snapshot table IS deleted',
      async () => {
        const crName = `retain-false-cd-${randomBytes(3).toString('hex')}`;
        const tableName = `collab-doc-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: docs:retain-false
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: ddb
    retainOnDelete: false
  permissions:
    editors: [role:editor]
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion path with retainOnDelete=false.
        const spyDdb = makeSpyDdbClient();
        const infraSpy = new InfraProvisioner({ ddbClient: spyDdb, dryRun: false });
        const reconcilerSpy = new CollaborativeDocumentReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        const deletingCr: CollaborativeDocumentCR = {
          ...cr,
          spec: {
            ...cr.spec,
            snapshotStore: {
              ...cr.spec.snapshotStore,
              retainOnDelete: false,
            },
          },
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { snapshotTable: tableName } },
        };

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=false → deleteTable must have been called.
        expect(deletedTables).toContain(tableName);
      },
      60_000,
    );

    it(
      'cascade delete with retain=false + S3 backend → snapshot bucket IS deleted',
      async () => {
        const crName = `retain-false-s3-${randomBytes(3).toString('hex')}`;
        const bucketName = `collab-doc-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: docs:retain-false-s3
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: s3
    retainOnDelete: false
  permissions:
    editors: [role:editor]
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion with retainOnDelete=false + S3 backend.
        const spyS3 = {
          async headBucket(): Promise<void> { return; },
          async createBucket(): Promise<void> { /* no-op */ },
          async deleteBucket(params: { Bucket: string }): Promise<void> {
            deletedBuckets.push(params.Bucket);
          },
        };
        const spyDdb = makeSpyDdbClient();
        const infraSpy = new InfraProvisioner({ ddbClient: spyDdb, s3Client: spyS3, dryRun: false });
        const reconcilerSpy = new CollaborativeDocumentReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        const deletingCr: CollaborativeDocumentCR = {
          ...cr,
          spec: {
            ...cr.spec,
            snapshotStore: {
              ...cr.spec.snapshotStore,
              retainOnDelete: false,
            },
          },
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { snapshotBucket: bucketName } },
        };

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=false + S3 → deleteS3Bucket must have been called.
        expect(deletedBuckets).toContain(bucketName);
      },
      60_000,
    );
  },
);
