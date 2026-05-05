import { EventEmitter } from 'events';
import { MetricsTimeSeriesStore } from '../metrics/MetricsTimeSeriesStore';

export interface PolicyRule {
  id: string;
  name: string;
  description?: string;
  condition: PolicyCondition;
  action: PolicyAction;
  cooldownMs: number;
  enabled: boolean;
}

export interface PolicyCondition {
  metric: string;
  operator: 'gt' | 'lt' | 'gte' | 'lte' | 'eq';
  threshold: number;
  durationMs: number;
}

export interface PolicyAction {
  type: 'scale-up' | 'scale-down' | 'alert' | 'runbook';
  params: Record<string, unknown>;
}

export interface PolicyEvaluation {
  ruleId: string;
  triggered: boolean;
  currentValue: number;
  threshold: number;
  timestamp: number;
}

export class PolicyEngine extends EventEmitter {
  private readonly rules = new Map<string, PolicyRule>();
  private readonly lastTriggered = new Map<string, number>();
  private readonly evaluationHistory: PolicyEvaluation[] = [];
  private readonly maxHistory = 500;
  private metricsStore: MetricsTimeSeriesStore | null = null;
  private evalTimer: ReturnType<typeof setInterval> | null = null;
  private evalIntervalMs = 10_000;

  attach(metricsStore: MetricsTimeSeriesStore): void {
    this.metricsStore = metricsStore;
  }

  start(intervalMs?: number): void {
    if (this.evalTimer) return;
    if (intervalMs) this.evalIntervalMs = intervalMs;
    this.evalTimer = setInterval(() => this.evaluate(), this.evalIntervalMs);
  }

  stop(): void {
    if (this.evalTimer) {
      clearInterval(this.evalTimer);
      this.evalTimer = null;
    }
  }

  addRule(rule: PolicyRule): void {
    this.rules.set(rule.id, rule);
    this.emit('rule:added', rule);
  }

  removeRule(id: string): boolean {
    const removed = this.rules.delete(id);
    if (removed) this.emit('rule:removed', id);
    return removed;
  }

  getRule(id: string): PolicyRule | undefined {
    return this.rules.get(id);
  }

  getRules(): PolicyRule[] {
    return Array.from(this.rules.values());
  }

  enableRule(id: string): boolean {
    const rule = this.rules.get(id);
    if (!rule) return false;
    rule.enabled = true;
    return true;
  }

  disableRule(id: string): boolean {
    const rule = this.rules.get(id);
    if (!rule) return false;
    rule.enabled = false;
    return true;
  }

  getEvaluationHistory(limit = 50): PolicyEvaluation[] {
    return this.evaluationHistory.slice(-limit).reverse();
  }

  async evaluate(): Promise<PolicyEvaluation[]> {
    if (!this.metricsStore) {
      console.warn('[PolicyEngine] evaluate() called with no metricsStore attached - returning empty results');
      return [];
    }

    const results: PolicyEvaluation[] = [];
    const now = Date.now();

    this.rules.forEach((rule) => {
      if (!rule.enabled) return;

      const lastTrigger = this.lastTriggered.get(rule.id) ?? 0;
      if (now - lastTrigger < rule.cooldownMs) return;

      const seriesResults = this.metricsStore?.query({ name: rule.condition.metric });
      if (!seriesResults || seriesResults.length === 0 || seriesResults[0].points.length === 0) return;

      const series = seriesResults[0];
      const windowStart = now - rule.condition.durationMs;
      const windowPoints = series.points.filter((p: { timestamp: number }) => p.timestamp >= windowStart);

      if (windowPoints.length === 0) return;

      const avg = windowPoints.reduce((sum: number, p: { value: number }) => sum + p.value, 0) / windowPoints.length;
      const triggered = this.checkCondition(avg, rule.condition);

      const evaluation: PolicyEvaluation = {
        ruleId: rule.id,
        triggered,
        currentValue: avg,
        threshold: rule.condition.threshold,
        timestamp: now,
      };

      results.push(evaluation);
      this.recordEvaluation(evaluation);

      if (triggered) {
        this.lastTriggered.set(rule.id, now);
        this.emit('policy:triggered', { rule, evaluation });
      }
    });

    return results;
  }

  private checkCondition(value: number, condition: PolicyCondition): boolean {
    switch (condition.operator) {
      case 'gt': return value > condition.threshold;
      case 'lt': return value < condition.threshold;
      case 'gte': return value >= condition.threshold;
      case 'lte': return value <= condition.threshold;
      case 'eq': return value === condition.threshold;
    }
  }

  private recordEvaluation(evaluation: PolicyEvaluation): void {
    this.evaluationHistory.push(evaluation);
    if (this.evaluationHistory.length > this.maxHistory) {
      this.evaluationHistory.shift();
    }
  }
}
