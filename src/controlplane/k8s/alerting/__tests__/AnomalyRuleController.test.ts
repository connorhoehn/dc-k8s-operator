import { describe, test, expect, beforeEach } from '@jest/globals';
import { AnomalyRuleController, type MetricsSeries } from '../AnomalyRuleController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import { EventRecorder } from '../../operator/EventRecorder';
import type { K8sObject } from '../../workload/types';

const API = 'distributed-core.dev/v1alpha1';

class FakeMetricsSeries implements MetricsSeries {
  private readonly latest = new Map<string, number>();
  private readonly series = new Map<string, number[]>();

  setLatest(metric: string, value: number): void { this.latest.set(metric, value); }
  setSeries(metric: string, values: number[]): void { this.series.set(metric, values); }
  getValue(metric: string): number | undefined { return this.latest.get(metric); }
  getSeries(metric: string, _window: string): number[] { return this.series.get(metric) ?? []; }
}

function makeRule(name: string, algorithm: string, extraSpec: Record<string, unknown> = {}): K8sObject {
  return {
    apiVersion: API,
    kind: 'AnomalyRule',
    metadata: { name, namespace: 'default', uid: `uid-${name}` },
    spec: { metricSelector: { metric: 'cpu_usage' }, algorithm, window: '10m', ...extraSpec },
  };
}

const REQ = (name: string) => ({ apiVersion: API, kind: 'AnomalyRule', namespace: 'default', name });

describe('AnomalyRuleController', () => {
  let applier: InMemoryObjectApplier;
  let metricsSeries: FakeMetricsSeries;
  let controller: AnomalyRuleController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    metricsSeries = new FakeMetricsSeries();
    const recorder = new EventRecorder(applier, 'test');
    controller = new AnomalyRuleController({
      name: 'anomaly-rule',
      applier,
      series: metricsSeries,
      recorder,
      evalIntervalMs: 5_000,
    });
  });

  test('returns not-found outcome when AnomalyRule is deleted', async () => {
    const outcome = await controller.reconcile(REQ('missing'));
    expect(outcome.reason).toContain('not found');
  });

  test('sets state=Unknown when spec is invalid (missing algorithm)', async () => {
    applier.seed({
      apiVersion: API, kind: 'AnomalyRule',
      metadata: { name: 'bad-spec', namespace: 'default' },
      spec: { metricSelector: { metric: 'cpu_usage' } }, // algorithm missing
    });
    const outcome = await controller.reconcile(REQ('bad-spec'));
    expect(outcome.reason).toContain('invalid spec');
    const unknownPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'AnomalyRule' &&
        (o as { status?: { state?: string } }).status?.state === 'Unknown',
    );
    expect(unknownPatch).toBeDefined();
  });

  test('requeues when metric is unavailable', async () => {
    applier.seed(makeRule('no-metric', 'zscore'));
    // metricsSeries.getValue('cpu_usage') returns undefined by default.
    const outcome = await controller.reconcile(REQ('no-metric'));
    expect(outcome.reason).toContain('unavailable');
    expect(outcome.requeueAfterMs).toBe(5_000);
  });

  test('transitions to Detecting when insufficient window data', async () => {
    applier.seed(makeRule('few-points', 'zscore'));
    metricsSeries.setLatest('cpu_usage', 70);
    metricsSeries.setSeries('cpu_usage', [65, 68, 70]); // < 5 points required

    const outcome = await controller.reconcile(REQ('few-points'));
    expect(outcome.reason).toContain('Detecting');
    const detectingPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'AnomalyRule' &&
        (o as { status?: { state?: string } }).status?.state === 'Detecting',
    );
    expect(detectingPatch).toBeDefined();
  });

  test('zscore algorithm sets AnomalyDetected and emits event on spike', async () => {
    applier.seed(makeRule('cpu-spike', 'zscore', { minZScore: 2 }));
    // Baseline: mean=50, stddev~0; spike at 150 → z-score >> 2
    const baseline = [50, 51, 49, 50, 50];
    metricsSeries.setSeries('cpu_usage', baseline);
    metricsSeries.setLatest('cpu_usage', 150);

    const outcome = await controller.reconcile(REQ('cpu-spike'));

    expect(outcome.reason).toContain('AnomalyDetected');
    const anomalyPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'AnomalyRule' &&
        (o as { status?: { state?: string } }).status?.state === 'AnomalyDetected',
    );
    expect(anomalyPatch).toBeDefined();
    const event = applier.applied.find((o: K8sObject) => o.kind === 'Event');
    expect(event).toBeDefined();
    expect((event as { spec?: { reason?: string } }).spec?.reason).toBe('AnomalyDetected');
  });

  test('clears anomaly and emits AnomalyResolved when condition resolves', async () => {
    applier.seed({
      ...makeRule('resolving', 'zscore', { minZScore: 2 }),
      status: { state: 'AnomalyDetected' },
    });
    // Normal value now — should not trigger zscore anomaly
    const normal = [50, 50, 51, 49, 50];
    metricsSeries.setSeries('cpu_usage', normal);
    metricsSeries.setLatest('cpu_usage', 51); // within normal range

    const outcome = await controller.reconcile(REQ('resolving'));

    expect(outcome.reason).toContain('Inactive');
    const event = applier.applied.find((o: K8sObject) => o.kind === 'Event');
    expect(event).toBeDefined();
    expect((event as { spec?: { reason?: string } }).spec?.reason).toBe('AnomalyResolved');
  });

  test('ewma algorithm detects large deviation from rolling average', async () => {
    applier.seed(makeRule('ewma-rule', 'ewma'));
    // EWMA of [10,10,10,10,10] ≈ 10; latest=50 → deviation=4.0 > 0.2
    metricsSeries.setSeries('cpu_usage', [10, 10, 10, 10, 10]);
    metricsSeries.setLatest('cpu_usage', 50);

    const outcome = await controller.reconcile(REQ('ewma-rule'));

    expect(outcome.reason).toContain('AnomalyDetected');
  });

  test('iqr algorithm detects outlier outside Q1-k*IQR / Q3+k*IQR bounds', async () => {
    applier.seed(makeRule('iqr-rule', 'iqr'));
    // Window [1..8]: Q1=2, Q3=6, IQR=4, upper=6+6=12; latest=50 > 12 → anomaly
    metricsSeries.setSeries('cpu_usage', [1, 2, 3, 4, 5, 6, 7, 8]);
    metricsSeries.setLatest('cpu_usage', 50);

    const outcome = await controller.reconcile(REQ('iqr-rule'));

    expect(outcome.reason).toContain('AnomalyDetected');
  });

  test('sets Unknown state for unrecognised algorithm', async () => {
    applier.seed(makeRule('bad-algo', 'spectral')); // not a valid algorithm
    metricsSeries.setSeries('cpu_usage', [10, 11, 10, 9, 10]);
    metricsSeries.setLatest('cpu_usage', 10);

    const outcome = await controller.reconcile(REQ('bad-algo'));

    expect(outcome.reason).toContain('unknown algorithm');
    const unknownPatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'AnomalyRule' &&
        (o as { status?: { state?: string } }).status?.state === 'Unknown',
    );
    expect(unknownPatch).toBeDefined();
  });

  test('zscore returns no anomaly when stddev is zero (all-identical series)', async () => {
    applier.seed(makeRule('flat-series', 'zscore'));
    // All values identical → stddev=0 → detectZscore returns anomaly:false
    metricsSeries.setSeries('cpu_usage', [50, 50, 50, 50, 50]);
    metricsSeries.setLatest('cpu_usage', 50);

    const outcome = await controller.reconcile(REQ('flat-series'));

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(0);
  });

  test('stays AnomalyDetected without re-emitting event when already detected', async () => {
    applier.seed({
      ...makeRule('already-detected', 'zscore', { minZScore: 2 }),
      status: { state: 'AnomalyDetected' },
    });
    const baseline = [50, 51, 49, 50, 50];
    metricsSeries.setSeries('cpu_usage', baseline);
    metricsSeries.setLatest('cpu_usage', 150); // still anomalous

    const outcome = await controller.reconcile(REQ('already-detected'));

    expect(outcome.reason).toContain('AnomalyDetected');
    // No new event should be emitted since we're already in AnomalyDetected state
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(0);
  });

  test('stays Detecting without re-patching when already in Detecting state and still insufficient data', async () => {
    // currentState='Detecting' AND windowSeries.length < MIN_WINDOW_POINTS →
    // the `if (currentState !== 'Detecting')` guard prevents a redundant patchState call.
    applier.seed({
      ...makeRule('still-detecting', 'zscore'),
      status: { state: 'Detecting' },
    });
    metricsSeries.setLatest('cpu_usage', 70);
    metricsSeries.setSeries('cpu_usage', [65, 68, 70]); // only 3 points, < 5 required

    const outcome = await controller.reconcile(REQ('still-detecting'));

    expect(outcome.reason).toContain('Detecting');
    // No patchState call should be made — already Detecting, no need to re-patch.
    const patches = applier.applied.filter((o: K8sObject) => o.kind === 'AnomalyRule');
    expect(patches).toHaveLength(0);
  });

  test('ewma algorithm returns no-anomaly (Inactive) when deviation is within 20% threshold', async () => {
    // detectEwma: deviation <= 0.2 → { anomaly: false } → stays Inactive
    applier.seed(makeRule('ewma-normal', 'ewma'));
    // EWMA of [100,100,100,100,100] ≈ 100; latest=105 → deviation=0.05 ≤ 0.2 → no anomaly
    metricsSeries.setSeries('cpu_usage', [100, 100, 100, 100, 100]);
    metricsSeries.setLatest('cpu_usage', 105);

    const outcome = await controller.reconcile(REQ('ewma-normal'));

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(0);
  });

  test('ewma algorithm returns no-anomaly when EWMA value is zero (all-zero series)', async () => {
    // detectEwma: e === 0 → early return { anomaly: false } without dividing by zero
    applier.seed(makeRule('ewma-zero', 'ewma'));
    metricsSeries.setSeries('cpu_usage', [0, 0, 0, 0, 0]);
    metricsSeries.setLatest('cpu_usage', 0);

    const outcome = await controller.reconcile(REQ('ewma-zero'));

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(0);
  });

  test('iqr algorithm returns no-anomaly (Inactive) when latest is within IQR bounds', async () => {
    // detectIqr: latest within [Q1-k*IQR, Q3+k*IQR] → { anomaly: false }
    applier.seed(makeRule('iqr-normal', 'iqr'));
    // [10,20,30,40,50]: Q1=10, Q3=40, IQR=30, bounds=[10-45, 40+45]=[-35,85]; latest=25 is within
    metricsSeries.setSeries('cpu_usage', [10, 20, 30, 40, 50]);
    metricsSeries.setLatest('cpu_usage', 25);

    const outcome = await controller.reconcile(REQ('iqr-normal'));

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(0);
  });

  test('iqr algorithm lower-bound violation uses lower-latest distance (line 93 left branch)', async () => {
    // detectIqr: latest < lower → dist = lower - latest (left side of ternary)
    applier.seed(makeRule('iqr-lower', 'iqr'));
    // [10,20,30,40,50]: Q1=10, Q3=40, IQR=30, lower=10-45=-35; latest=-100 < -35
    metricsSeries.setSeries('cpu_usage', [10, 20, 30, 40, 50]);
    metricsSeries.setLatest('cpu_usage', -100);

    const outcome = await controller.reconcile(REQ('iqr-lower'));

    expect(outcome.reason).toContain('AnomalyDetected');
  });

  test('reconcile with null spec falls back to empty spec via ?? {} (line 131 branch)', async () => {
    applier.seed({
      apiVersion: API, kind: 'AnomalyRule',
      metadata: { name: 'null-spec', namespace: 'default' },
      spec: null,
    });

    const outcome = await controller.reconcile(REQ('null-spec'));

    expect(outcome.reason).toContain('invalid spec');
  });

  test('evalIntervalMs defaults to 30s via ?? DEFAULT_EVAL_INTERVAL_MS when not provided (line 119 branch)', async () => {
    const recorder = new EventRecorder(applier, 'test');
    const ctrl = new AnomalyRuleController({
      name: 'anomaly-default-interval',
      applier,
      series: metricsSeries,
      recorder,
      // No evalIntervalMs — exercises opts.evalIntervalMs ?? DEFAULT_EVAL_INTERVAL_MS
    });
    applier.seed(makeRule('default-interval', 'zscore'));
    // metric unavailable → requeue at default interval (30 000)
    const outcome = await ctrl.reconcile(REQ('default-interval'));
    expect(outcome.requeueAfterMs).toBe(30_000);
  });
});
