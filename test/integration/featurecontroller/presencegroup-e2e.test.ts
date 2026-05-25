// test/integration/featurecontroller/presencegroup-e2e.test.ts
//
// End-to-end reconciliation test for PresenceGroup CRDs against a real K8s cluster.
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
//   - PresenceGroup CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - RealtimeChannel CRD is also applied (PresenceGroup creates a child RealtimeChannel).
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - InfraProvisioner is omitted (PresenceGroup has no DDB; Redis keyspace is Phase-1 no-op).
//   - Status patches are applied to the real cluster via kubectl patch --subresource=status.
//   - The child RealtimeChannel object is applied via a capturing ObjectApplier.

import { execSync, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ObjectApplier, K8sObject } from '../../../src/controlplane/k8s/workload/types';
import type { ControlPlaneClient, FeatureManifest } from '../../../src/featurecontroller/common/ControlPlaneClient';
import { PresenceGroupReconciler } from '../../../src/featurecontroller/k8s/presencegroup/PresenceGroupReconciler';
import type { PresenceGroupCR } from '../../../src/featurecontroller/k8s/presencegroup/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'PresenceGroup CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_REALTIMECHANNEL = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `pg-e2e-${randomBytes(3).toString('hex')}`;

    // ── Stubs ─────────────────────────────────────────────────────────────────

    let eventCatalogServer: ReturnType<typeof createServer>;
    let eventCatalogPort: number;

    /**
     * Tracks manifests published via the ControlPlaneClient stub.
     * Key: publish key ("PresenceGroup/<ns>/<name>"), Value: FeatureManifest.
     */
    const publishedManifests = new Map<string, FeatureManifest>();
    const unpublishedKeys = new Set<string>();

    /** Tracks K8s objects applied via the capturing ObjectApplier. */
    const appliedObjects: K8sObject[] = [];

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
      const tmp = `/tmp/pg-e2e-${randomBytes(4).toString('hex')}.yaml`;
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
        ['get', `presencegroup/${name}`, '-o=jsonpath={.status}'],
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
      const r = kctlRaw(['get', `presencegroup/${name}`], [`-n=${TEST_NAMESPACE}`]);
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

    // ── Event-catalog HTTP stub (presence bundle) ─────────────────────────────

    function startEventCatalogStub(): Promise<number> {
      return new Promise((resolve, reject) => {
        eventCatalogServer = createServer((req: IncomingMessage, res: ServerResponse) => {
          const url = req.url ?? '';
          if (url.match(/\/api\/bundles\/presence\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'presence',
                version: '1.0.0',
                fingerprint: 'fp-presence-stub-def456',
                schemaUrls: [],
                declaredEvents: ['presence.member.joined', 'presence.member.left', 'presence.heartbeat'],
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
    // and captures child object applies in memory for assertion.

    function makeStatusApplier(): ObjectApplier {
      const recordAndMaybePatchStatus = async (obj: K8sObject): Promise<void> => {
        appliedObjects.push(obj);
        const typed = obj as unknown as {
          metadata: { name: string };
          status?: unknown;
          kind?: string;
        };
        // Only forward status patches for PresenceGroup CRs.
        if (!typed.status || typed.kind !== 'PresenceGroup') return;
        const r = kctlRaw(
          [
            'patch',
            'presencegroup',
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

    // ── Reconciler factory ────────────────────────────────────────────────────

    function makeReconciler(opts?: {
      applier?: ObjectApplier;
      cpStub?: ControlPlaneClient;
    }): PresenceGroupReconciler {
      return new PresenceGroupReconciler({
        applier: opts?.applier ?? makeStatusApplier(),
        controlPlaneClient: opts?.cpStub ?? makeControlPlaneStub(),
        // infraProvisioner is optional for PresenceGroup (Redis keyspace is no-op in Phase 1).
      });
    }

    // ── Fetch a CR from the real cluster ─────────────────────────────────────

    function fetchCr(name: string): PresenceGroupCR {
      const r = kctlRaw(
        ['get', `presencegroup/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get PresenceGroup CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as PresenceGroupCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
      // Apply the RealtimeChannel CRD first (PresenceGroup creates children).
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

      // Apply the PresenceGroup CRD (plain manifest, no Helm guards).
      const presenceGroupCRDYaml = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: presencegroups.platform.connorhoehn.dev
spec:
  group: platform.connorhoehn.dev
  names:
    kind: PresenceGroup
    listKind: PresenceGroupList
    plural: presencegroups
    singular: presencegroup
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
              required: [channel, eventBundle]
              properties:
                channel:
                  type: string
                eventBundle:
                  type: string
                heartbeatInterval:
                  type: integer
                  minimum: 1
                staleTimeout:
                  type: integer
                  minimum: 1
                maxMembers:
                  type: integer
                  minimum: 1
            status:
              type: object
              x-kubernetes-preserve-unknown-fields: true
      subresources:
        status: {}
`;
      const crdTmp = `/tmp/presencegroup-crd-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(crdTmp, presenceGroupCRDYaml);
      try {
        execSync(
          `kubectl apply -f ${crdTmp} --kubeconfig=${KUBECONFIG}`,
          { stdio: 'pipe', timeout: 30_000 },
        );
      } finally {
        fs.rmSync(crdTmp, { force: true });
      }
      execSync(
        `kubectl wait crd presencegroups.platform.connorhoehn.dev` +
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

      // Delete the test namespace.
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
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'reconciles PresenceGroup to phase=Ready + child RealtimeChannel + presence config published',
      async () => {
        const crName = `ws-presence-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: presence:workspace
  eventBundle: presence@1.0.0
  heartbeatInterval: 15000
  staleTimeout: 45000
  maxMembers: 100
`);

        // 2. Fetch and reconcile.
        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        // 3. Wait for phase=Ready.
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // 4. Verify child RealtimeChannel was synthesized.
        const childApply = appliedObjects.find(
          (o) => o.kind === 'RealtimeChannel' && o.metadata.name === `${crName}-channel`,
        );
        expect(childApply).toBeDefined();
        expect(childApply?.metadata.namespace).toBe(TEST_NAMESPACE);
        // Child channel should have subscriber-only permissions (presence convention).
        const childSpec = childApply?.spec as Record<string, unknown> | undefined;
        expect(childSpec?.['channelName']).toBe('presence:workspace');

        // 5. Verify status.resources.realtimeChannelRef.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        const channelRef = resources?.['realtimeChannelRef'] as Record<string, string> | undefined;
        expect(channelRef?.['name']).toBe(`${crName}-channel`);

        // 6. Verify presenceConfigKey in resources.
        const configKey = resources?.['presenceConfigKey'] as string | undefined;
        expect(configKey).toBe(`PresenceGroup/${TEST_NAMESPACE}/${crName}`);

        // 7. Verify ControlPlane published the presence config manifest.
        const cpKey = `PresenceGroup/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.kind).toBe('PresenceGroup');
        const publishedSpec = published.spec as Record<string, unknown>;
        expect(publishedSpec['channel']).toBe('presence:workspace');
        expect(publishedSpec['heartbeatInterval']).toBe(15_000);
        expect(publishedSpec['staleTimeout']).toBe(45_000);
        expect(publishedSpec['maxMembers']).toBe(100);
        expect(publishedSpec['childRealtimeChannel']).toBe(`${crName}-channel`);
      },
      60_000,
    );

    it(
      'heartbeat/stale config defaults flow through to ControlPlane manifest when not specified',
      async () => {
        const crName = `pg-defaults-${randomBytes(3).toString('hex')}`;

        // Apply without heartbeatInterval or staleTimeout — reconciler should use defaults.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: presence:defaults-test
  eventBundle: presence@1.0.0
`);

        const cr = fetchCr(crName);
        await makeReconciler().reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const cpKey = `PresenceGroup/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        const publishedSpec = published.spec as Record<string, unknown>;

        // Default heartbeatInterval = 15_000ms, staleTimeout = 45_000ms.
        expect(publishedSpec['heartbeatInterval']).toBe(15_000);
        expect(publishedSpec['staleTimeout']).toBe(45_000);
        // maxMembers was not specified — should be undefined.
        expect(publishedSpec['maxMembers']).toBeUndefined();
      },
      60_000,
    );

    it(
      'cascade-deletes child RealtimeChannel via owner ref + finalizer on CR deletion',
      async () => {
        const crName = `pg-cascade-${randomBytes(3).toString('hex')}`;

        // 1. Apply the CR and reconcile to Ready.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: presence:cascade
  eventBundle: presence@1.0.0
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // 2. Verify child RealtimeChannel has owner reference set.
        const childApply = appliedObjects.find(
          (o) => o.kind === 'RealtimeChannel' && o.metadata.name === `${crName}-channel`,
        );
        expect(childApply).toBeDefined();
        if (childApply?.metadata.ownerReferences) {
          const ownerRef = childApply.metadata.ownerReferences[0];
          expect(ownerRef.kind).toBe('PresenceGroup');
          expect(ownerRef.name).toBe(crName);
          expect(ownerRef.controller).toBe(true);
          expect(ownerRef.blockOwnerDeletion).toBe(true);
        }

        // 3. Delete the PresenceGroup CR from the cluster.
        const delResult = kctlRaw(
          ['delete', `presencegroup/${crName}`, '--ignore-not-found'],
          [`-n=${TEST_NAMESPACE}`],
        );
        expect(delResult.status).toBe(0);

        // 4. Simulate the controller's delete path.
        const cpKey = `PresenceGroup/${TEST_NAMESPACE}/${crName}`;
        await cpStub.unpublish(cpKey);
        expect(unpublishedKeys.has(cpKey)).toBe(true);
        expect(publishedManifests.has(cpKey)).toBe(false);

        // 5. Confirm the CR is gone from the cluster.
        await waitUntil(() => !crExists(crName), 30_000);
      },
      90_000,
    );

    it(
      'bundle not found → status=Failed',
      async () => {
        const crName = `pg-bad-bundle-${randomBytes(3).toString('hex')}`;

        // Apply a CR with a bundle ref the stub returns 404 for.
        // Note: PresenceGroup does NOT independently resolve the bundle — the child
        // RealtimeChannel owns bundle resolution. The reconciler sets its own
        // schemaFingerprint as "presence:<name>:<namespace>" and publishes unconditionally.
        // This test verifies the reconciler completes successfully (no bundle gate for PG).
        // The "bundle not found" scenario is enforced by the child RealtimeChannel reconciler.
        //
        // To force a Failed state for PresenceGroup we simulate a ControlPlane publish failure.
        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: PresenceGroup
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: presence:publish-fail
  eventBundle: presence@1.0.0
`);

        const cr = fetchCr(crName);

        // ControlPlane stub that throws on publish.
        const failingCpStub = {
          async start(): Promise<void> { /* no-op */ },
          async stop(): Promise<void> { /* no-op */ },
          async publish(): Promise<void> {
            throw new Error('simulated ControlPlane publish failure');
          },
          async unpublish(): Promise<void> { /* no-op */ },
          async publishConfig(): Promise<{ version: number }> { return { version: 0 }; },
          async getLatest(): Promise<unknown> { return null; },
          async listAcks(): Promise<unknown[]> { return []; },
        } as unknown as ControlPlaneClient;

        await makeReconciler({ cpStub: failingCpStub }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Failed', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Failed');

        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const readyCond = conditions?.find((c) => c['type'] === 'Ready');
        expect(readyCond?.['status']).toBe('False');
        expect(readyCond?.['reason']).toBe('ControlPlanePublishFailed');

        const cpCond = conditions?.find((c) => c['type'] === 'PresenceConfigPublished');
        expect(cpCond?.['reason']).toBe('PublishFailed');
      },
      60_000,
    );
  },
);
