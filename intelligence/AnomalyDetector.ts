import { EventEmitter } from 'events';
import { MetricsTimeSeriesStore } from '../metrics/MetricsTimeSeriesStore';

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
  private metricsStore: MetricsTimeSeriesStore | null = null;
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

  attach(metricsStore: MetricsTimeSeriesStore): void {
    this.metricsStore = metricsStore;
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
    if (!this.metricsStore) {
      console.warn('[AnomalyDetector] check() called with no metricsStore attached - returning empty results');
      return [];
    }

    const metricsToCheck = this.config.metrics.length > 0
      ? this.config.metrics
      : this.metricsStore.getNames();

    const detected: Anomaly[] = [];

    for (const metric of metricsToCheck) {
      const results = this.metricsStore.query({ name: metric });
      if (results.length === 0) continue;
      const series = results[0];
      if (series.points.length < this.config.minDataPoints) continue;

      const values = series.points.map((p: { value: number }) => p.value);
      const { mean, stdDev } = this.computeStats(values);

      if (stdDev === 0) continue;

      const latest = values[values.length - 1];
      const zScore = Math.abs((latest - mean) / stdDev);

      if (zScore >= this.config.zScoreThreshold) {
        const anomaly: Anomaly = {
          metric,
          value: latest,
          mean,
          stdDev,
          zScore,
          severity: this.classifySeverity(zScore),
          timestamp: Date.now(),
        };

        detected.push(anomaly);
        this.recordAnomaly(anomaly);
        this.emit('anomaly', anomaly);
      }
    }

    return detected;
  }

  private computeStats(values: number[]): { mean: number; stdDev: number } {
    const n = values.length;
    const mean = values.reduce((s, v) => s + v, 0) / n;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
    return { mean, stdDev: Math.sqrt(variance) };
  }

  private classifySeverity(zScore: number): Anomaly['severity'] {
    if (zScore >= 5) return 'high';
    if (zScore >= 4) return 'medium';
    return 'low';
  }

  private recordAnomaly(anomaly: Anomaly): void {
    this.anomalies.push(anomaly);
    if (this.anomalies.length > this.maxAnomalies) {
      this.anomalies.shift();
    }
  }
}
