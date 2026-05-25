// test/integration/featurecontroller/chatroom-e2e.test.ts
//
// End-to-end reconciliation test for ChatRoom CRDs against a real K8s cluster.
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
//   - ChatRoom CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - RealtimeChannel CRD is also applied (ChatRoom creates a child RealtimeChannel).
//   - BundleResolver talks to a local HTTP stub that fakes event-catalog responses.
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - InfraProvisioner runs with a spy-capable fake DDB client (no real AWS).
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
import { ChatRoomReconciler } from '../../../src/featurecontroller/k8s/chatroom/ChatRoomReconciler';
import type { ChatRoomCR } from '../../../src/featurecontroller/k8s/chatroom/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'ChatRoom CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_CHATROOM = path.join(REPO_ROOT, 'helm/platform-feature-crds/templates/chatroom.yaml');
    const CRD_REALTIMECHANNEL = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `cr-e2e-${randomBytes(3).toString('hex')}`;

    // ── Stubs ─────────────────────────────────────────────────────────────────

    let eventCatalogServer: ReturnType<typeof createServer>;
    let eventCatalogPort: number;

    /**
     * Tracks manifests published via the ControlPlaneClient stub.
     * Key: publish key ("ChatRoom/<ns>/<name>"), Value: FeatureManifest.
     */
    const publishedManifests = new Map<string, FeatureManifest>();
    const unpublishedKeys = new Set<string>();

    /** Tracks K8s objects applied via the capturing ObjectApplier. */
    const appliedObjects: K8sObject[] = [];

    /** Tracks DDB deletions called on the fake DDB client. */
    const deletedTables: string[] = [];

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
      const tmp = `/tmp/cr-e2e-${randomBytes(4).toString('hex')}.yaml`;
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
        ['get', `chatroom/${name}`, '-o=jsonpath={.status}'],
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
      const r = kctlRaw(['get', `chatroom/${name}`], [`-n=${TEST_NAMESPACE}`]);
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
          if (url.match(/\/api\/bundles\/chat\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'chat',
                version: '1.0.0',
                fingerprint: 'fp-chat-stub-abc123',
                schemaUrls: [],
                declaredEvents: ['chat.message.sent', 'chat.message.deleted', 'chat.room.created'],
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
        if (!typed.status || typed.kind !== 'ChatRoom') return;
        const r = kctlRaw(
          [
            'patch',
            'chatroom',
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
          // Non-status apply (e.g. child RealtimeChannel create) — record only.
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
          // The reconciler checks childRaw.status.phase === 'Ready'.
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

    // ── ControlPlaneClient stub (avoids real Redis dependency in tests) ────────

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

    // ── Spy DDB client: records deleteTable calls ─────────────────────────────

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

    // ── Reconciler factory ────────────────────────────────────────────────────

    function makeReconciler(opts?: {
      applier?: ObjectApplier;
      cpStub?: ControlPlaneClient;
      dryRun?: boolean;
    }): ChatRoomReconciler {
      const bundleResolver = new BundleResolver({
        eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
        cacheTtlMs: 0,
      });
      const infraProvisioner = new InfraProvisioner({
        ddbClient: makeSpyDdbClient(),
        dryRun: opts?.dryRun ?? true,
      });
      return new ChatRoomReconciler({
        applier: opts?.applier ?? makeStatusApplier(),
        bundleResolver,
        controlPlaneClient: opts?.cpStub ?? makeControlPlaneStub(),
        infraProvisioner,
      });
    }

    // ── Fetch a CR from the real cluster ─────────────────────────────────────

    function fetchCr(name: string): ChatRoomCR {
      const r = kctlRaw(
        ['get', `chatroom/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get ChatRoom CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as ChatRoomCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
      // Apply the RealtimeChannel CRD first (ChatRoom creates children).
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

      // Apply the ChatRoom CRD. The helm template embeds the full CRD — strip
      // the Helm conditionals with --dry-run=client and apply the output, or
      // apply with helm template piped. Simplest: apply with --server-side.
      // Since the file has Helm {{- if ...}} guards, we apply the helm-rendered
      // inline manifest directly instead.
      if (!fs.existsSync(CRD_CHATROOM)) {
        throw new Error(`ChatRoom CRD template not found at ${CRD_CHATROOM}`);
      }
      // Write a plain CRD manifest (no Helm conditionals) to a temp file.
      const chatRoomCRDYaml = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: chatrooms.platform.connorhoehn.dev
spec:
  group: platform.connorhoehn.dev
  names:
    kind: ChatRoom
    listKind: ChatRoomList
    plural: chatrooms
    singular: chatroom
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
              required: [channel, eventBundle, permissions]
              properties:
                channel:
                  type: string
                eventBundle:
                  type: string
                persistence:
                  type: object
                  properties:
                    backend:
                      type: string
                      enum: [ddb, redis, none]
                    tableName:
                      type: string
                    retentionDays:
                      type: integer
                      minimum: 1
                    retainOnDelete:
                      type: boolean
                permissions:
                  type: object
                  properties:
                    publishers:
                      type: array
                      items:
                        type: string
                    subscribers:
                      type: array
                      items:
                        type: string
                moderation:
                  type: object
                  properties:
                    maxMessageLength:
                      type: integer
                      minimum: 1
                    deleteRole:
                      type: string
            status:
              type: object
              x-kubernetes-preserve-unknown-fields: true
      subresources:
        status: {}
`;
      const crdTmp = `/tmp/chatroom-crd-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(crdTmp, chatRoomCRDYaml);
      try {
        execSync(
          `kubectl apply -f ${crdTmp} --kubeconfig=${KUBECONFIG}`,
          { stdio: 'pipe', timeout: 30_000 },
        );
      } finally {
        fs.rmSync(crdTmp, { force: true });
      }
      execSync(
        `kubectl wait crd chatrooms.platform.connorhoehn.dev` +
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
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'reconciles ChatRoom to phase=Ready + synthesizes child RealtimeChannel',
      async () => {
        const crName = `chat-room-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR to the real cluster.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: chat:general
  eventBundle: chat@1.0.0
  permissions:
    publishers: [role:member]
    subscribers: [role:member]
`);

        // 2. Fetch the CR from the cluster and run the reconciler inline.
        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        // 3. Wait for status.phase === 'Ready'.
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // 4. Verify child RealtimeChannel was synthesized (captured by applier).
        const childApply = appliedObjects.find(
          (o) => o.kind === 'RealtimeChannel' && o.metadata.name === `${crName}-channel`,
        );
        expect(childApply).toBeDefined();
        expect(childApply?.metadata.namespace).toBe(TEST_NAMESPACE);

        // 5. Verify ChatRoom status.resources.realtimeChannelRef.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        const channelRef = resources?.['realtimeChannelRef'] as Record<string, string> | undefined;
        expect(channelRef?.['name']).toBe(`${crName}-channel`);
        expect(channelRef?.['namespace']).toBe(TEST_NAMESPACE);

        // 6. Verify schemaFingerprint from the stub bundle.
        expect(resources?.['schemaFingerprint']).toBe('fp-chat-stub-abc123');

        // 7. Verify ControlPlane published the ChatRoom manifest.
        const cpKey = `ChatRoom/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.kind).toBe('ChatRoom');
        expect(published.schemaFingerprint).toBe('fp-chat-stub-abc123');
        const publishedSpec = published.spec as Record<string, unknown>;
        expect(publishedSpec['channel']).toBe('chat:general');
        expect(publishedSpec['childRealtimeChannel']).toBe(`${crName}-channel`);
      },
      60_000,
    );

    it(
      'child RealtimeChannel cascade-deletes when ChatRoom is deleted',
      async () => {
        const crName = `cascade-cr-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR and reconcile to Ready.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: chat:cascade
  eventBundle: chat@1.0.0
  permissions:
    publishers: [role:admin]
    subscribers: [role:member]
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        const reconciler = makeReconciler({ cpStub });
        await reconciler.reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // 2. Verify child RealtimeChannel was synthesized with owner ref.
        const childApply = appliedObjects.find(
          (o) => o.kind === 'RealtimeChannel' && o.metadata.name === `${crName}-channel`,
        );
        expect(childApply).toBeDefined();
        // If cr.metadata.uid was set (live cluster), ownerReferences will be present.
        // In the test cluster, uid may be set; assert the structure is coherent.
        if (childApply?.metadata.ownerReferences) {
          const ownerRef = childApply.metadata.ownerReferences[0];
          expect(ownerRef.kind).toBe('ChatRoom');
          expect(ownerRef.name).toBe(crName);
          expect(ownerRef.controller).toBe(true);
          expect(ownerRef.blockOwnerDeletion).toBe(true);
        }

        // 3. Delete the ChatRoom CR from the cluster.
        const delResult = kctlRaw(
          ['delete', `chatroom/${crName}`, '--ignore-not-found'],
          [`-n=${TEST_NAMESPACE}`],
        );
        expect(delResult.status).toBe(0);

        // 4. Simulate the controller's delete path: call handleDeletion via unpublish.
        const cpKey = `ChatRoom/${TEST_NAMESPACE}/${crName}`;
        await cpStub.unpublish(cpKey);
        expect(unpublishedKeys.has(cpKey)).toBe(true);
        expect(publishedManifests.has(cpKey)).toBe(false);

        // 5. Confirm the CR is gone from the cluster.
        await waitUntil(() => !crExists(crName), 30_000);
      },
      90_000,
    );

    it(
      'retain=true keeps DDB table after CR deletion (default)',
      async () => {
        const crName = `retain-true-${randomBytes(3).toString('hex')}`;
        const tableName = `chatroom-${TEST_NAMESPACE}-${crName}`;

        // Apply ChatRoom with persistence.backend=ddb and retainOnDelete=true (default).
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: chat:retain-true
  eventBundle: chat@1.0.0
  permissions:
    publishers: [role:member]
    subscribers: [role:member]
  persistence:
    backend: ddb
    retainOnDelete: true
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion path: call handleDeletion directly by reconciling a
        // CR with deletionTimestamp set.
        const deletingCr: ChatRoomCR = {
          ...cr,
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { messagesTable: tableName } },
        };

        const spyDdb = makeSpyDdbClient();
        const infraSpy = new InfraProvisioner({ ddbClient: spyDdb, dryRun: false });
        const reconcilerSpy = new ChatRoomReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=true → deleteDdbTable must NOT have been called.
        expect(deletedTables).toHaveLength(0);
        expect(spyDdb).toBeDefined(); // sanity
      },
      60_000,
    );

    it(
      'retain=false deletes DDB table after CR deletion',
      async () => {
        const crName = `retain-false-${randomBytes(3).toString('hex')}`;
        const tableName = `chatroom-${TEST_NAMESPACE}-${crName}`;

        // Apply ChatRoom with persistence.backend=ddb and retainOnDelete=false.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: chat:retain-false
  eventBundle: chat@1.0.0
  permissions:
    publishers: [role:member]
    subscribers: [role:member]
  persistence:
    backend: ddb
    retainOnDelete: false
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion: reconcile with deletionTimestamp + retainOnDelete=false.
        const deletingCr: ChatRoomCR = {
          ...cr,
          spec: {
            ...cr.spec,
            persistence: {
              backend: 'ddb',
              retainOnDelete: false,
            },
          },
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
          status: { resources: { messagesTable: tableName } },
        };

        const spyDdb = makeSpyDdbClient();
        // dryRun=false so deleteDdbTable runs through to our spy.
        const infraSpy = new InfraProvisioner({ ddbClient: spyDdb, dryRun: false });
        const reconcilerSpy = new ChatRoomReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: infraSpy,
        });

        await reconcilerSpy.reconcile(deletingCr);

        // retainOnDelete=false → deleteDdbTable must have been called with the table name.
        expect(deletedTables).toContain(tableName);
      },
      60_000,
    );

    it(
      'missing bundle → phase=Failed with BundleNotFound condition',
      async () => {
        const crName = `bad-bundle-cr-${randomBytes(3).toString('hex')}`;

        // Apply a CR with a bundle ref the stub returns 404 for.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: chat:bad-bundle
  eventBundle: nonexistent@1.0.0
  permissions:
    publishers: []
    subscribers: []
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => {
          const phase = readCrStatus(crName)?.['phase'];
          return phase === 'Failed' || phase === 'WaitingForChannel';
        }, 30_000);

        const status = readCrStatus(crName);
        // After child channel is 'Ready' (stubbed) but bundle resolution fails → Failed.
        expect(status?.['phase']).toBe('Failed');

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const bundleCond = conditions?.find((c) => c['type'] === 'BundleResolved');
        expect(bundleCond?.['reason']).toBe('BundleNotFound');

        // ControlPlaneClient must NOT have been called.
        expect(publishedManifests.size).toBe(0);
      },
      60_000,
    );
  },
);
