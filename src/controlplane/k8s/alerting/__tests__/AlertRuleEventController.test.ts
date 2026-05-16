import { describe, test, expect, beforeEach } from '@jest/globals';
import { AlertRuleEventController, type AlertmanagerWebhookPayload } from '../AlertRuleEventController';
import type { EventRecorder, ObjectRef, EventType } from '../../../../operator/EventRecorder';

interface RecordedEvent {
  subject: ObjectRef;
  type: EventType;
  reason: string;
  message: string;
}

class FakeEventRecorder implements EventRecorder {
  readonly events: RecordedEvent[] = [];

  event(subject: ObjectRef, type: EventType, reason: string, message: string): void {
    this.events.push({ subject, type, reason, message });
  }

  eventf(subject: ObjectRef, type: EventType, reason: string, messageFmt: string, ...args: unknown[]): void {
    const message = messageFmt.replace(/%s/g, () => String(args.shift() ?? ''));
    this.event(subject, type, reason, message);
  }
}

function makePayload(overrides: Partial<AlertmanagerWebhookPayload> = {}): AlertmanagerWebhookPayload {
  return {
    version: '4',
    groupKey: 'test-group',
    status: 'firing',
    receiver: 'dc-operator',
    groupLabels: {},
    commonLabels: {},
    commonAnnotations: {},
    externalURL: 'http://alertmanager',
    alerts: [],
    ...overrides,
  };
}

describe('AlertRuleEventController', () => {
  let recorder: FakeEventRecorder;
  let controller: AlertRuleEventController;

  beforeEach(() => {
    recorder = new FakeEventRecorder();
    controller = new AlertRuleEventController(recorder, 'distributed-core');
  });

  test('firing alert records a Warning event with ThresholdBreached reason', () => {
    controller.processPayload(makePayload({
      alerts: [{
        status: 'firing',
        labels: { alertname: 'HighCpuUsage', severity: 'critical', namespace: 'default' },
        annotations: { summary: 'CPU usage above threshold' },
      }],
    }));

    expect(recorder.events).toHaveLength(1);
    const evt = recorder.events[0]!;
    expect(evt.type).toBe('Warning');
    expect(evt.reason).toBe('ThresholdBreached');
    expect(evt.message).toContain('CRITICAL');
    expect(evt.message).toContain('CPU usage above threshold');
  });

  test('resolved alert records a Normal event with AlertResolved reason', () => {
    controller.processPayload(makePayload({
      alerts: [{
        status: 'resolved',
        labels: { alertname: 'HighCpuUsage', namespace: 'default' },
        annotations: { summary: 'CPU usage back to normal' },
      }],
    }));

    expect(recorder.events).toHaveLength(1);
    const evt = recorder.events[0]!;
    expect(evt.type).toBe('Normal');
    expect(evt.reason).toBe('AlertResolved');
    expect(evt.message).toContain('CPU usage back to normal');
  });

  test('converts CamelCase alertname to kebab-case resource name', () => {
    controller.processPayload(makePayload({
      alerts: [{
        status: 'firing',
        labels: { alertname: 'DcorePipelineHighLatency', namespace: 'default' },
        annotations: {},
      }],
    }));

    expect(recorder.events[0]!.subject.name).toBe('dcore-pipeline-high-latency');
  });

  test('falls back to defaultNamespace when namespace label is missing', () => {
    controller.processPayload(makePayload({
      alerts: [{
        status: 'firing',
        labels: { alertname: 'SomeAlert' }, // no namespace label
        annotations: {},
      }],
    }));

    expect(recorder.events[0]!.subject.namespace).toBe('distributed-core');
  });

  test('records one event per alert in a batch payload', () => {
    controller.processPayload(makePayload({
      alerts: [
        { status: 'firing',   labels: { alertname: 'AlertA', namespace: 'ns1' }, annotations: {} },
        { status: 'resolved', labels: { alertname: 'AlertB', namespace: 'ns2' }, annotations: {} },
        { status: 'firing',   labels: { alertname: 'AlertC', namespace: 'ns3' }, annotations: {} },
      ],
    }));

    expect(recorder.events).toHaveLength(3);
    expect(recorder.events[0]!.reason).toBe('ThresholdBreached');
    expect(recorder.events[1]!.reason).toBe('AlertResolved');
    expect(recorder.events[2]!.reason).toBe('ThresholdBreached');
  });
});
