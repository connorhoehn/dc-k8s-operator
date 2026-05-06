import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';
import { MetricsRegistry, RegistrySnapshot, MetricSample } from '../../monitoring/metrics/MetricsRegistry';

/**
 * @deprecated Use Prometheus TSDB instead. R6 ships kube-prometheus-stack as a
 * Helm subchart; query metrics via PromQL rather than in-process polling.
 * See docs/migration/parallel-infra-removal.md for the migration timeline.
 */
export interface TimeSeriesPoint {
  timestamp: number;
  value: number;
}

/**
 * @deprecated Use Prometheus TSDB instead.
 * See docs/migration/parallel-infra-removal.md for the migration timeline.
 */
export interface MetricSeries {
  name: string;
  labels: Record<string, string>;
  type: 'counter' | 'gauge' | 'histogram';
  points: TimeSeriesPoint[];
}

/**
 * @deprecated Use PromQL via the Prometheus HTTP API instead.
 * See docs/migration/parallel-infra-removal.md for the migration timeline.
 */
export interface MetricsQuery {
  name?: string;
  namePattern?: RegExp;
  labels?: Record<string, string>;
  since?: number;
  until?: number;
  limit?: number;
}

/**
 * @deprecated Use Prometheus TSDB directly via the kube-prometheus-stack Helm subchart.
 * This in-process time-series store duplicates what Prometheus provides natively.
 * It will be removed after the R6 Prometheus subchart is verified in production.
 * See docs/migration/parallel-infra-removal.md for the migration timeline.
 */
export class MetricsTimeSeriesStore {
  private readonly series = new Map<string, MetricSeries>();
  private readonly maxPoints: number;
  private readonly pollIntervalMs: number;
  private registry: MetricsRegistry | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: { maxPoints?: number; pollIntervalMs?: number }) {
    warnOnceDeprecated(
      'MetricsTimeSeriesStore',
      'Use Prometheus TSDB via the kube-prometheus-stack subchart instead.',
    );
    this.maxPoints = options?.maxPoints ?? 360;
    this.pollIntervalMs = options?.pollIntervalMs ?? 10_000;
  }

  attach(registry: MetricsRegistry): void {
    this.registry = registry;
  }

  start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.pollTimer.unref();
    this.poll();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  isRunning(): boolean {
    return this.pollTimer !== null;
  }

  poll(): void {
    if (!this.registry) return;

    const snapshot = this.registry.getSnapshot();
    this.ingestSnapshot(snapshot);
  }

  ingestSnapshot(snapshot: RegistrySnapshot): void {
    const ts = snapshot.timestamp;

    for (const sample of snapshot.metrics) {
      const key = this.buildKey(sample);
      let series = this.series.get(key);

      if (!series) {
        series = {
          name: sample.name,
          labels: { ...sample.labels },
          type: sample.type,
          points: [],
        };
        this.series.set(key, series);
      }

      const value = typeof sample.value === 'number'
        ? sample.value
        : sample.value.mean;

      series.points.push({ timestamp: ts, value });

      if (series.points.length > this.maxPoints) {
        series.points.shift();
      }
    }
  }

  query(q: MetricsQuery = {}): MetricSeries[] {
    const results: MetricSeries[] = [];

    this.series.forEach((series) => {
      if (q.name && series.name !== q.name) return;
      if (q.namePattern && !q.namePattern.test(series.name)) return;
      if (q.labels) {
        for (const [k, v] of Object.entries(q.labels)) {
          if (series.labels[k] !== v) return;
        }
      }

      let points = series.points;
      if (q.since || q.until) {
        points = points.filter((p) => {
          if (q.since && p.timestamp < q.since) return false;
          if (q.until && p.timestamp > q.until) return false;
          return true;
        });
      }

      if (q.limit && points.length > q.limit) {
        points = points.slice(points.length - q.limit);
      }

      results.push({ ...series, points });
    });

    return results;
  }

  getLatest(): Map<string, { name: string; labels: Record<string, string>; value: number; timestamp: number }> {
    const latest = new Map<string, { name: string; labels: Record<string, string>; value: number; timestamp: number }>();

    this.series.forEach((series, key) => {
      const last = series.points[series.points.length - 1];
      if (last) {
        latest.set(key, {
          name: series.name,
          labels: series.labels,
          value: last.value,
          timestamp: last.timestamp,
        });
      }
    });

    return latest;
  }

  getNames(): string[] {
    const names = new Set<string>();
    this.series.forEach((series) => names.add(series.name));
    return Array.from(names);
  }

  get seriesCount(): number {
    return this.series.size;
  }

  clear(): void {
    this.series.clear();
  }

  private buildKey(sample: MetricSample): string {
    const labelParts = Object.keys(sample.labels)
      .sort()
      .map((k) => `${k}=${sample.labels[k]}`);
    return `${sample.name}{${labelParts.join(',')}}`;
  }
}
