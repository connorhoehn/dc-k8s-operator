// test/integration/deployment/full-stack-deploy.test.ts
//
// Deployment smoke test — M4 sign-off gate.
//
// Validates the full helm install path:
//   1. helm install platform-feature-crds
//   2. helm install distributed-core-operator (or skip if SKIP_OPERATOR_INSTALL=1)
//   3. All 7 feature CRDs registered on the cluster
//   4. Each Phase 3 CRD type applies + reaches phase=Ready within 30 s
//   5. kubectl get returns all applied CRs
//
// Opt-in gate: only runs when KUBECONFIG *and* CI_HAS_KIND are both set.
// Without those vars, the entire describe block is skipped so `npm test` is
// unaffected. Run via:
//   ./scripts/test-deployment-smoke.sh
// or manually:
//   KUBECONFIG=/tmp/kc.yaml CI_HAS_KIND=true npx jest test/integration/deployment --maxWorkers=1

import { execSync, exec } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

import {
  listCrds,
  applyCrd,
  waitForPhase,
  getCrStatus,
} from './helpers';

const execAsync = promisify(exec);

// ── Gate ─────────────────────────────────────────────────────────────────────

const HAS_KIND = process.env['KUBECONFIG'] && process.env['CI_HAS_KIND'];

// ── Constants ────────────────────────────────────────────────────────────────

const REPO_ROOT = path.resolve(__dirname, '../../..');

/** All 7 feature CRD names expected on the cluster after helm install. */
const EXPECTED_CRDS = [
  'realtimechannels.platform.connorhoehn.dev',
  'chatrooms.platform.connorhoehn.dev',
  'presencegroups.platform.connorhoehn.dev',
  'collaborativedocuments.platform.connorhoehn.dev',
  'agenticpipelines.platform.connorhoehn.dev',
  'videohangouts.platform.connorhoehn.dev',
  'fileuploadendpoints.platform.connorhoehn.dev',
] as const;

/** Namespace used for all CR smoke instances; cleaned up in afterAll. */
const TEST_NS = `deploy-smoke-${randomBytes(3).toString('hex')}`;

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Kubectl wrapper that inherits KUBECONFIG from the environment. */
function kctl(args: string, timeoutMs = 30_000): string {
  return execSync(`kubectl ${args}`, {
    stdio: 'pipe',
    timeout: timeoutMs,
    env: { ...process.env },
  }).toString().trim();
}

/** Helm wrapper that inherits KUBECONFIG from the environment. */
function helm(args: string, timeoutMs = 120_000): string {
  return execSync(`helm ${args}`, {
    stdio: 'pipe',
    timeout: timeoutMs,
    env: { ...process.env },
  }).toString().trim();
}

// ── Suite ─────────────────────────────────────────────────────────────────────

(HAS_KIND ? describe : describe.skip)(
  'Full-stack deployment smoke (helm install + Phase 3 CRD reconcile)',
  () => {
    // ── beforeAll: install charts + wait for operator pods ──────────────────

    beforeAll(async () => {
      // 1. Verify kind cluster is reachable.
      kctl('cluster-info --request-timeout=10s', 15_000);

      // 2. helm install platform-feature-crds (idempotent — upgrade if already installed).
      const featureCrdsChart = path.join(REPO_ROOT, 'helm/platform-feature-crds');
      try {
        helm(
          `upgrade --install platform-feature-crds ${featureCrdsChart} --wait --timeout=60s`,
          90_000,
        );
      } catch (err) {
        // Surface the full stderr for easier debugging.
        throw new Error(`helm install platform-feature-crds failed: ${String(err)}`);
      }

      // 3. helm install distributed-core-operator (skip if SKIP_OPERATOR_INSTALL=1,
      //    e.g. when running operator locally via `npm run dev`).
      if (process.env['SKIP_OPERATOR_INSTALL'] !== '1') {
        const operatorChart = path.join(REPO_ROOT, 'helm/distributed-core-operator');
        const imageRepo = process.env['OPERATOR_IMAGE_REPO'] ?? 'connorhoehn/dc-k8s-operator';
        const imageTag = process.env['OPERATOR_IMAGE_TAG'] ?? 'dev';
        try {
          helm(
            `upgrade --install dcore-operator ${operatorChart}` +
              ` --set image.repository=${imageRepo}` +
              ` --set image.tag=${imageTag}` +
              ` --set fullnameOverride=dcore-operator` +
              ` --set leaderElection.namespace=default` +
              ` --set networkPolicy.enabled=false` +
              ` --set monitoring.serviceMonitor.enabled=false` +
              ` --wait --timeout=120s`,
            150_000,
          );
        } catch (err) {
          // Non-fatal for CRD presence checks — the operator pod may not start
          // in a dev kind cluster without a real image. We still validate CRD
          // registration (the helm CRD templates install independently).
          process.stderr.write(
            `[deploy-smoke] WARNING: operator helm install failed (non-fatal for CRD tests): ${String(err)}\n`,
          );
        }
      }

      // 4. Wait for operator pods Ready (best-effort; skip if operator not installed).
      try {
        kctl(
          'wait --for=condition=available --timeout=120s deployment/dcore-operator',
          130_000,
        );
      } catch {
        process.stderr.write(
          '[deploy-smoke] WARNING: operator Deployment not available — CR reconciliation tests will skip.\n',
        );
      }

      // 5. Create isolated test namespace.
      kctl(`create namespace ${TEST_NS} 2>/dev/null || true`, 10_000);
    }, 180_000);

    // ── afterAll: namespace cleanup ──────────────────────────────────────────

    afterAll(() => {
      try {
        kctl(
          `delete namespace ${TEST_NS} --ignore-not-found --timeout=60s`,
          70_000,
        );
      } catch {
        // Best-effort cleanup.
      }
    }, 90_000);

    // ── Test 1: All 7 CRDs registered ────────────────────────────────────────

    it('All 7 CRDs are registered on the cluster', async () => {
      const crds = await listCrds();
      for (const expected of EXPECTED_CRDS) {
        expect(crds).toContain(expected);
      }
    }, 30_000);

    // ── Test 2: Phase 3 CRDs apply + reach phase=Ready within 30 s ──────────
    //
    // The operator reconciles each CR to phase=Ready. If the operator pod is
    // not available (dev cluster without real image), the status patch will not
    // happen and the test will time-out — that is intentional: this test is the
    // M4 sign-off gate and requires a running operator.

    it('Apply each Phase 3 CRD type → all reach phase=Ready within 30s', async () => {
      type CrFixture = {
        kind: string;
        pluralKind: string;
        name: string;
        yaml: string;
      };

      const suffix = randomBytes(2).toString('hex');

      const fixtures: CrFixture[] = [
        // ── CollaborativeDocument ────────────────────────────────────────────
        {
          kind: 'CollaborativeDocument',
          pluralKind: 'collaborativedocument',
          name: `smoke-collab-${suffix}`,
          yaml: `
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: CollaborativeDocument
metadata:
  name: smoke-collab-${suffix}
  namespace: ${TEST_NS}
spec:
  channel: docs:smoke-${suffix}
  eventBundle: crdt-document@1.0.0
  snapshotStore:
    backend: ddb
    retainOnDelete: false
  awareness:
    debounceMs: 50
    heartbeatMs: 5000
  permissions:
    editors: [role:editor]
    viewers: [role:viewer]
`,
        },

        // ── AgenticPipeline ──────────────────────────────────────────────────
        {
          kind: 'AgenticPipeline',
          pluralKind: 'agenticpipeline',
          name: `smoke-pipeline-${suffix}`,
          yaml: `
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: smoke-pipeline-${suffix}
  namespace: ${TEST_NS}
spec:
  name: Smoke Pipeline ${suffix}
  eventBundle: agentic-pipeline@1.0.0
  definition:
    steps:
      - id: step-1
        type: llm
        config:
          model: gpt-4
    edges: []
  triggers:
    - type: manual
      config: {}
`,
        },

        // ── VideoHangout ─────────────────────────────────────────────────────
        {
          kind: 'VideoHangout',
          pluralKind: 'videohangout',
          name: `smoke-video-${suffix}`,
          yaml: `
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: VideoHangout
metadata:
  name: smoke-video-${suffix}
  namespace: ${TEST_NS}
spec:
  channel: video:smoke-${suffix}
  eventBundle: video-hangout@1.0.0
  lvsConfig:
    baseUrl: http://lvs.example.com
    sessionType: hangout
    maxParticipants: 4
  permissions:
    hosts: [role:host]
    participants: [role:participant]
`,
        },

        // ── FileUploadEndpoint ───────────────────────────────────────────────
        {
          kind: 'FileUploadEndpoint',
          pluralKind: 'fileuploadendpoint',
          name: `smoke-upload-${suffix}`,
          yaml: `
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: FileUploadEndpoint
metadata:
  name: smoke-upload-${suffix}
  namespace: ${TEST_NS}
spec:
  name: Smoke Upload ${suffix}
  eventBundle: file-upload@1.0.0
  storage:
    backend: s3
  presignedUrl:
    expiresSec: 300
    maxSizeBytes: 10485760
    allowedContentTypes:
      - image/jpeg
      - image/png
  permissions:
    uploaders: [role:member]
`,
        },
      ];

      // Apply all four Phase 3 CRs.
      for (const f of fixtures) {
        await applyCrd(f.yaml);
      }

      // Wait for each to reach phase=Ready concurrently (30 s per CR).
      await Promise.all(
        fixtures.map((f) =>
          waitForPhase(f.pluralKind, f.name, 'Ready', TEST_NS, 30_000),
        ),
      );

      // Assert final phase for each.
      for (const f of fixtures) {
        const status = await getCrStatus(f.pluralKind, f.name, TEST_NS);
        expect(status?.['phase']).toBe('Ready');
      }
    }, 180_000);

    // ── Test 3: kubectl get returns all applied CRs ──────────────────────────

    it('kubectl get returns all applied CRs', async () => {
      // For each Phase 3 kind, verify at least one CR is visible in the namespace.
      const kindsToVerify = [
        'collaborativedocuments',
        'agenticpipelines',
        'videohangouts',
        'fileuploadendpoints',
      ];

      for (const kind of kindsToVerify) {
        const { stdout } = await execAsync(
          `kubectl get ${kind} -n ${TEST_NS} -o json`,
          { env: { ...process.env }, timeout: 15_000 },
        );
        const parsed = JSON.parse(stdout) as {
          items: Array<{ metadata: { name: string } }>;
        };
        expect(parsed.items.length).toBeGreaterThanOrEqual(1);
      }
    }, 60_000);
  },
);
