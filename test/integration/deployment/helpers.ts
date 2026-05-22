// test/integration/deployment/helpers.ts
//
// Shared kubectl / helm utilities for the deployment smoke test suite.
// All helpers wrap child_process exec with promise wrappers so the test
// suite stays async/await-friendly.

import { exec } from 'node:child_process';
import * as util from 'node:util';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const execAsync = util.promisify(exec);

// ── Internal helpers ─────────────────────────────────────────────────────────

/** Run a command, forwarding KUBECONFIG from the environment. */
async function run(cmd: string, timeoutMs = 30_000): Promise<string> {
  const { stdout, stderr } = await execAsync(cmd, {
    timeout: timeoutMs,
    env: { ...process.env },
  });
  if (stderr.trim()) {
    // Surface warnings without throwing — most kubectl warnings go to stderr.
    process.stderr.write(`[deploy-smoke] ${stderr.trim()}\n`);
  }
  return stdout.trim();
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * listCrds — returns an array of CRD names currently registered on the cluster.
 *
 * Wraps: kubectl get crd -o json
 */
export async function listCrds(): Promise<string[]> {
  const out = await run('kubectl get crd -o json', 60_000);
  const parsed = JSON.parse(out) as {
    items: Array<{ metadata: { name: string } }>;
  };
  return parsed.items.map((item) => item.metadata.name);
}

/**
 * applyCrd — applies a raw YAML string to the cluster via stdin.
 *
 * Wraps: kubectl apply -f -
 */
export async function applyCrd(yaml: string): Promise<void> {
  // Write to a temp file; piping via stdin to execAsync is fiddly with timeouts.
  const tmp = path.join(
    os.tmpdir(),
    `deploy-smoke-${crypto.randomBytes(4).toString('hex')}.yaml`,
  );
  fs.writeFileSync(tmp, yaml, 'utf8');
  try {
    await run(`kubectl apply -f ${tmp}`, 30_000);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * getCrStatus — fetches the .status sub-object of a CR.
 *
 * @param kind   Kubernetes resource kind (lowercase, e.g. "realtimechannel")
 * @param name   CR name
 * @param ns     Namespace (default: "default")
 */
export async function getCrStatus(
  kind: string,
  name: string,
  ns = 'default',
): Promise<Record<string, unknown> | null> {
  try {
    const out = await run(
      `kubectl get ${kind}/${name} -n ${ns} -o jsonpath={.status}`,
      15_000,
    );
    if (!out.trim()) return null;
    return JSON.parse(out) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * waitForPhase — polls getCrStatus until status.phase matches the expected
 * value, or throws after timeoutMs.
 *
 * @param kind      Kubernetes resource kind (lowercase)
 * @param name      CR name
 * @param phase     Expected phase string (e.g. "Ready")
 * @param ns        Namespace (default: "default")
 * @param timeoutMs Poll timeout in milliseconds (default: 30 000)
 */
export async function waitForPhase(
  kind: string,
  name: string,
  phase: string,
  ns = 'default',
  timeoutMs = 30_000,
): Promise<void> {
  const intervalMs = 500;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const status = await getCrStatus(kind, name, ns);
    if (status?.['phase'] === phase) return;
    await new Promise<void>((r) => setTimeout(r, intervalMs));
  }

  // Collect final status for a useful assertion message.
  const status = await getCrStatus(kind, name, ns);
  throw new Error(
    `waitForPhase: ${kind}/${name} did not reach phase=${phase} within ${timeoutMs}ms. ` +
      `Current status: ${JSON.stringify(status)}`,
  );
}
