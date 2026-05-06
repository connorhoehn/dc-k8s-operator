import { ObservabilityManager, ClusterScalingAnalysis } from '../../cluster/observability/ObservabilityManager';

export interface ScalingRecommendation {
  action: 'scale-up' | 'scale-down' | 'no-change';
  addNodes: number;
  removeNodes: string[];
  urgency: 'low' | 'medium' | 'high' | 'critical';
  reasoning: string[];
  timestamp: number;
}

export interface ScalingIntent {
  action: 'scale-up' | 'scale-down';
  count: number;
  targetNodes?: string[];
}

let _scaleWarnOnce = false;

/**
 * @deprecated Superseded by the ScalingPolicy CRD + HPA integration.
 * Create a ScalingPolicy CR and let the operator reconcile replica counts. Will be removed in a future release.
 */
export class ScalingController {
  private observability: ObservabilityManager | null = null;
  private readonly intentHistory: Array<{ intent: ScalingIntent; timestamp: number; applied: boolean }> = [];

  constructor() {
    if (!_scaleWarnOnce) {
      _scaleWarnOnce = true;
      console.warn(
        '[ScalingController] DEPRECATED: ScalingController is superseded by the ScalingPolicy CRD. ' +
        'Will be removed in a future release.',
      );
    }
  }

  attach(observability: ObservabilityManager): void {
    this.observability = observability;
  }

  isAttached(): boolean {
    return this.observability !== null;
  }

  async getRecommendation(timeHorizon: '1hour' | '6hours' | '24hours' = '1hour'): Promise<ScalingRecommendation> {
    if (!this.observability) {
      return {
        action: 'no-change',
        addNodes: 0,
        removeNodes: [],
        urgency: 'low',
        reasoning: ['ObservabilityManager not attached'],
        timestamp: Date.now(),
      };
    }

    const analysis: ClusterScalingAnalysis = await this.observability.getScalingAnalysis(timeHorizon);
    const rec = analysis.recommendations;

    let action: ScalingRecommendation['action'] = 'no-change';
    if (rec.scaleUp) action = 'scale-up';
    else if (rec.scaleDown) action = 'scale-down';

    const reasoning: string[] = [];
    if (analysis.currentState.currentUtilization > 0.8) {
      reasoning.push(`Current utilization at ${(analysis.currentState.currentUtilization * 100).toFixed(0)}%`);
    }
    if (analysis.currentState.bottlenecks.length > 0) {
      reasoning.push(`Bottlenecks: ${analysis.currentState.bottlenecks.join(', ')}`);
    }
    if (rec.addNodes > 0) {
      reasoning.push(`Recommendation to add ${rec.addNodes} node(s)`);
    }
    if (rec.removeNodes.length > 0) {
      reasoning.push(`Recommendation to remove ${rec.removeNodes.length} node(s)`);
    }
    if (reasoning.length === 0) {
      reasoning.push('Cluster within normal parameters');
    }

    return {
      action,
      addNodes: rec.addNodes,
      removeNodes: rec.removeNodes,
      urgency: rec.urgency,
      reasoning,
      timestamp: Date.now(),
    };
  }

  recordIntent(intent: ScalingIntent): number {
    this.intentHistory.push({ intent, timestamp: Date.now(), applied: false });
    if (this.intentHistory.length > 100) {
      this.intentHistory.shift();
    }
    return this.intentHistory.length - 1;
  }

  markApplied(index: number): void {
    if (index >= 0 && index < this.intentHistory.length) {
      this.intentHistory[index].applied = true;
    }
  }

  getIntentHistory(): Array<{ intent: ScalingIntent; timestamp: number; applied: boolean }> {
    return [...this.intentHistory].reverse();
  }
}
