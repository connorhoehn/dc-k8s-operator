export type AlertSeverity = 'info' | 'warning' | 'error' | 'critical';
export type AlertCategory = 'performance' | 'capacity' | 'health' | 'security' | 'topology';

export interface Alert {
  id: string;
  severity: AlertSeverity;
  category: AlertCategory;
  message: string;
  timestamp: number;
  acknowledged: boolean;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  metadata?: Record<string, unknown>;
}

/**
 * @deprecated Superseded by K8s Events (EventRecorder) + Alertmanager.
 * Use EventRecorder for in-cluster alert history and Alertmanager for routing. Will be removed in a future release.
 */
export class AlertHistory {
  private readonly alerts: Alert[] = [];
  private readonly maxAlerts: number;
  private nextId = 1;

  constructor(maxAlerts = 1000) {
    console.warn(
      '[AlertHistory] DEPRECATED: AlertHistory is superseded by K8s Events + Alertmanager. ' +
      'Will be removed in a future release.',
    );
    this.maxAlerts = maxAlerts;
  }

  add(
    severity: AlertSeverity,
    category: AlertCategory,
    message: string,
    metadata?: Record<string, unknown>,
  ): Alert {
    const alert: Alert = {
      id: String(this.nextId++),
      severity,
      category,
      message,
      timestamp: Date.now(),
      acknowledged: false,
      metadata,
    };

    this.alerts.push(alert);

    if (this.alerts.length > this.maxAlerts) {
      this.alerts.shift();
    }

    return alert;
  }

  acknowledge(id: string, by?: string): boolean {
    const alert = this.alerts.find((a) => a.id === id);
    if (!alert || alert.acknowledged) return false;

    alert.acknowledged = true;
    alert.acknowledgedAt = Date.now();
    alert.acknowledgedBy = by;
    return true;
  }

  getAll(options?: {
    severity?: AlertSeverity;
    category?: AlertCategory;
    acknowledged?: boolean;
    since?: number;
    limit?: number;
  }): Alert[] {
    let results = this.alerts;

    if (options?.severity) {
      results = results.filter((a) => a.severity === options.severity);
    }
    if (options?.category) {
      results = results.filter((a) => a.category === options.category);
    }
    if (options?.acknowledged !== undefined) {
      results = results.filter((a) => a.acknowledged === options.acknowledged);
    }
    if (options?.since) {
      const since = options.since;
      results = results.filter((a) => a.timestamp >= since);
    }

    // Return newest first
    results = [...results].reverse();

    if (options?.limit) {
      results = results.slice(0, options.limit);
    }

    return results;
  }

  getActive(): Alert[] {
    return this.getAll({ acknowledged: false });
  }

  getById(id: string): Alert | undefined {
    return this.alerts.find((a) => a.id === id);
  }

  get count(): number {
    return this.alerts.length;
  }

  get activeCount(): number {
    return this.alerts.filter((a) => !a.acknowledged).length;
  }

  clear(): void {
    this.alerts.length = 0;
  }
}
