import { describe, test, expect, jest } from '@jest/globals';
import type { CoordinationV1Api, KubeConfig, V1Lease } from '@kubernetes/client-node';
import { LeaderElector } from '../leaderElection';

const err404 = { response: { statusCode: 404 } };

function makeLease(holder: string, ageSeconds = 0, durationSeconds = 15): V1Lease {
  const t = new Date(Date.now() - ageSeconds * 1_000);
  return {
    apiVersion: 'coordination.k8s.io/v1',
    kind: 'Lease',
    metadata: { name: 'test', namespace: 'default' },
    spec: {
      holderIdentity: holder,
      leaseDurationSeconds: durationSeconds,
      renewTime: t as never,
      acquireTime: t as never,
      leaseTransitions: 0,
    },
  };
}

function mockApi(
  read: V1Lease | null | 'error',
  opts: { createOk?: boolean; replaceOk?: boolean } = {},
): CoordinationV1Api {
  return {
    readNamespacedLease: jest.fn().mockImplementation(async () => {
      if (read === 'error') throw new Error('internal');
      if (read === null) throw err404;
      return { body: read, response: {} };
    }),
    createNamespacedLease: jest.fn().mockImplementation(async () => {
      if (opts.createOk === false) throw new Error('create failed');
    }),
    replaceNamespacedLease: jest.fn().mockImplementation(async () => {
      if (opts.replaceOk === false) throw new Error('replace failed');
    }),
  } as unknown as CoordinationV1Api;
}

function makeElector(
  api: CoordinationV1Api,
  cbs: { onStartedLeading?: () => Promise<void>; onStoppedLeading?: () => void } = {},
): LeaderElector {
  return new LeaderElector(
    null as unknown as KubeConfig,
    {
      leaseName: 'test-lock',
      namespace: 'default',
      holderIdentity: 'me',
      retryPeriodMs: 1,
      leaseDurationSeconds: 15,
      onStartedLeading: cbs.onStartedLeading ?? jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      onStoppedLeading: cbs.onStoppedLeading ?? jest.fn(),
    },
    api,
  );
}

async function runUntilLeader(elector: LeaderElector): Promise<void> {
  let resolve!: () => void;
  const signal = new Promise<void>(r => { resolve = r; });
  const origStart = elector['opts'].onStartedLeading;
  elector['opts'].onStartedLeading = async () => {
    // Stop the loop before it iterates again so stop() doesn't race with a
    // second tryAcquireOrRenew() that would re-trigger onStartedLeading.
    (elector as unknown as { running: boolean }).running = false;
    resolve();
    return origStart();
  };
  const runP = elector.run();
  await signal;
  elector.stop();
  await runP;
}

describe('LeaderElector', () => {
  test('acquires lease when none exists — calls onStartedLeading', async () => {
    const onStarted = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const elector = makeElector(mockApi(null, { createOk: true }), { onStartedLeading: onStarted });
    await runUntilLeader(elector);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  test('renews own lease — calls onStartedLeading exactly once', async () => {
    const onStarted = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const elector = makeElector(
      mockApi(makeLease('me', 1), { replaceOk: true }),
      { onStartedLeading: onStarted },
    );
    await runUntilLeader(elector);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  test('steals expired lease from another holder', async () => {
    const onStarted = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const elector = makeElector(
      mockApi(makeLease('other', 20), { replaceOk: true }), // 20s old > 15s duration
      { onStartedLeading: onStarted },
    );
    await runUntilLeader(elector);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  test('does not steal non-expired lease from another holder', async () => {
    const onStarted = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const elector = makeElector(
      mockApi(makeLease('other', 1)), // 1s old, 15s duration — not expired
      { onStartedLeading: onStarted },
    );
    const runP = elector.run();
    await new Promise(r => setTimeout(r, 20));
    expect(onStarted).not.toHaveBeenCalled();
    elector.stop();
    await runP;
  });

  test('read server error — never becomes leader', async () => {
    const onStarted = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const elector = makeElector(mockApi('error'), { onStartedLeading: onStarted });
    const runP = elector.run();
    await new Promise(r => setTimeout(r, 20));
    expect(onStarted).not.toHaveBeenCalled();
    elector.stop();
    await runP;
  });

  test('stop() calls onStoppedLeading when currently leader', async () => {
    const onStopped = jest.fn();
    const elector = makeElector(mockApi(null, { createOk: true }), { onStoppedLeading: onStopped });
    await runUntilLeader(elector);
    expect(onStopped).toHaveBeenCalledTimes(1);
  });

  test('stop() is safe when never became leader', async () => {
    const onStopped = jest.fn();
    const elector = makeElector(mockApi(null, { createOk: false }), { onStoppedLeading: onStopped });
    const runP = elector.run();
    await new Promise(r => setTimeout(r, 10));
    elector.stop();
    await runP;
    expect(onStopped).not.toHaveBeenCalled();
  });

  test('tryAcquireOrRenew returns false when replaceNamespacedLease throws', async () => {
    // Lease exists and belongs to 'me' (not expired) but replace fails.
    // Exercises the catch { return false } branch in tryAcquireOrRenew().
    const elector = makeElector(mockApi(makeLease('me', 1), { replaceOk: false }));
    const ok = await (elector as unknown as { tryAcquireOrRenew(): Promise<boolean> }).tryAcquireOrRenew();
    expect(ok).toBe(false);
  });

  test('release() stops the elector and calls onStoppedLeading', () => {
    // release() is the private method called via onStartedLeading().catch(release).
    // Test it directly to verify: isLeader=false, running=false, onStoppedLeading called.
    const onStopped = jest.fn();
    const elector = makeElector(mockApi(null, { createOk: true }), { onStoppedLeading: onStopped });

    // Simulate being in leader state before release() fires.
    const e = elector as unknown as { isLeader: boolean; running: boolean; release(): void };
    e.isLeader = true;
    e.running = true;

    e.release();

    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(e.isLeader).toBe(false);
    expect(e.running).toBe(false);
  });
});
