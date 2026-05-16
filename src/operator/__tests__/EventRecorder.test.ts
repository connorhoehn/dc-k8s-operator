import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import {
  LogEventRecorder,
  KubeEventRecorder,
  EventReason,
  type ObjectRef,
} from '../EventRecorder';

const subject: ObjectRef = {
  apiVersion: 'distributed-core.dev/v1alpha1',
  kind: 'Workload',
  name: 'my-app',
  namespace: 'default',
  uid: 'uid-abc',
};

describe('LogEventRecorder', () => {
  let stderrSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  test('event() writes kind, name, reason and message to stderr', () => {
    const recorder = new LogEventRecorder('test-controller');
    recorder.event(subject, 'Warning', EventReason.ReconcileError, 'something broke');

    expect(stderrSpy).toHaveBeenCalledTimes(1);
    const output = String((stderrSpy.mock.calls[0] as unknown[])[0]);
    expect(output).toContain('Warning');
    expect(output).toContain('Workload/my-app');
    expect(output).toContain('ReconcileError');
    expect(output).toContain('something broke');
  });

  test('eventf() replaces %s placeholders before writing', () => {
    const recorder = new LogEventRecorder('ctrl');
    recorder.eventf(subject, 'Normal', 'Info', 'scaled from %s to %s replicas', 2, 4);

    const output = String((stderrSpy.mock.calls[0] as unknown[])[0]);
    expect(output).toContain('scaled from 2 to 4 replicas');
  });
});

describe('KubeEventRecorder', () => {
  function makeFakeApi() {
    const calls: unknown[] = [];
    return {
      createNamespacedEvent: jest.fn((_ns: string, body: unknown) => {
        calls.push(body);
        return Promise.resolve({ body });
      }),
      calls,
    };
  }

  test('event() calls coreV1Api.createNamespacedEvent with correct reason, type, and involvedObject', async () => {
    const api = makeFakeApi();
    const recorder = new KubeEventRecorder({ coreV1Api: api, namespace: 'default', source: 'my-ctrl' });

    recorder.event(subject, 'Warning', EventReason.ReconcileError, 'apply failed');

    // Fire-and-forget; flush the micro-task queue.
    await Promise.resolve();

    expect(api.createNamespacedEvent).toHaveBeenCalledTimes(1);
    const body = api.calls[0] as Record<string, unknown>;
    expect(body.reason).toBe(EventReason.ReconcileError);
    expect(body.type).toBe('Warning');
    expect((body.involvedObject as Record<string, unknown>).kind).toBe('Workload');
    expect((body.involvedObject as Record<string, unknown>).name).toBe('my-app');
    expect((body.involvedObject as Record<string, unknown>).uid).toBe('uid-abc');
  });

  test('event name increments as a hex counter on each call', async () => {
    const api = makeFakeApi();
    const recorder = new KubeEventRecorder({ coreV1Api: api, namespace: 'default', source: 'ctrl' });

    recorder.event(subject, 'Normal', 'Info', 'first');
    recorder.event(subject, 'Normal', 'Info', 'second');
    await Promise.resolve();

    const name1 = (api.calls[0] as Record<string, Record<string, string>>).metadata.name;
    const name2 = (api.calls[1] as Record<string, Record<string, string>>).metadata.name;
    expect(name1).toBe('my-app.1');
    expect(name2).toBe('my-app.2');
  });

  test('eventf() formats message before passing to coreV1Api', async () => {
    const api = makeFakeApi();
    const recorder = new KubeEventRecorder({ coreV1Api: api, namespace: 'ns', source: 'ctrl' });

    recorder.eventf(subject, 'Normal', EventReason.ScalingActionTriggered, 'replicas: %s → %s', 1, 3);
    await Promise.resolve();

    const body = api.calls[0] as Record<string, unknown>;
    expect(body.message).toBe('replicas: 1 → 3');
  });

  test('API failure is swallowed (fire-and-forget semantics)', async () => {
    const api = {
      createNamespacedEvent: jest.fn(() => Promise.reject(new Error('api unavailable'))),
    };
    const recorder = new KubeEventRecorder({ coreV1Api: api, namespace: 'ns', source: 'ctrl' });

    // Should not throw even when the API call fails.
    expect(() => recorder.event(subject, 'Warning', 'Fail', 'oops')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve(); // allow the catch branch to run
  });

  test('reportingInstance uses POD_NAME env when set', async () => {
    const api = makeFakeApi();
    process.env['POD_NAME'] = 'operator-pod-7f8b9';
    try {
      const recorder = new KubeEventRecorder({ coreV1Api: api, namespace: 'ns', source: 'ctrl' });
      recorder.event(subject, 'Normal', 'Info', 'msg');
      await Promise.resolve();
      const body = api.calls[0] as Record<string, unknown>;
      expect(body.reportingInstance).toBe('operator-pod-7f8b9');
    } finally {
      delete process.env['POD_NAME'];
    }
  });
});
