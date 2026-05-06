/**
 * @deprecated since v0.14.2 — AlertPipeline is superseded by Alertmanager
 * routes + receivers (R6). File will be removed in hub#1632.
 */
import { EventEmitter } from 'events';
import { AlertHistory, AlertSeverity, AlertCategory } from '../metrics/AlertHistory';
import { AnomalyDetector, Anomaly } from '../intelligence/AnomalyDetector';
import { PolicyEngine } from '../intelligence/PolicyEngine';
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

export class AlertPipeline extends EventEmitter {
  private readonly rules = new Map<string, AlertRule>();
  private readonly events: AlertEvent[] = [];
  private readonly maxEvents = 500;
  private readonly webhookSender: WebhookSender;
  private alertHistory: AlertHistory | null = null;
  private anomalyDetector: AnomalyDetector | null = null;
  private policyEngine: PolicyEngine | null = null;

  constructor() {
    super();
    this.webhookSender = new WebhookSender();
  }

  attach(deps: {
    alertHistory: AlertHistory;
    anomalyDetector?: AnomalyDetector;
    policyEngine?: PolicyEngine;
  }): void {
    this.alertHistory = deps.alertHistory;
    this.anomalyDetector = deps.anomalyDetector ?? null;
    this.policyEngine = deps.policyEngine ?? null;

    if (this.anomalyDetector) {
      this.anomalyDetector.on('anomaly', (anomaly: Anomaly) => this.handleAnomaly(anomaly));
    }

    if (this.policyEngine) {
      this.policyEngine.on('policy:triggered', ({ rule }) => {
        if (rule.action.type === 'alert') {
          this.handlePolicyAlert(rule);
        }
      });
    }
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

  private handleAnomaly(anomaly: Anomaly): void {
    this.rules.forEach((rule) => {
      if (!rule.enabled || rule.source !== 'anomaly') return;

      if (rule.condition?.metric && rule.condition.metric !== anomaly.metric) return;
      if (rule.condition?.minZScore && anomaly.zScore < rule.condition.minZScore) return;

      const message = `Anomaly detected: ${anomaly.metric} = ${anomaly.value.toFixed(2)} (z-score: ${anomaly.zScore.toFixed(2)})`;
      this.routeAlert(rule, message);
    });
  }

  private handlePolicyAlert(policyRule: { id: string; name: string; action: { params: Record<string, unknown> } }): void {
    const message = (policyRule.action.params.message as string) || `Policy alert: ${policyRule.name}`;
    const severity = (policyRule.action.params.severity as AlertSeverity) || 'warning';
    const category = (policyRule.action.params.category as AlertCategory) || 'health';

    if (this.alertHistory) {
      this.alertHistory.add(severity, category, message);
    }

    this.rules.forEach((rule) => {
      if (!rule.enabled || rule.source !== 'policy') return;
      this.routeAlert(rule, message);
    });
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
