import { EventEmitter } from 'events';
import { AlertHistory, AlertSeverity, AlertCategory } from '../metrics/AlertHistory';
import { WebhookSender } from './WebhookSender';

export interface AlertRule {
  id: string;
  name: string;
  severity: AlertSeverity;
  category: AlertCategory;
  enabled: boolean;
  source: 'anomaly' | 'policy' | 'custom';
  condition?: {
    metric?: string;
    minZScore?: number;
    severity?: string;
  };
  routing: AlertRouting;
}

export interface AlertRouting {
  webhook?: string;
  runbook?: string;
  log?: boolean;
}

export interface AlertEvent {
  ruleId: string;
  severity: AlertSeverity;
  category: AlertCategory;
  message: string;
  timestamp: number;
  routed: string[];
}

/**
 * @deprecated Replaced by Alertmanager routes + receivers (K8s-native alerting).
 * Wire PrometheusRule → Alertmanager webhook receiver instead. Will be removed in a future release.
 */
export class AlertPipeline extends EventEmitter {
  private readonly rules = new Map<string, AlertRule>();
  private readonly events: AlertEvent[] = [];
  private readonly maxEvents = 500;
  private readonly webhookSender: WebhookSender;
  private alertHistory: AlertHistory | null = null;

  constructor() {
    super();
    console.warn(
      '[AlertPipeline] DEPRECATED: AlertPipeline is superseded by Alertmanager routes + receivers. ' +
      'See docs/decisions/anomaly-detector-kill.md for the migration path.',
    );
    this.webhookSender = new WebhookSender();
  }

  attach(deps: { alertHistory: AlertHistory }): void {
    this.alertHistory = deps.alertHistory;
  }

  addRule(rule: AlertRule): void {
    this.rules.set(rule.id, rule);
    this.emit('rule:added', rule);
  }

  removeRule(id: string): boolean {
    const removed = this.rules.delete(id);
    if (removed) this.emit('rule:removed', id);
    return removed;
  }

  getRule(id: string): AlertRule | undefined {
    return this.rules.get(id);
  }

  getRules(): AlertRule[] {
    return Array.from(this.rules.values());
  }

  getEvents(limit = 50): AlertEvent[] {
    return this.events.slice(-limit).reverse();
  }

  getWebhookSender(): WebhookSender {
    return this.webhookSender;
  }

  ingest(severity: AlertSeverity, category: AlertCategory, message: string): void {
    if (this.alertHistory) {
      this.alertHistory.add(severity, category, message);
    }

    const matchingRules: AlertRule[] = [];
    this.rules.forEach((rule) => {
      if (!rule.enabled) return;
      if (rule.source !== 'custom') return;
      matchingRules.push(rule);
    });

    for (const rule of matchingRules) {
      this.routeAlert(rule, message);
    }
  }

  private routeAlert(rule: AlertRule, message: string): void {
    const routed: string[] = [];

    if (rule.routing.log) {
      if (this.alertHistory) {
        this.alertHistory.add(rule.severity, rule.category, message);
      }
      routed.push('log');
    }

    if (rule.routing.webhook) {
      void this.webhookSender.send({ url: rule.routing.webhook, message, severity: rule.severity, rule: rule.id });
      this.emit('webhook', { url: rule.routing.webhook, message, severity: rule.severity });
      routed.push('webhook');
    }

    if (rule.routing.runbook) {
      this.emit('runbook:trigger', { runbookId: rule.routing.runbook, message });
      routed.push('runbook');
    }

    const event: AlertEvent = {
      ruleId: rule.id,
      severity: rule.severity,
      category: rule.category,
      message,
      timestamp: Date.now(),
      routed,
    };

    this.recordEvent(event);
    this.emit('alert:routed', event);
  }

  private recordEvent(event: AlertEvent): void {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.shift();
    }
  }
}
