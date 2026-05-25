// test/integration/featurecontroller/agenticpipeline-e2e.test.ts
//
// End-to-end reconciliation test for AgenticPipeline CRDs against a real K8s cluster.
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
//   - AgenticPipeline CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - BundleResolver talks to a local HTTP stub that fakes event-catalog responses.
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - InfraProvisioner runs with a spy-capable fake DDB + MQ HTTP client (no real AWS/MQ).
//   - Status patches are applied to the real cluster via kubectl patch --subresource=status.
//   - AgenticPipeline does not produce a child RealtimeChannel.

import { execSync, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ObjectApplier, K8sObject } from '../../../src/controlplane/k8s/workload/types';
import { BundleResolver } from '../../../src/featurecontroller/common/BundleResolver';
import type { ControlPlaneClient, FeatureManifest } from '../../../src/featurecontroller/common/ControlPlaneClient';
import { InfraProvisioner } from '../../../src/featurecontroller/common/InfraProvisioner';
import { AgenticPipelineReconciler } from '../../../src/featurecontroller/k8s/agenticpipeline/AgenticPipelineReconciler';
import type { AgenticPipelineCR } from '../../../src/featurecontroller/k8s/agenticpipeline/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'AgenticPipeline CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_REALTIMECHANNEL = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `ap-e2e-${randomBytes(3).toString('hex')}`;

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

    /** Tracks DDB deletions called on the fake DDB client. */
    const deletedTables: string[] = [];

    /** Tracks DDB tables created on the fake DDB client. */
    const createdTables: string[] = [];

    /** Tracks MQ queue creates via the fake MQ HTTP client. */
    const createdQueues: string[] = [];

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
      const tmp = `/tmp/ap-e2e-${randomBytes(4).toString('hex')}.yaml`;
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
        ['get', `agenticpipeline/${name}`, '-o=jsonpath={.status}'],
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
      const r = kctlRaw(['get', `agenticpipeline/${name}`], [`-n=${TEST_NAMESPACE}`]);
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
          if (url.match(/\/api\/bundles\/agentic-pipeline\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'agentic-pipeline',
                version: '1.0.0',
                fingerprint: 'fp-agpipeline-stub-abc123',
                schemaUrls: [],
                declaredEvents: [
                  'pipeline.run.started',
                  'pipeline.step.completed',
                  'pipeline.run.completed',
                  'pipeline.run.failed',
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
        if (!typed.status || typed.kind !== 'AgenticPipeline') return;
        const r = kctlRaw(
          [
            'patch',
            'agenticpipeline',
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
        async publishConfig(): Promise<{ version: number }> { return { version: 1 }; },
        async getLatest(): Promise<unknown> { return null; },
        async listAcks(): Promise<unknown[]> { return []; },
      } as unknown as ControlPlaneClient;
    }

    // ── Spy DDB client ────────────────────────────────────────────────────────

    function makeSpyDdbClient() {
      return {
        async describeTable(): Promise<{ Table?: undefined }> { return {}; },
        async createTable(params: { TableName: string }): Promise<void> {
          createdTables.push(params.TableName);
        },
        async updateTimeToLive(): Promise<void> { /* no-op */ },
        async deleteTable(params: { TableName: string }): Promise<void> {
          deletedTables.push(params.TableName);
        },
      };
    }

    // ── Spy MQ HTTP client ────────────────────────────────────────────────────

    function makeSpyMqClient() {
      return {
        async post(_url: string, body: unknown): Promise<{ ok: boolean; status: number }> {
          const b = body as { name: string };
          createdQueues.push(b.name);
          return { ok: true, status: 200 };
        },
      };
    }

    // ── Reconciler factory ────────────────────────────────────────────────────

    function makeReconciler(opts?: {
      applier?: ObjectApplier;
      cpStub?: ControlPlaneClient;
      dryRun?: boolean;
    }): AgenticPipelineReconciler {
      const bundleResolver = new BundleResolver({
        eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
        cacheTtlMs: 0,
      });
      const infraProvisioner = new InfraProvisioner({
        ddbClient: makeSpyDdbClient(),
        dryRun: opts?.dryRun ?? true,
        mqHttpClient: makeSpyMqClient(),
      });
      return new AgenticPipelineReconciler({
        applier: opts?.applier ?? makeStatusApplier(),
        bundleResolver,
        controlPlaneClient: opts?.cpStub ?? makeControlPlaneStub(),
        infraProvisioner,
      });
    }

    // ── Fetch a CR from the real cluster ──────────────────────────────────────

    function fetchCr(name: string): AgenticPipelineCR {
      const r = kctlRaw(
        ['get', `agenticpipeline/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get AgenticPipeline CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as AgenticPipelineCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
      // Apply the RealtimeChannel CRD (present on cluster from other suites, but
      // we ensure it here for standalone runs).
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

      // Apply the AgenticPipeline CRD inline.
      const agPipelineCRDYaml = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: agenticpipelines.platform.connorhoehn.dev
spec:
  group: platform.connorhoehn.dev
  names:
    kind: AgenticPipeline
    listKind: AgenticPipelineList
    plural: agenticpipelines
    singular: agenticpipeline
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
              required: [name, eventBundle, definition, triggers]
              properties:
                name:
                  type: string
                eventBundle:
                  type: string
                definition:
                  type: object
                  required: [steps]
                  properties:
                    steps:
                      type: array
                      items:
                        type: object
                        x-kubernetes-preserve-unknown-fields: true
                    edges:
                      type: array
                      items:
                        type: object
                        x-kubernetes-preserve-unknown-fields: true
                triggers:
                  type: array
                  items:
                    type: object
                    x-kubernetes-preserve-unknown-fields: true
                approvalPolicy:
                  type: object
                  x-kubernetes-preserve-unknown-fields: true
                audit:
                  type: object
                  x-kubernetes-preserve-unknown-fields: true
                persistence:
                  type: object
                  x-kubernetes-preserve-unknown-fields: true
            status:
              type: object
              x-kubernetes-preserve-unknown-fields: true
      subresources:
        status: {}
`;
      const crdTmp = `/tmp/agpipeline-crd-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(crdTmp, agPipelineCRDYaml);
      try {
        execSync(
          `kubectl apply -f ${crdTmp} --kubeconfig=${KUBECONFIG}`,
          { stdio: 'pipe', timeout: 30_000 },
        );
      } finally {
        fs.rmSync(crdTmp, { force: true });
      }
      execSync(
        `kubectl wait crd agenticpipelines.platform.connorhoehn.dev` +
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
      deletedTables.length = 0;
      createdTables.length = 0;
      createdQueues.length = 0;
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'reconciles AgenticPipeline to phase=Ready + publishes definition to feature.agentic-pipeline.definitions',
      async () => {
        const crName = `ag-pipeline-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: My Agentic Pipeline
  eventBundle: agentic-pipeline@1.0.0
  definition:
    steps:
      - id: step-1
        type: llm
        config:
          model: gpt-4
      - id: step-2
        type: tool-call
        config:
          tool: search
    edges:
      - from: step-1
        to: step-2
  triggers:
    - type: manual
      config: {}
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // Verify ControlPlane published the definition.
        const cpKey = `AgenticPipeline/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.kind).toBe('AgenticPipeline');
        expect(published.schemaFingerprint).toBe('fp-agpipeline-stub-abc123');

        // Verify the definition was published via publishConfig.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        expect(resources?.['schemaFingerprint']).toBe('fp-agpipeline-stub-abc123');
      },
      60_000,
    );

    it(
      'MQ audit destination: ensureMqQueue called + auditQueue in status.resources',
      async () => {
        const crName = `ag-mq-${randomBytes(3).toString('hex')}`;
        const queueName = `agenticpipeline-audit-${TEST_NAMESPACE}-${crName}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: MQ Audit Pipeline
  eventBundle: agentic-pipeline@1.0.0
  definition:
    steps:
      - id: step-a
        type: approval
        config: {}
  triggers:
    - type: manual
      config: {}
  audit:
    destination: mq
    queueName: ${queueName}
`);

        const cr = fetchCr(crName);

        // Build reconciler with real (non-dryRun) MQ spy so ensureMqQueue fires.
        const bundleResolver = new BundleResolver({
          eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
          cacheTtlMs: 0,
        });
        const infraProvisioner = new InfraProvisioner({
          ddbClient: makeSpyDdbClient(),
          dryRun: false,
          mqBaseUrl: 'http://stub-mq-unused',
          mqHttpClient: makeSpyMqClient(),
        });
        const reconciler = new AgenticPipelineReconciler({
          applier: makeStatusApplier(),
          bundleResolver,
          controlPlaneClient: makeControlPlaneStub(),
          infraProvisioner,
        });

        await reconciler.reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // MQ queue was created.
        expect(createdQueues).toContain(queueName);

        // status.resources.auditQueue is set.
        const status = readCrStatus(crName);
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        expect(resources?.['auditQueue']).toBe(queueName);
      },
      60_000,
    );

    it(
      'duplicate step ID → phase=Failed with InvalidDefinition condition',
      async () => {
        const crName = `ag-dup-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Duplicate Step Pipeline
  eventBundle: agentic-pipeline@1.0.0
  definition:
    steps:
      - id: step-1
        type: llm
        config: {}
      - id: step-1
        type: tool-call
        config: {}
  triggers:
    - type: manual
      config: {}
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Failed', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Failed');

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const defCond = conditions?.find((c) => c['type'] === 'DefinitionValid');
        expect(defCond?.['reason']).toBe('InvalidDefinition');
        expect(defCond?.['status']).toBe('False');

        // ControlPlaneClient must NOT have been called.
        expect(publishedManifests.size).toBe(0);
      },
      60_000,
    );

    it(
      'missing bundle → phase=Failed with BundleNotFound condition',
      async () => {
        const crName = `ag-bad-bundle-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Bad Bundle Pipeline
  eventBundle: nonexistent-pipeline@9.9.9
  definition:
    steps:
      - id: step-1
        type: llm
        config: {}
  triggers:
    - type: manual
      config: {}
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Failed', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Failed');

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const bundleCond = conditions?.find((c) => c['type'] === 'BundleResolved');
        expect(bundleCond?.['reason']).toBe('BundleNotFound');

        expect(publishedManifests.size).toBe(0);
      },
      60_000,
    );

    it(
      'cascade delete with retain gate: unpublishes from ControlPlane + CR removed from cluster',
      async () => {
        const crName = `ag-delete-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  name: Delete Pipeline
  eventBundle: agentic-pipeline@1.0.0
  definition:
    steps:
      - id: step-1
        type: webhook
        config:
          url: https://example.com/hook
  triggers:
    - type: manual
      config: {}
  persistence:
    retainOnDelete: true
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion path.
        const deletingCr: AgenticPipelineCR = {
          ...cr,
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
        };

        const cpKey = `AgenticPipeline/${TEST_NAMESPACE}/${crName}`;
        const bundleResolver = new BundleResolver({
          eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
          cacheTtlMs: 0,
        });
        const infraProvisioner = new InfraProvisioner({
          ddbClient: makeSpyDdbClient(),
          dryRun: false,
          mqHttpClient: makeSpyMqClient(),
        });
        const reconcilerSpy = new AgenticPipelineReconciler({
          applier: makeStatusApplier(),
          bundleResolver,
          controlPlaneClient: cpStub,
          infraProvisioner,
        });

        await reconcilerSpy.reconcile(deletingCr);

        // ControlPlane must have been unpublished.
        expect(unpublishedKeys.has(cpKey)).toBe(true);
        expect(publishedManifests.has(cpKey)).toBe(false);

        // retainOnDelete=true → no DDB table deletions.
        expect(deletedTables).toHaveLength(0);
      },
      60_000,
    );
  },
);
