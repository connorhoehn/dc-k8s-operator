import { describe, test, expect, beforeEach } from '@jest/globals';
import { OperatorMetricsServer, type ControllerMetricSource } from '../OperatorMetricsServer';
import type { ControllerMetrics } from '../../controlplane/k8s/operator/Controller';

interface FakeSource extends ControllerMetricSource {
  data: ControllerMetrics;
}

function makeSource(name: string, overrides: Partial<ControllerMetrics> = {}): FakeSource {
  const data: ControllerMetrics = {
    reconcileTotal: 0,
    reconcileErrors: 0,
    queueDepth: 0,
    durationSamples: [],
    requeueDelayed: 0,
    requeueImmediate: 0,
    ...overrides,
  };
  return { name, metrics: () => data, data };
}

// Shorthand: trigger a scrape without starting the HTTP server.
function scrape(server: OperatorMetricsServer): void {
  (server as unknown as { scrapeControllers(): void }).scrapeControllers();
}

describe('OperatorMetricsServer', () => {
  let server: OperatorMetricsServer;

  beforeEach(() => {
    // Do NOT call start() — avoids binding an HTTP port during tests.
    server = new OperatorMetricsServer();
  });

  test('reconcileTotal counter increments by delta only, not cumulative', () => {
    const src = makeSource('ctrl-a', { reconcileTotal: 5 });
    server.registerController(src);

    scrape(server);
    expect(server.getRegistry().counter('reconcile_total', { controller: 'ctrl-a' }).get()).toBe(5);

    // No new reconciles — delta = 0, counter must not double-count.
    scrape(server);
    expect(server.getRegistry().counter('reconcile_total', { controller: 'ctrl-a' }).get()).toBe(5);

    // Three additional reconciles.
    src.data.reconcileTotal = 8;
    scrape(server);
    expect(server.getRegistry().counter('reconcile_total', { controller: 'ctrl-a' }).get()).toBe(8);
  });

  test('reconcileErrors counter is tracked independently from total', () => {
    const src = makeSource('ctrl-b', { reconcileTotal: 10, reconcileErrors: 3 });
    server.registerController(src);

    scrape(server);
    expect(server.getRegistry().counter('reconcile_errors_total', { controller: 'ctrl-b' }).get()).toBe(3);
    expect(server.getRegistry().counter('reconcile_total', { controller: 'ctrl-b' }).get()).toBe(10);
  });

  test('queueDepth gauge reflects current value on each scrape (not cumulative)', () => {
    const src = makeSource('ctrl-c', { queueDepth: 7 });
    server.registerController(src);

    scrape(server);
    expect(server.getRegistry().gauge('workqueue_depth', { controller: 'ctrl-c' }).get()).toBe(7);

    src.data.queueDepth = 2;
    scrape(server);
    expect(server.getRegistry().gauge('workqueue_depth', { controller: 'ctrl-c' }).get()).toBe(2);
  });

  test('durationSamples are observed into the histogram', () => {
    const src = makeSource('ctrl-d', { durationSamples: [0.1, 0.2, 0.05] });
    server.registerController(src);

    scrape(server);
    const hist = server.getRegistry().histogram('reconcile_duration_seconds', { controller: 'ctrl-d' }, 1000);
    expect(hist.getCount()).toBe(3);
    expect(hist.getSum()).toBeCloseTo(0.35, 5);
  });

  test('setLeader updates the leader_status gauge', () => {
    server.setLeader(true);
    expect(server.getRegistry().gauge('leader_status', {}).get()).toBe(1);

    server.setLeader(false);
    expect(server.getRegistry().gauge('leader_status', {}).get()).toBe(0);
  });

  test('durationSamples are not double-counted when source drains them between scrapes', () => {
    const pending = [0.1, 0.2, 0.05];
    const src: ControllerMetricSource = {
      name: 'ctrl-drain',
      metrics: (): ControllerMetrics => ({
        reconcileTotal: 0,
        reconcileErrors: 0,
        queueDepth: 0,
        durationSamples: pending.splice(0),
      requeueDelayed: 0,
      requeueImmediate: 0,
      }),
    };
    server.registerController(src);

    scrape(server);
    const hist = server.getRegistry().histogram('reconcile_duration_seconds', { controller: 'ctrl-drain' }, 1000);
    expect(hist.getCount()).toBe(3);

    scrape(server); // source drained; no new samples
    expect(hist.getCount()).toBe(3);
  });

  test('reconcile_requeue_total counters track delayed and immediate kinds independently by delta', () => {
    const src = makeSource('ctrl-rq', { requeueDelayed: 4, requeueImmediate: 7 });
    server.registerController(src);

    scrape(server);
    expect(server.getRegistry().counter('reconcile_requeue_total', { controller: 'ctrl-rq', kind: 'delayed' }).get()).toBe(4);
    expect(server.getRegistry().counter('reconcile_requeue_total', { controller: 'ctrl-rq', kind: 'immediate' }).get()).toBe(7);

    // No new requeues — counters must not double-count.
    scrape(server);
    expect(server.getRegistry().counter('reconcile_requeue_total', { controller: 'ctrl-rq', kind: 'delayed' }).get()).toBe(4);
    expect(server.getRegistry().counter('reconcile_requeue_total', { controller: 'ctrl-rq', kind: 'immediate' }).get()).toBe(7);

    // Two more delayed, one more immediate.
    src.data.requeueDelayed = 6;
    src.data.requeueImmediate = 8;
    scrape(server);
    expect(server.getRegistry().counter('reconcile_requeue_total', { controller: 'ctrl-rq', kind: 'delayed' }).get()).toBe(6);
    expect(server.getRegistry().counter('reconcile_requeue_total', { controller: 'ctrl-rq', kind: 'immediate' }).get()).toBe(8);
  });
});
