import { describe, test, expect, beforeEach } from '@jest/globals';
import { AlertRuleEventController, type AlertmanagerWebhookPayload } from '../AlertRuleEventController';
import type { EventRecorder, ObjectRef, EventType } from '../../../../operator/EventRecorder';
import type * as http from 'node:http';
import { Readable } from 'node:stream';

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

function mockRequest(body: unknown): http.IncomingMessage {
  const readable = new Readable({
    read() {
      this.push(JSON.stringify(body));
      this.push(null);
    },
  });
  return readable as unknown as http.IncomingMessage;
}

function mockResponse(): http.ServerResponse & { _statusCode: number; _body: string } {
  const chunks: string[] = [];
  const res = {
    _statusCode: 200,
    _body: '',
    writeHead(code: number) { res._statusCode = code; },
    end(chunk?: string) {
      if (chunk) chunks.push(chunk);
      res._body = chunks.join('');
    },
  } as unknown as http.ServerResponse & { _statusCode: number; _body: string };
  return res;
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

  test('firing alert appends description when annotations.description is present', () => {
    // Exercises the truthy branch: `alert.annotations.description ? ` — ${description}` : ''`
    controller.processPayload(makePayload({
      alerts: [{
        status: 'firing',
        labels: { alertname: 'PodCrashLooping', severity: 'warning', namespace: 'prod' },
        annotations: {
          summary: 'Pod restart threshold exceeded',
          description: 'Pod web-api-0 has restarted 5 times in the last 10 minutes',
        },
      }],
    }));

    expect(recorder.events).toHaveLength(1);
    const message = recorder.events[0]!.message;
    expect(message).toContain('Pod restart threshold exceeded');
    expect(message).toContain(' — Pod web-api-0 has restarted 5 times in the last 10 minutes');
  });

  test('uses built-in default namespace when constructor called with no second arg', () => {
    const rec = new FakeEventRecorder();
    const ctrl = new AlertRuleEventController(rec); // covers defaultNamespace = 'distributed-core'
    ctrl.processPayload(makePayload({
      alerts: [{
        status: 'firing',
        labels: { alertname: 'SomeAlert' }, // no namespace label → falls through to defaultNamespace
        annotations: {},
      }],
    }));
    expect(rec.events[0]!.subject.namespace).toBe('distributed-core');
  });

  test('falls back to UnknownAlert resource name when alertname label is absent', () => {
    controller.processPayload(makePayload({
      alerts: [{
        status: 'firing',
        labels: { namespace: 'default' }, // no alertname → ?? 'UnknownAlert'
        annotations: {},
      }],
    }));
    expect(recorder.events[0]!.subject.name).toBe('unknown-alert');
  });
});

describe('AlertRuleEventController.handleWebhook', () => {
  let recorder: FakeEventRecorder;
  let controller: AlertRuleEventController;

  beforeEach(() => {
    recorder = new FakeEventRecorder();
    controller = new AlertRuleEventController(recorder, 'distributed-core');
  });

  test('invalid JSON body responds with 400', (done) => {
    const readable = new Readable({ read() { this.push('not valid json'); this.push(null); } });
    const req = readable as unknown as http.IncomingMessage;
    const res = mockResponse();

    controller.handleWebhook(req, res);

    req.on('end', () => {
      expect(res._statusCode).toBe(400);
      const body = JSON.parse(res._body) as { error: string };
      expect(body.error).toBe('invalid JSON');
      done();
    });
  });

  test('valid payload responds with 200 and processed count', (done) => {
    const payload = makePayload({
      alerts: [
        { status: 'firing',   labels: { alertname: 'A', namespace: 'ns1' }, annotations: {} },
        { status: 'resolved', labels: { alertname: 'B', namespace: 'ns2' }, annotations: {} },
      ],
    });
    const req = mockRequest(payload);
    const res = mockResponse();

    controller.handleWebhook(req, res);

    req.on('end', () => {
      expect(res._statusCode).toBe(200);
      const body = JSON.parse(res._body) as { ok: boolean; processed: number };
      expect(body.ok).toBe(true);
      expect(body.processed).toBe(2);
      expect(recorder.events).toHaveLength(2);
      done();
    });
  });

  test('req error event responds with 500', (done) => {
    const errStream = new Readable({ read() {} });
    const req = errStream as unknown as http.IncomingMessage;
    const res = mockResponse();

    controller.handleWebhook(req, res);

    setImmediate(() => errStream.destroy(new Error('network reset')));

    req.on('close', () => {
      expect(res._statusCode).toBe(500);
      done();
    });
  });
});
