import { EventEmitter } from 'events';

export interface RebalanceEvent {
  type: 'triggered' | 'completed' | 'ownership-gained' | 'ownership-lost';
  reason?: string;
  resourceId?: string;
  previousOwnerId?: string;
  newOwnerId?: string;
  timestamp: number;
}

export interface RebalanceStatus {
  available: boolean;
  lastTriggerTime: number | null;
  lastTriggerReason: string | null;
  recentEvents: RebalanceEvent[];
}

export class RebalanceController extends EventEmitter {
  private rebalanceManager: { rebalanceNow(reason?: string): void } | null = null;
  private lastTriggerTime: number | null = null;
  private lastTriggerReason: string | null = null;
  private readonly recentEvents: RebalanceEvent[] = [];
  private readonly maxEvents = 100;

  attach(rebalanceManager: { rebalanceNow(reason?: string): void; on(event: string, handler: (...args: unknown[]) => void): void }): void {
    this.rebalanceManager = rebalanceManager;

    rebalanceManager.on('rebalance:triggered', (...args: unknown[]) => {
      const event: RebalanceEvent = {
        type: 'triggered',
        reason: (args[0] as { reason?: string })?.reason,
        timestamp: Date.now(),
      };
      this.recordEvent(event);
    });

    rebalanceManager.on('ownership:gained', (...args: unknown[]) => {
      const detail = args[0] as { resourceId?: string; previousOwnerId?: string; newOwnerId?: string } | undefined;
      const event: RebalanceEvent = {
        type: 'ownership-gained',
        resourceId: detail?.resourceId,
        previousOwnerId: detail?.previousOwnerId,
        newOwnerId: detail?.newOwnerId,
        timestamp: Date.now(),
      };
      this.recordEvent(event);
    });

    rebalanceManager.on('ownership:lost', (...args: unknown[]) => {
      const detail = args[0] as { resourceId?: string; previousOwnerId?: string; newOwnerId?: string } | undefined;
      const event: RebalanceEvent = {
        type: 'ownership-lost',
        resourceId: detail?.resourceId,
        previousOwnerId: detail?.previousOwnerId,
        newOwnerId: detail?.newOwnerId,
        timestamp: Date.now(),
      };
      this.recordEvent(event);
    });
  }

  isAttached(): boolean {
    return this.rebalanceManager !== null;
  }

  triggerRebalance(reason = 'manual'): { success: boolean; error?: string } {
    if (!this.rebalanceManager) return { success: false, error: 'RebalanceManager not attached' };

    this.rebalanceManager.rebalanceNow(reason);
    this.lastTriggerTime = Date.now();
    this.lastTriggerReason = reason;
    return { success: true };
  }

  getStatus(): RebalanceStatus {
    return {
      available: this.rebalanceManager !== null,
      lastTriggerTime: this.lastTriggerTime,
      lastTriggerReason: this.lastTriggerReason,
      recentEvents: [...this.recentEvents].reverse(),
    };
  }

  getRecentEvents(limit = 50): RebalanceEvent[] {
    return [...this.recentEvents].reverse().slice(0, limit);
  }

  private recordEvent(event: RebalanceEvent): void {
    this.recentEvents.push(event);
    if (this.recentEvents.length > this.maxEvents) {
      this.recentEvents.shift();
    }
    this.emit('event', event);
  }
}
