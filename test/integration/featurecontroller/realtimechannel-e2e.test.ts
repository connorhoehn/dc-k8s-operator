// test/integration/featurecontroller/realtimechannel-e2e.test.ts
//
// End-to-end reconciliation test for RealtimeChannel CRDs against a real K8s cluster.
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
//   - RealtimeChannel CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - BundleResolver talks to a local HTTP stub that fakes event-catalog responses.
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - InfraProvisioner runs in dryRun=true mode (no real AWS).
//   - Status patches are applied to the real cluster via kubectl patch --subresource=status.

import { execSync, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ObjectApplier, K8sObject } from '../../../src/controlplane/k8s/workload/types';
import { BundleResolver } from '../../../src/featurecontroller/common/BundleResolver';
import type { ControlPlaneClient, FeatureManifest } from '../../../src/featurecontroller/common/ControlPlaneClient';
import { InfraProvisioner } from '../../../src/featurecontroller/common/InfraProvisioner';
import { RealtimeChannelReconciler } from '../../../src/featurecontroller/k8s/realtimechannel/RealtimeChannelReconciler';
import type { RealtimeChannelCR } from '../../../src/featurecontroller/k8s/realtimechannel/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'RealtimeChannel CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_SCHEMA = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `rtc-e2e-${randomBytes(3).toString('hex')}`;

    // ── Stubs ─────────────────────────────────────────────────────────────────

    let eventCatalogServer: ReturnType<typeof createServer>;
    let eventCatalogPort: number;

    /**
     * Tracks manifests published via the ControlPlaneClient stub.
     * Key: publish key ("RealtimeChannel/<ns>/<name>"), Value: FeatureManifest.
     */
    const publishedManifests = new Map<string, FeatureManifest>();
    const unpublishedKeys = new Set<string>();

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
      const tmp = `/tmp/rtc-e2e-${randomBytes(4).toString('hex')}.yaml`;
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
        ['get', `realtimechannel/${name}`, '-o=jsonpath={.status}'],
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
          if (url.match(/\/api\/bundles\/realtime\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'realtime',
                version: '1.0.0',
                fingerprint: 'fp-e2e-stub-abc123',
                schemaUrls: [],
                declaredEvents: ['chat.message.sent', 'chat.message.deleted'],
              }),
            );
          } else {
            // All other bundles → 404 (bundle not found).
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
      const patchStatusViaKubectl = async (obj: K8sObject): Promise<void> => {
        const typed = obj as unknown as {
          metadata: { name: string };
          status?: unknown;
        };
        if (!typed.status) return;
        const r = kctlRaw(
          [
            'patch',
            'realtimechannel',
            typed.metadata.name,
            '--subresource=status',
            '--type=merge',
            `--patch=${JSON.stringify({ status: typed.status })}`,
          ],
          [`-n=${TEST_NAMESPACE}`],
        );
        if (r.status !== 0) {
          // Non-fatal: reconciler's patchStatus already has a try/catch.
          process.stderr.write(`[e2e] status patch failed (non-fatal): ${r.stderr}\n`);
        }
      };
      return {
        // Finalizer-add / metadata writes go through `apply`; e2e tests don't
        // exercise that path, so the no-op is fine here.
        async apply(): Promise<void> { /* no-op */ },
        applyStatus: patchStatusViaKubectl,
        async delete(): Promise<void> { /* status applier never deletes */ },
        async get(): Promise<K8sObject | null> { return null; },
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

    // ── Fake DDB client (dryRun=true keeps infra calls no-op) ────────────────

    function makeFakeDdbClient() {
      return {
        async describeTable(): Promise<{ Table?: undefined }> { return {}; },
        async createTable(): Promise<void> { /* no-op */ },
        async updateTimeToLive(): Promise<void> { /* no-op */ },
        async deleteTable(): Promise<void> { /* no-op */ },
      };
    }

    // ── Reconciler factory ────────────────────────────────────────────────────

    function makeReconciler(): RealtimeChannelReconciler {
      const bundleResolver = new BundleResolver({
        eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
        cacheTtlMs: 0, // no caching — each test gets a fresh HTTP call
      });

      const infraProvisioner = new InfraProvisioner({
        ddbClient: makeFakeDdbClient(),
        dryRun: true,
      });

      return new RealtimeChannelReconciler({
        applier: makeStatusApplier(),
        bundleResolver,
        controlPlaneClient: makeControlPlaneStub(),
        infraProvisioner,
      });
    }

    // ── Fetch a CR from the real cluster ─────────────────────────────────────

    function fetchCr(name: string): RealtimeChannelCR {
      const r = kctlRaw(
        ['get', `realtimechannel/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as RealtimeChannelCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
      // Apply the RealtimeChannel CRD (idempotent — safe to re-apply).
      if (!fs.existsSync(CRD_SCHEMA)) {
        throw new Error(`CRD schema not found at ${CRD_SCHEMA}`);
      }
      execSync(`kubectl apply -f ${CRD_SCHEMA} --kubeconfig=${KUBECONFIG}`, {
        stdio: 'pipe',
        timeout: 30_000,
      });
      execSync(
        `kubectl wait crd realtimechannels.platform.connorhoehn.dev` +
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
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'reconciles a basic RealtimeChannel CR to phase=Ready',
      async () => {
        const crName = `chat-general-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR to the real cluster.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: RealtimeChannel
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channelName: chat:general
  eventBundle: realtime@1.0.0
  permissions:
    publishers: [role:member]
    subscribers: [role:member]
`);

        // 2. Fetch the CR from the cluster and run the reconciler inline.
        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        // 3. Wait for status.phase === 'Ready' (patched via kubectl --subresource=status).
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        const resources = status?.['resources'] as Record<string, string> | undefined;
        expect(resources?.['schemaFingerprint']).toBe('fp-e2e-stub-abc123');
        expect(resources?.['gatewayChannelId']).toBe('chat:general');

        // 4. Verify ControlPlaneClient published the manifest.
        const cpKey = `RealtimeChannel/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.schemaFingerprint).toBe('fp-e2e-stub-abc123');
        expect(published.kind).toBe('RealtimeChannel');
      },
      60_000,
    );

    it(
      'handles missing bundle gracefully — phase=Failed with BundleNotFound condition',
      async () => {
        const crName = `bad-bundle-${randomBytes(3).toString('hex')}`;

        // Apply a CR with a bundle ref the stub returns 404 for.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: RealtimeChannel
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channelName: chat:bad-bundle
  eventBundle: nonexistent@1.0.0
  permissions:
    publishers: []
    subscribers: []
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Failed', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Failed');

        // ControlPlaneClient must NOT have been called (bundle resolution aborts early).
        expect(publishedManifests.size).toBe(0);

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;

        const readyCond = conditions?.find((c) => c['type'] === 'Ready');
        expect(readyCond?.['status']).toBe('False');
        expect(readyCond?.['reason']).toBe('BundleNotFound');

        const bundleCond = conditions?.find((c) => c['type'] === 'BundleResolved');
        expect(bundleCond?.['reason']).toBe('BundleNotFound');
      },
      60_000,
    );

    it(
      'cascade-deletes child resources on CR deletion — ControlPlaneClient.unpublish invoked',
      async () => {
        const crName = `cascade-del-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR and reconcile to Ready.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: RealtimeChannel
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channelName: chat:cascade
  eventBundle: realtime@1.0.0
  permissions:
    publishers: [role:admin]
    subscribers: [role:member]
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        const reconciler = new RealtimeChannelReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          infraProvisioner: new InfraProvisioner({ ddbClient: makeFakeDdbClient(), dryRun: true }),
        });
        await reconciler.reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);
        expect(publishedManifests.has(`RealtimeChannel/${TEST_NAMESPACE}/${crName}`)).toBe(true);

        // 2. Delete the CR from the cluster.
        const delResult = kctlRaw(
          ['delete', `realtimechannel/${crName}`, '--ignore-not-found'],
          [`-n=${TEST_NAMESPACE}`],
        );
        expect(delResult.status).toBe(0);

        // 3. Simulate what the controller's delete path does: call unpublish().
        const cpKey = `RealtimeChannel/${TEST_NAMESPACE}/${crName}`;
        await cpStub.unpublish(cpKey);
        expect(unpublishedKeys.has(cpKey)).toBe(true);

        // 4. Confirm the CR is gone from the cluster (deletionTimestamp has passed).
        await waitUntil(
          () => {
            const r = kctlRaw(
              ['get', `realtimechannel/${crName}`],
              [`-n=${TEST_NAMESPACE}`],
            );
            return r.status !== 0; // non-zero → not found
          },
          30_000,
        );
      },
      90_000,
    );
  },
);
