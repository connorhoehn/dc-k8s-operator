import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { AlertRuleController, MetricsReader } from '../AlertRuleController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import { EventRecorder } from '../../operator/EventRecorder';
import { CrdMetricEmitter } from '../../metrics/CrdMetricEmitter';
import { MetricsRegistry } from 'distributed-core';
import type { K8sObject } from '../../workload/types';

class FakeMetricsReader implements MetricsReader {
  private readonly values = new Map<string, number>();

  setValue(metric: string, value: number): void {
    this.values.set(metric, value);
  }

  getValue(metric: string): number | undefined {
    return this.values.get(metric);
  }
}

describe('AlertRuleController', () => {
  let applier: InMemoryObjectApplier;
  let metricsReader: FakeMetricsReader;
  let recorder: EventRecorder;
  let controller: AlertRuleController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    metricsReader = new FakeMetricsReader();
    recorder = new EventRecorder(applier, 'test-controller');
    controller = new AlertRuleController({
      name: 'alertrule',
      applier,
      metricsReader,
      recorder,
      evalIntervalMs: 10_000,
    });
  });

  test('reconcile evaluates rule and fires alert when threshold breached', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'high-cpu',
        namespace: 'default',
        uid: 'rule-123',
      },
      spec: {
        metric: 'cpu_usage',
        operator: '>',
        threshold: 80,
        duration: '0s',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'high-cpu',
    });

    expect(outcome.reason).toContain('Firing');
    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    );
    expect(statusUpdates.length).toBeGreaterThan(0);
    expect((statusUpdates[0] as { status: { state: string } }).status.state).toBe('Firing');

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events.length).toBeGreaterThan(0);
    expect((events[0] as { spec: { reason: string } }).spec.reason).toBe('AlertFiring');
  });

  test('reconcile stays Inactive when threshold not breached', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'low-memory',
        namespace: 'default',
      },
      spec: {
        metric: 'memory_usage',
        operator: '>',
        threshold: 80,
        duration: '0s',
      },
      status: {
        state: 'Inactive',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('memory_usage', 50);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'low-memory',
    });

    expect(outcome.reason).toContain('Inactive');
    expect(outcome.requeueAfterMs).toBe(10_000);
  });

  test('reconcile transitions to Pending when duration specified', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'sustained-high-cpu',
        namespace: 'default',
      },
      spec: {
        metric: 'cpu_usage',
        operator: '>=',
        threshold: 90,
        duration: '5m',
      },
      status: {
        state: 'Inactive',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'sustained-high-cpu',
    });

    expect(outcome.reason).toContain('Pending');
    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    );
    expect((statusUpdates[0] as { status: { state: string } }).status.state).toBe('Pending');
  });

  test('parseDurationMs hours — rule with 1h duration stays Pending on first breach', async () => {
    applier.seed({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'slow-burn', namespace: 'default' },
      spec: { metric: 'disk_usage', operator: '>', threshold: 80, duration: '1h' },
    });
    metricsReader.setValue('disk_usage', 95);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'slow-burn',
    });

    expect(outcome.reason).toContain('Pending');
    const patch = applier.applied.find(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    ) as { status: { state: string } };
    expect(patch.status.state).toBe('Pending');
  });

  test('reconcile resolves Firing alert when condition clears', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'error-rate',
        namespace: 'default',
        uid: 'rule-456',
      },
      spec: {
        metric: 'error_rate',
        operator: '>',
        threshold: 5,
        duration: '0s',
      },
      status: {
        state: 'Firing',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('error_rate', 2);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'error-rate',
    });

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    const resolvedEvent = events.find(
      (e) => (e as { spec: { reason: string } }).spec.reason === 'AlertResolved'
    );
    expect(resolvedEvent).toBeDefined();
  });

  test('reconcile returns not-found outcome when AlertRule deleted', async () => {
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'missing-rule',
    });

    expect(outcome.reason).toContain('not found');
  });

  test('reconcile handles missing metric values by requeuing', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'unknown-metric',
        namespace: 'default',
      },
      spec: {
        metric: 'nonexistent_metric',
        operator: '>',
        threshold: 10,
      },
    };
    applier.seed(alertRule);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'unknown-metric',
    });

    expect(outcome.reason).toContain('not available');
    expect(outcome.requeueAfterMs).toBe(10_000);
  });

  test('reconcile handles invalid spec by setting Unknown state', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'invalid-rule',
        namespace: 'default',
      },
      spec: {
        // Missing required fields
      },
    };
    applier.seed(alertRule);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'invalid-rule',
    });

    expect(outcome.reason).toContain('invalid spec');
    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    );
    expect((statusUpdates[0] as { status: { state: string } }).status.state).toBe('Unknown');
  });

  test('fires when value drops below threshold (< operator)', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'low-cpu', namespace: 'default', uid: 'rule-lt' },
      spec: { metric: 'cpu_idle', operator: '<', threshold: 20, duration: '0s' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_idle', 10);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'low-cpu',
    });

    expect(outcome.reason).toContain('Firing');
    const firingEvents = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Event' && (o as { spec: { reason: string } }).spec.reason === 'AlertFiring'
    );
    expect(firingEvents.length).toBeGreaterThan(0);
  });

  test('transitions from Pending to Firing when breach duration expires', async () => {
    const t0 = 1_000_000;
    const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);

    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'sustained', namespace: 'default', uid: 'rule-pending' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '1s' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95);

    // First reconcile at t0: breach starts, duration not elapsed → Pending
    const pending = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'sustained',
    });
    expect(pending.reason).toContain('Pending');

    // Advance clock past 1 s; re-seed full spec so get() returns a valid object
    dateSpy.mockReturnValue(t0 + 2000);
    applier.seed({ ...alertRule, status: { state: 'Pending' } });

    // Second reconcile at t0+2 s: breach duration elapsed → Firing
    const firing = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'sustained',
    });
    expect(firing.reason).toContain('Firing');
    const firingEvents = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Event' && (o as { spec: { reason: string } }).spec.reason === 'AlertFiring'
    );
    expect(firingEvents.length).toBeGreaterThan(0);

    dateSpy.mockRestore();
  });

  test('fires when value equals threshold (== operator)', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'exact-cpu', namespace: 'default', uid: 'rule-eq' },
      spec: { metric: 'cpu_pct', operator: '==', threshold: 100, duration: '0s' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_pct', 100);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'exact-cpu',
    });

    expect(outcome.reason).toContain('Firing');
  });

  test('fires when value does not equal threshold (!= operator)', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'non-zero', namespace: 'default', uid: 'rule-ne' },
      spec: { metric: 'error_count', operator: '!=', threshold: 0, duration: '0s' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('error_count', 3);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'non-zero',
    });

    expect(outcome.reason).toContain('Firing');
  });

  test('fires when value is at or below threshold (<= operator)', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'low-health', namespace: 'default', uid: 'rule-le' },
      spec: { metric: 'health_score', operator: '<=', threshold: 50, duration: '0s' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('health_score', 50); // boundary value — exactly at threshold

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'low-health',
    });

    expect(outcome.reason).toContain('Firing');
  });

  test('transitions to Pending with hour-based duration (h suffix)', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'long-breach', namespace: 'default', uid: 'rule-h' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '1h' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 90);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'long-breach',
    });

    // 1h has not elapsed since the breach just started → Pending
    expect(outcome.reason).toContain('Pending');
  });

  test('invalid operator in evaluate() defaults to false — stays Inactive without patch', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'bad-op', namespace: 'default', uid: 'rule-badop' },
      spec: { metric: 'cpu_usage', operator: '~~~', threshold: 50, duration: '0s' },
      status: { state: 'Inactive' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 90);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'bad-op',
    });

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(0);
    const statePatches = applier.applied.filter((o: K8sObject) => o.kind === 'AlertRule');
    expect(statePatches).toHaveLength(0); // no state change — already Inactive
  });

  test('Pending→Inactive: emits AlertResolved when condition clears before duration elapses', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'clearing-pending', namespace: 'default', uid: 'rule-cp' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '5m' },
      status: { state: 'Pending' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 50); // condition no longer true

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'clearing-pending',
    });

    expect(outcome.reason).toContain('Inactive');
    const resolved = applier.applied.find(
      (o: K8sObject) => o.kind === 'Event' && (o as { spec: { reason: string } }).spec.reason === 'AlertResolved',
    );
    expect(resolved).toBeDefined();
    const inactivePatch = applier.applied.find(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: { state?: string } }).status?.state === 'Inactive',
    );
    expect(inactivePatch).toBeDefined();
  });

  test('stays Pending without re-patching when already in Pending state and duration not elapsed', async () => {
    // Exercises the `if (currentState !== 'Pending')` guard inside the pending-window branch.
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'still-pending', namespace: 'default', uid: 'rule-still-pending' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '5m' },
      status: { state: 'Pending' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95); // condition true, breach just started

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'still-pending',
    });

    expect(outcome.reason).toContain('Pending');
    // No patchState should be called — already Pending, inner guard prevents re-patch.
    const alertRulePatches = applier.applied.filter((o: K8sObject) => o.kind === 'AlertRule');
    expect(alertRulePatches).toHaveLength(0);
  });

  test('parseDurationMs returns 0 for unrecognized format (e.g. "5d") — rule fires immediately', async () => {
    // Exercises the `if (!match) return 0` branch: regex /^(\d+)(s|m|h)$/ does not match '5d',
    // so parseDurationMs returns 0, durationMs=0, and the pending window is skipped.
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'bad-duration', namespace: 'default', uid: 'rule-bad-dur' },
      spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '5d' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'bad-duration',
    });

    // durationMs=0 → fires immediately rather than entering Pending window.
    expect(outcome.reason).toContain('Firing');
    const firingEvents = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Event' && (o as { spec: { reason: string } }).spec.reason === 'AlertFiring',
    );
    expect(firingEvents.length).toBeGreaterThan(0);
  });

  test('stays Firing without emitting duplicate AlertFiring event', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: { name: 'already-firing', namespace: 'default', uid: 'rule-dup' },
      spec: { metric: 'error_rate', operator: '>', threshold: 5, duration: '0s' },
      status: { state: 'Firing' },
    };
    applier.seed(alertRule);
    metricsReader.setValue('error_rate', 10);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'already-firing',
    });

    expect(outcome.reason).toContain('Firing');
    const firingEvents = applier.applied.filter(
      (o: K8sObject) => o.kind === 'Event' && (o as { spec: { reason: string } }).spec.reason === 'AlertFiring'
    );
    expect(firingEvents).toHaveLength(0);
  });

  describe('CrdMetricEmitter integration', () => {
    let emitter: CrdMetricEmitter;
    let onAlertRuleSpy: jest.SpiedFunction<CrdMetricEmitter['onAlertRule']>;
    let clearAlertRuleSpy: jest.SpiedFunction<CrdMetricEmitter['clearAlertRule']>;
    let emittingController: AlertRuleController;

    beforeEach(() => {
      emitter = new CrdMetricEmitter(new MetricsRegistry('test', { namespace: 'dcore' }));
      onAlertRuleSpy = jest.spyOn(emitter, 'onAlertRule');
      clearAlertRuleSpy = jest.spyOn(emitter, 'clearAlertRule');
      emittingController = new AlertRuleController({
        name: 'alertrule',
        applier,
        metricsReader,
        recorder,
        evalIntervalMs: 10_000,
        emitter,
      });
    });

    test('emits active=true with spec.severity when threshold breached and rule fires', async () => {
      applier.seed({
        apiVersion: 'distributed-core.dev/v1alpha1',
        kind: 'AlertRule',
        metadata: { name: 'cpu-fire', namespace: 'default', uid: 'rule-fire' },
        spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '0s', severity: 'critical' },
      });
      metricsReader.setValue('cpu_usage', 95);

      await emittingController.reconcile({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'AlertRule', namespace: 'default', name: 'cpu-fire',
      });

      expect(onAlertRuleSpy).toHaveBeenCalledWith({
        name: 'cpu-fire', namespace: 'default', severity: 'critical', active: true,
      });
    });

    test('emits active=false when previously-firing rule resolves', async () => {
      applier.seed({
        apiVersion: 'distributed-core.dev/v1alpha1',
        kind: 'AlertRule',
        metadata: { name: 'cpu-resolve', namespace: 'default', uid: 'rule-resolve' },
        spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '0s', severity: 'warning' },
        status: { state: 'Firing' },
      });
      metricsReader.setValue('cpu_usage', 10);

      await emittingController.reconcile({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'AlertRule', namespace: 'default', name: 'cpu-resolve',
      });

      expect(onAlertRuleSpy).toHaveBeenCalledWith({
        name: 'cpu-resolve', namespace: 'default', severity: 'warning', active: false,
      });
    });

    test('defaults severity to "unknown" when spec.severity is absent', async () => {
      applier.seed({
        apiVersion: 'distributed-core.dev/v1alpha1',
        kind: 'AlertRule',
        metadata: { name: 'no-sev', namespace: 'default' },
        spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '0s' },
      });
      metricsReader.setValue('cpu_usage', 95);

      await emittingController.reconcile({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'AlertRule', namespace: 'default', name: 'no-sev',
      });

      expect(onAlertRuleSpy).toHaveBeenCalledWith({
        name: 'no-sev', namespace: 'default', severity: 'unknown', active: true,
      });
    });

    test('clears gauge with last-emitted severity when rule is deleted', async () => {
      // First reconcile to record severity, then delete and re-reconcile.
      applier.seed({
        apiVersion: 'distributed-core.dev/v1alpha1',
        kind: 'AlertRule',
        metadata: { name: 'gone', namespace: 'default' },
        spec: { metric: 'cpu_usage', operator: '>', threshold: 80, duration: '0s', severity: 'info' },
      });
      metricsReader.setValue('cpu_usage', 95);
      await emittingController.reconcile({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'AlertRule', namespace: 'default', name: 'gone',
      });
      await applier.delete('distributed-core.dev/v1alpha1', 'AlertRule', 'default', 'gone');

      await emittingController.reconcile({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'AlertRule', namespace: 'default', name: 'gone',
      });

      expect(clearAlertRuleSpy).toHaveBeenCalledWith('gone', 'default', 'info');
    });

    test('not-found without prior emit is a no-op for the emitter', async () => {
      await emittingController.reconcile({
        apiVersion: 'distributed-core.dev/v1alpha1', kind: 'AlertRule', namespace: 'default', name: 'never-seen',
      });
      expect(clearAlertRuleSpy).not.toHaveBeenCalled();
      expect(onAlertRuleSpy).not.toHaveBeenCalled();
    });
  });
});
