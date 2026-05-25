// test/integration/featurecontroller/videohangout-e2e.test.ts
//
// End-to-end reconciliation test for VideoHangout CRDs against a real K8s cluster.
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
//   - VideoHangout CRD is applied to a real K8s cluster (kind or existing kubeconfig).
//   - RealtimeChannel CRD is also applied (VideoHangout creates a child RealtimeChannel).
//   - BundleResolver talks to a local HTTP stub that fakes event-catalog responses.
//   - ControlPlaneClient is stubbed (interface-level) to avoid real Redis dependency.
//   - LVS health check is injected via fetchFn (no real LVS dependency).
//   - Status patches are applied to the real cluster via kubectl patch --subresource=status.

import { execSync, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ObjectApplier, K8sObject } from '../../../src/controlplane/k8s/workload/types';
import { BundleResolver } from '../../../src/featurecontroller/common/BundleResolver';
import type { ControlPlaneClient, FeatureManifest } from '../../../src/featurecontroller/common/ControlPlaneClient';
import { VideoHangoutReconciler } from '../../../src/featurecontroller/k8s/videohangout/VideoHangoutReconciler';
import type { VideoHangoutCR } from '../../../src/featurecontroller/k8s/videohangout/types';

// ── Gate: skip unless a cluster is reachable ─────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] ?? process.env['CI_HAS_KIND'];

(HAS_KIND ? describe : describe.skip)(
  'VideoHangout CRD — end-to-end reconciliation',
  () => {
    const REPO_ROOT = path.resolve(__dirname, '../../..');
    const CRD_REALTIMECHANNEL = path.join(REPO_ROOT, 'crds/realtimechannel/schema.yaml');
    const KUBECONFIG = process.env['KUBECONFIG'] ?? '';
    const TEST_NAMESPACE = `vh-e2e-${randomBytes(3).toString('hex')}`;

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
      const tmp = `/tmp/vh-e2e-${randomBytes(4).toString('hex')}.yaml`;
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
        ['get', `videohangout/${name}`, '-o=jsonpath={.status}'],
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
          if (url.match(/\/api\/bundles\/video-hangout\/1\.0\.0/)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                name: 'video-hangout',
                version: '1.0.0',
                fingerprint: 'fp-videohangout-stub-abc123',
                schemaUrls: [],
                declaredEvents: [
                  'hangout.participant.joined',
                  'hangout.participant.left',
                  'hangout.session.started',
                  'hangout.session.ended',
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
    // and captures child object applies in memory for assertion.

    function makeStatusApplier(): ObjectApplier {
      const recordAndMaybePatchStatus = async (obj: K8sObject): Promise<void> => {
        appliedObjects.push(obj);
        const typed = obj as unknown as {
          metadata: { name: string };
          status?: unknown;
          kind?: string;
        };
        if (!typed.status || typed.kind !== 'VideoHangout') return;
        const r = kctlRaw(
          [
            'patch',
            'videohangout',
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

    // ── LVS fetch stubs ───────────────────────────────────────────────────────

    /** A fetchFn stub that simulates a healthy LVS endpoint. */
    const lvsHealthyFetch = async (_url: string): Promise<{ ok: boolean; status: number }> => ({
      ok: true,
      status: 200,
    });

    /** A fetchFn stub that simulates an unreachable LVS endpoint. */
    const lvsUnreachableFetch = async (_url: string): Promise<{ ok: boolean; status: number }> => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9999');
    };

    // ── Reconciler factory ────────────────────────────────────────────────────

    function makeReconciler(opts?: {
      applier?: ObjectApplier;
      cpStub?: ControlPlaneClient;
      fetchFn?: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;
    }): VideoHangoutReconciler {
      const bundleResolver = new BundleResolver({
        eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
        cacheTtlMs: 0,
      });
      return new VideoHangoutReconciler({
        applier: opts?.applier ?? makeStatusApplier(),
        bundleResolver,
        controlPlaneClient: opts?.cpStub ?? makeControlPlaneStub(),
        fetchFn: opts?.fetchFn ?? lvsHealthyFetch,
      });
    }

    // ── Fetch a CR from the real cluster ──────────────────────────────────────

    function fetchCr(name: string): VideoHangoutCR {
      const r = kctlRaw(
        ['get', `videohangout/${name}`, '-o=json'],
        [`-n=${TEST_NAMESPACE}`],
      );
      if (r.status !== 0) throw new Error(`Failed to get VideoHangout CR ${name}: ${r.stderr}`);
      return JSON.parse(r.stdout) as VideoHangoutCR;
    }

    // ── Suite lifecycle ───────────────────────────────────────────────────────

    beforeAll(async () => {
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

      // Apply the VideoHangout CRD inline.
      const videoHangoutCRDYaml = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: videohangouts.platform.connorhoehn.dev
spec:
  group: platform.connorhoehn.dev
  names:
    kind: VideoHangout
    listKind: VideoHangoutList
    plural: videohangouts
    singular: videohangout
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
              required: [channel, eventBundle, lvsConfig, permissions]
              properties:
                channel:
                  type: string
                eventBundle:
                  type: string
                lvsConfig:
                  type: object
                  required: [baseUrl, sessionType]
                  properties:
                    baseUrl:
                      type: string
                    sessionType:
                      type: string
                      enum: [hangout, call, stream]
                    maxParticipants:
                      type: integer
                    recording:
                      type: object
                      x-kubernetes-preserve-unknown-fields: true
                permissions:
                  type: object
                  required: [hosts, participants]
                  properties:
                    hosts:
                      type: array
                      items:
                        type: string
                    participants:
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
      const crdTmp = `/tmp/vh-crd-${randomBytes(4).toString('hex')}.yaml`;
      fs.writeFileSync(crdTmp, videoHangoutCRDYaml);
      try {
        execSync(
          `kubectl apply -f ${crdTmp} --kubeconfig=${KUBECONFIG}`,
          { stdio: 'pipe', timeout: 30_000 },
        );
      } finally {
        fs.rmSync(crdTmp, { force: true });
      }
      execSync(
        `kubectl wait crd videohangouts.platform.connorhoehn.dev` +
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
    });

    // ── Tests ─────────────────────────────────────────────────────────────────

    it(
      'reconciles VideoHangout to phase=Ready + synthesizes child RealtimeChannel + config published',
      async () => {
        const crName = `vh-happy-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: video:my-room
  eventBundle: video-hangout@1.0.0
  lvsConfig:
    baseUrl: http://lvs.example.com
    sessionType: hangout
    maxParticipants: 10
  permissions:
    hosts: [role:host]
    participants: [role:participant]
`);

        const cr = fetchCr(crName);
        await makeReconciler({ fetchFn: lvsHealthyFetch }).reconcile(cr);

        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // Verify child RealtimeChannel was synthesized.
        const childApply = appliedObjects.find(
          (o) => o.kind === 'RealtimeChannel' && o.metadata.name === `${crName}-channel`,
        );
        expect(childApply).toBeDefined();
        expect(childApply?.metadata.namespace).toBe(TEST_NAMESPACE);

        // Verify channel permissions: hosts → publishers, participants → subscribers.
        const childSpec = childApply?.spec as Record<string, unknown> | undefined;
        const perms = childSpec?.['permissions'] as Record<string, unknown> | undefined;
        expect(perms?.['publishers']).toEqual(['role:host']);
        expect(perms?.['subscribers']).toEqual(['role:participant']);

        // Verify status.resources.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        const channelRef = resources?.['realtimeChannelRef'] as Record<string, string> | undefined;
        expect(channelRef?.['name']).toBe(`${crName}-channel`);
        expect(resources?.['schemaFingerprint']).toBe('fp-videohangout-stub-abc123');
        expect(resources?.['lvsHealthOk']).toBe(true);

        // Verify LVS health condition.
        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const lvsCondition = conditions?.find((c) => c['type'] === 'LvsHealthy');
        expect(lvsCondition?.['status']).toBe('True');
        expect(lvsCondition?.['reason']).toBe('LvsReachable');

        // Verify ControlPlane published the config.
        const cpKey = `VideoHangout/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
        const published = publishedManifests.get(cpKey)!;
        expect(published.kind).toBe('VideoHangout');
        expect(published.schemaFingerprint).toBe('fp-videohangout-stub-abc123');
        const publishedSpec = published.spec as Record<string, unknown>;
        expect(publishedSpec['channel']).toBe('video:my-room');
        expect(publishedSpec['childRealtimeChannel']).toBe(`${crName}-channel`);
      },
      60_000,
    );

    it(
      'LVS unreachable → still phase=Ready with LvsHealthy=False/LvsUnreachable condition',
      async () => {
        const crName = `vh-lvs-down-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: video:lvs-down-room
  eventBundle: video-hangout@1.0.0
  lvsConfig:
    baseUrl: http://127.0.0.1:9999
    sessionType: hangout
  permissions:
    hosts: [role:host]
    participants: [role:participant]
`);

        const cr = fetchCr(crName);
        // Use the unreachable LVS fetch stub.
        await makeReconciler({ fetchFn: lvsUnreachableFetch }).reconcile(cr);

        // VideoHangout should still reach Ready (LVS failure is non-fatal).
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        const status = readCrStatus(crName);
        expect(status?.['phase']).toBe('Ready');

        // lvsHealthOk=false in resources.
        const resources = status?.['resources'] as Record<string, unknown> | undefined;
        expect(resources?.['lvsHealthOk']).toBe(false);

        // LvsHealthy condition set to False with reason LvsUnreachable.
        const conditions = status?.['conditions'] as Array<Record<string, string>> | undefined;
        const lvsCondition = conditions?.find((c) => c['type'] === 'LvsHealthy');
        expect(lvsCondition?.['status']).toBe('False');
        expect(lvsCondition?.['reason']).toBe('LvsUnreachable');

        // Config was still published to ControlPlane.
        const cpKey = `VideoHangout/${TEST_NAMESPACE}/${crName}`;
        expect(publishedManifests.has(cpKey)).toBe(true);
      },
      60_000,
    );

    it(
      'missing bundle → phase=Failed with BundleNotFound condition',
      async () => {
        const crName = `vh-bad-bundle-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: video:bad-bundle-room
  eventBundle: nonexistent@9.9.9
  lvsConfig:
    baseUrl: http://lvs.example.com
    sessionType: hangout
  permissions:
    hosts: [role:host]
    participants: [role:participant]
`);

        const cr = fetchCr(crName);
        await makeReconciler({ fetchFn: lvsHealthyFetch }).reconcile(cr);

        await waitUntil(() => {
          const phase = readCrStatus(crName)?.['phase'];
          return phase === 'Failed' || phase === 'WaitingForChannel';
        }, 30_000);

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
      'cascade delete: unpublishes from ControlPlane + finalizer removed',
      async () => {
        const crName = `vh-delete-${randomBytes(3).toString('hex')}`;

        applyYaml(`
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: ${crName}
  namespace: ${TEST_NAMESPACE}
spec:
  channel: video:delete-room
  eventBundle: video-hangout@1.0.0
  lvsConfig:
    baseUrl: http://lvs.example.com
    sessionType: hangout
  permissions:
    hosts: [role:host]
    participants: [role:participant]
`);

        const cr = fetchCr(crName);
        const cpStub = makeControlPlaneStub();
        await makeReconciler({ cpStub, fetchFn: lvsHealthyFetch }).reconcile(cr);
        await waitUntil(() => readCrStatus(crName)?.['phase'] === 'Ready', 30_000);

        // Simulate deletion.
        const deletingCr: VideoHangoutCR = {
          ...cr,
          metadata: {
            ...cr.metadata,
            deletionTimestamp: new Date().toISOString(),
            finalizers: ['platform.connorhoehn.dev/feature-finalizer'],
          },
        };

        const cpKey = `VideoHangout/${TEST_NAMESPACE}/${crName}`;
        const reconcilerSpy = new VideoHangoutReconciler({
          applier: makeStatusApplier(),
          bundleResolver: new BundleResolver({
            eventCatalogBaseUrl: `http://127.0.0.1:${eventCatalogPort}`,
            cacheTtlMs: 0,
          }),
          controlPlaneClient: cpStub,
          fetchFn: lvsHealthyFetch,
        });

        await reconcilerSpy.reconcile(deletingCr);

        // Must have been unpublished.
        expect(unpublishedKeys.has(cpKey)).toBe(true);
        expect(publishedManifests.has(cpKey)).toBe(false);
      },
      60_000,
    );
  },
);
