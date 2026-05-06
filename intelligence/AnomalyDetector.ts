import { EventEmitter } from 'events';

export interface Anomaly {
  metric: string;
  value: number;
  mean: number;
  stdDev: number;
  zScore: number;
  severity: 'low' | 'medium' | 'high';
  timestamp: number;
}

export interface AnomalyDetectorConfig {
  zScoreThreshold?: number;
  minDataPoints?: number;
  checkIntervalMs?: number;
  metrics?: string[];
}

export class AnomalyDetector extends EventEmitter {
  private readonly config: Required<AnomalyDetectorConfig>;
  private readonly anomalies: Anomaly[] = [];
  private readonly maxAnomalies = 500;
  private checkTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config?: AnomalyDetectorConfig) {
    super();
    this.config = {
      zScoreThreshold: config?.zScoreThreshold ?? 3.0,
      minDataPoints: config?.minDataPoints ?? 10,
      checkIntervalMs: config?.checkIntervalMs ?? 30_000,
      metrics: config?.metrics ?? [],
    };
  }

  start(): void {
    if (this.checkTimer) return;
    this.checkTimer = setInterval(() => this.check(), this.config.checkIntervalMs);
  }

  stop(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
  }

  getAnomalies(limit = 50): Anomaly[] {
    return this.anomalies.slice(-limit).reverse();
  }

  getActiveAnomalies(windowMs = 300_000): Anomaly[] {
    const cutoff = Date.now() - windowMs;
    return this.anomalies.filter((a) => a.timestamp >= cutoff).reverse();
  }

  check(): Anomaly[] {
    // MetricsTimeSeriesStore removed. Anomaly detection now uses Prometheus alerting rules.
    return [];
  }

  private recordAnomaly(anomaly: Anomaly): void {
    this.anomalies.push(anomaly);
    if (this.anomalies.length > this.maxAnomalies) {
      this.anomalies.shift();
    }
  }
}
