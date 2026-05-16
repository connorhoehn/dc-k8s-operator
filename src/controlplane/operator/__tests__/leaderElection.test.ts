import { describe, test, expect, jest } from '@jest/globals';
import { LeaderElector } from '../leaderElection';
import type { KubeConfig } from '@kubernetes/client-node';

const DURATION = 15;

type LeaseBody = { body: { spec: { holderIdentity: string; leaseDurationSeconds: number; renewTime: Date; leaseTransitions: number } } };
type EmptyBody = { body: object };

function make404() {
  return Object.assign(new Error('not found'), { response: { statusCode: 404 } });
}

function makeLease(holderIdentity: string, ageSeconds: number): LeaseBody {
  return {
    body: {
      spec: {
        holderIdentity,
        leaseDurationSeconds: DURATION,
        renewTime: new Date(Date.now() - ageSeconds * 1_000),
        leaseTransitions: 0,
      },
    },
  };
}

function makeElector(readLeaseFn: jest.MockedFunction<() => Promise<LeaseBody | EmptyBody>>) {
  const createFn = jest.fn<() => Promise<EmptyBody>>().mockResolvedValue({ body: {} });
  const replaceFn = jest.fn<() => Promise<EmptyBody>>().mockResolvedValue({ body: {} });
  const api = { readNamespacedLease: readLeaseFn, createNamespacedLease: createFn, replaceNamespacedLease: replaceFn };
  const kc = { makeApiClient: () => api } as unknown as KubeConfig;
  const onStartedLeading = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const onStoppedLeading = jest.fn<() => void>();
  const elector = new LeaderElector(kc, {
    leaseName: 'dc-operator', namespace: 'default', holderIdentity: 'pod-1',
    leaseDurationSeconds: DURATION, retryPeriodMs: 2_000,
    onStartedLeading, onStoppedLeading,
  });
  return { elector, createFn, replaceFn, onStoppedLeading };
}

type Priv = { tryAcquireOrRenew(): Promise<boolean>; isLeader: boolean };

describe('LeaderElector', () => {
  test('acquires lease when GET returns 404', async () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockRejectedValue(make404());
    const { elector, createFn } = makeElector(readFn);

    const ok = await (elector as unknown as Priv).tryAcquireOrRenew();

    expect(ok).toBe(true);
    expect(createFn).toHaveBeenCalledTimes(1);
  });

  test('renews lease when holder matches and lease is not expired', async () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockResolvedValue(makeLease('pod-1', 1)); // 1s old
    const { elector, replaceFn, createFn } = makeElector(readFn);

    const ok = await (elector as unknown as Priv).tryAcquireOrRenew();

    expect(ok).toBe(true);
    expect(replaceFn).toHaveBeenCalledTimes(1);
    expect(createFn).not.toHaveBeenCalled();
  });

  test('steals expired lease from another holder', async () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockResolvedValue(makeLease('pod-other', 60)); // 60s > DURATION
    const { elector, replaceFn } = makeElector(readFn);

    const ok = await (elector as unknown as Priv).tryAcquireOrRenew();

    expect(ok).toBe(true);
    expect(replaceFn).toHaveBeenCalledTimes(1);
  });

  test('does not steal unexpired lease held by another identity', async () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockResolvedValue(makeLease('pod-other', 5)); // 5s < DURATION
    const { elector, replaceFn } = makeElector(readFn);

    const ok = await (elector as unknown as Priv).tryAcquireOrRenew();

    expect(ok).toBe(false);
    expect(replaceFn).not.toHaveBeenCalled();
  });

  test('stop() calls onStoppedLeading and clears isLeader when leading', () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>();
    const { elector, onStoppedLeading } = makeElector(readFn);
    (elector as unknown as Priv).isLeader = true;

    elector.stop();

    expect(onStoppedLeading).toHaveBeenCalledTimes(1);
    expect((elector as unknown as Priv).isLeader).toBe(false);
  });

  test('run() calls onStoppedLeading when leader loses lease on re-check', async () => {
    const createFn = jest.fn<() => Promise<EmptyBody>>().mockResolvedValue({ body: {} });
    const replaceFn = jest.fn<() => Promise<EmptyBody>>().mockResolvedValue({ body: {} });
    // non-404 error → tryAcquireOrRenew returns false
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockRejectedValue(new Error('network error'));
    const api = { readNamespacedLease: readFn, createNamespacedLease: createFn, replaceNamespacedLease: replaceFn };
    const kc = { makeApiClient: () => api } as unknown as KubeConfig;
    const onStartedLeading = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onStoppedLeading = jest.fn<() => void>();
    const elector = new LeaderElector(kc, {
      leaseName: 'dc-operator', namespace: 'default', holderIdentity: 'pod-1',
      leaseDurationSeconds: DURATION, retryPeriodMs: 5,
      onStartedLeading, onStoppedLeading,
    });
    (elector as unknown as Priv).isLeader = true;  // simulate already-leader state

    const runPromise = elector.run();
    await new Promise<void>((r) => setTimeout(r, 20));  // let one iteration complete
    elector.stop();  // isLeader already false, so stop() won't double-call onStoppedLeading
    await runPromise;

    expect(onStoppedLeading).toHaveBeenCalledTimes(1);
    expect((elector as unknown as Priv).isLeader).toBe(false);
  }, 2_000);

  test('scheduleRenew callback calls onStoppedLeading when renewal fails', async () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>();
    const { elector, onStoppedLeading } = makeElector(readFn);
    (elector as unknown as Priv).isLeader = true;

    jest.spyOn(elector as unknown as Priv, 'tryAcquireOrRenew').mockResolvedValue(false);

    jest.useFakeTimers();
    (elector as unknown as { scheduleRenew(): void }).scheduleRenew();
    await jest.advanceTimersByTimeAsync(11_000);  // fire the 10s renewal interval
    jest.useRealTimers();

    expect(onStoppedLeading).toHaveBeenCalledTimes(1);
    expect((elector as unknown as Priv).isLeader).toBe(false);
  });

  test('scheduleRenew callback does nothing when renewal succeeds (line 70 false branch)', async () => {
    const readFn = jest.fn<() => Promise<LeaseBody>>();
    const { elector, onStoppedLeading } = makeElector(readFn);
    (elector as unknown as Priv).isLeader = true;

    jest.spyOn(elector as unknown as Priv, 'tryAcquireOrRenew').mockResolvedValue(true);

    jest.useFakeTimers();
    (elector as unknown as { scheduleRenew(): void }).scheduleRenew();
    await jest.advanceTimersByTimeAsync(11_000);
    jest.useRealTimers();

    expect(onStoppedLeading).not.toHaveBeenCalled();
    expect((elector as unknown as Priv).isLeader).toBe(true);
  });

  test('tryAcquireOrRenew uses opts.leaseDurationSeconds when spec field absent (line 114 ?? fallback)', async () => {
    // spec.leaseDurationSeconds omitted → falls back to elector opts value (DURATION=15)
    // spec.leaseTransitions omitted AND holder===identity → covers line 124 ?? 0 fallback
    const leaseMinSpec = {
      body: {
        spec: {
          holderIdentity: 'pod-1',
          renewTime: new Date(Date.now() - 1_000), // fresh → not expired
        },
      },
    };
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockResolvedValue(leaseMinSpec as unknown as LeaseBody);
    const { elector, replaceFn } = makeElector(readFn);

    const ok = await (elector as unknown as Priv).tryAcquireOrRenew();

    expect(ok).toBe(true);
    expect(replaceFn).toHaveBeenCalledTimes(1);
  });

  test('tryAcquireOrRenew uses 0 as leaseTransitions base when spec field absent during steal (line 123 ?? fallback)', async () => {
    // holder !== identity AND expired → steal path; spec.leaseTransitions omitted → ?? 0 fallback
    // spec.leaseDurationSeconds omitted too → covers line 114 again via steal path
    const expiredForeignLease = {
      body: {
        spec: {
          holderIdentity: 'pod-other',
          renewTime: new Date(Date.now() - 60_000), // 60s ago > DURATION=15s → expired
        },
      },
    };
    const readFn = jest.fn<() => Promise<LeaseBody>>().mockResolvedValue(expiredForeignLease as unknown as LeaseBody);
    const { elector, replaceFn } = makeElector(readFn);

    const ok = await (elector as unknown as Priv).tryAcquireOrRenew();

    expect(ok).toBe(true);
    expect(replaceFn).toHaveBeenCalledTimes(1);
  });
});
