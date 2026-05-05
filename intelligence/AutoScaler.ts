import { EventEmitter } from 'events';
import { PolicyEngine, PolicyRule, PolicyAction } from './PolicyEngine';
import { ScalingController, ScalingIntent } from '../operations/ScalingController';
import { ConsumerRegistry } from '../consumers/ConsumerRegistry';

export interface AutoScaleEvent {
  type: 'scale-up' | 'scale-down';
  ruleId: string;
  consumer?: string;
  count: number;
  timestamp: number;
  applied: boolean;
  reason: string;
}

export interface AutoScalerConfig {
  enabled?: boolean;
  dryRun?: boolean;
  maxScaleUpPerCycle?: number;
  maxScaleDownPerCycle?: number;
}

export class AutoScaler extends EventEmitter {
  private readonly config: Required<AutoScalerConfig>;
  private readonly events: AutoScaleEvent[] = [];
  private readonly maxEvents = 200;
  private policyEngine: PolicyEngine | null = null;
  private scalingController: ScalingController | null = null;
  private consumerRegistry: ConsumerRegistry | null = null;
  private _running = false;

  constructor(config?: AutoScalerConfig) {
    super();
    this.config = {
      enabled: config?.enabled ?? false,
      dryRun: config?.dryRun ?? true,
      maxScaleUpPerCycle: config?.maxScaleUpPerCycle ?? 5,
      maxScaleDownPerCycle: config?.maxScaleDownPerCycle ?? 2,
    };
  }

  attach(deps: {
    policyEngine: PolicyEngine;
    scalingController: ScalingController;
    consumerRegistry: ConsumerRegistry;
  }): void {
    this.policyEngine = deps.policyEngine;
    this.scalingController = deps.scalingController;
    this.consumerRegistry = deps.consumerRegistry;

    deps.policyEngine.on('policy:triggered', ({ rule, evaluation }) => {
      if (this._running && this.config.enabled) {
        this.handleTriggeredPolicy(rule, evaluation);
      }
    });
  }

  start(): void {
    this._running = true;
    this.emit('started');
  }

  stop(): void {
    this._running = false;
    this.emit('stopped');
  }

  isRunning(): boolean {
    return this._running;
  }

  setEnabled(enabled: boolean): void {
    this.config.enabled = enabled;
  }

  setDryRun(dryRun: boolean): void {
    this.config.dryRun = dryRun;
  }

  getConfig(): Required<AutoScalerConfig> {
    return { ...this.config };
  }

  getEvents(limit = 50): AutoScaleEvent[] {
    return this.events.slice(-limit).reverse();
  }

  private handleTriggeredPolicy(rule: PolicyRule, _evaluation: unknown): void {
    const action = rule.action;
    if (action.type !== 'scale-up' && action.type !== 'scale-down') return;

    const count = this.clampCount(action);
    const consumer = action.params.consumer as string | undefined;

    const event: AutoScaleEvent = {
      type: action.type,
      ruleId: rule.id,
      consumer,
      count,
      timestamp: Date.now(),
      applied: !this.config.dryRun,
      reason: `Policy "${rule.name}" triggered`,
    };

    this.recordEvent(event);
    this.emit('autoscale', event);

    if (!this.config.dryRun) {
      this.applyScaling(action, count);
    }
  }

  private applyScaling(action: PolicyAction, count: number): void {
    if (!this.scalingController) return;

    const intent: ScalingIntent = {
      action: action.type as 'scale-up' | 'scale-down',
      count,
      targetNodes: action.params.targetNodes as string[] | undefined,
    };

    this.scalingController.recordIntent(intent);
  }

  private clampCount(action: PolicyAction): number {
    const raw = (action.params.count as number) || 1;
    if (action.type === 'scale-up') {
      return Math.min(raw, this.config.maxScaleUpPerCycle);
    }
    return Math.min(raw, this.config.maxScaleDownPerCycle);
  }

  private recordEvent(event: AutoScaleEvent): void {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.shift();
    }
  }
}
