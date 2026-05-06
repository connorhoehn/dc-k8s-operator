import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';
import { MetricsTimeSeriesStore, MetricSeries } from './MetricsTimeSeriesStore';

/**
 * @deprecated Use MetricsRegistry.formatPrometheus() with a Prometheus TSDB instead.
 * This type will be removed after the R6 Prometheus subchart ships.
 * See docs/migration/parallel-infra-removal.md for the timeline.
 */
export interface NodeMetricsSummary {
  nodeId: string;
  metrics: Record<string, number>;
  timestamp: number;
}

/**
 * @deprecated Use MetricsRegistry.formatPrometheus() with a Prometheus TSDB instead.
 * See docs/migration/parallel-infra-removal.md for the timeline.
 */
export interface ClusterMetricsSummary {
  totalMetrics: number;
  counters: number;
  gauges: number;
  histograms: number;
  nodes: NodeMetricsSummary[];
  timestamp: number;
}

/**
 * @deprecated Use Prometheus recording rules for rollup aggregation instead.
 * See docs/migration/parallel-infra-removal.md for the timeline.
 */
export interface MetricRollup {
  name: string;
  min: number;
  max: number;
  avg: number;
  sum: number;
  count: number;
  latest: number;
}

/**
 * @deprecated Use MetricsRegistry.formatPrometheus() + Prometheus recording rules instead.
 * MetricsAggregator is an in-process rollup layer that duplicates what Prometheus provides
 * natively. It will be removed after the R6 Prometheus subchart ships.
 * See docs/migration/parallel-infra-removal.md for the timeline.
 */
export class MetricsAggregator {
  private readonly store: MetricsTimeSeriesStore;

  constructor(store: MetricsTimeSeriesStore) {
    warnOnceDeprecated(
      'MetricsAggregator',
      'Use MetricsRegistry.formatPrometheus() + Prometheus recording rules instead.',
    );
    this.store = store;
  }

  getClusterSummary(): ClusterMetricsSummary {
    const series = this.store.query();
    const nodeMetrics = new Map<string, Record<string, number>>();

    let counters = 0;
    let gauges = 0;
    let histograms = 0;

    for (const s of series) {
      switch (s.type) {
        case 'counter': counters++; break;
        case 'gauge': gauges++; break;
        case 'histogram': histograms++; break;
      }

      const nodeId = s.labels['node'] ?? s.labels['nodeId'] ?? 'unknown';
      if (!nodeMetrics.has(nodeId)) {
        nodeMetrics.set(nodeId, {});
      }
      const last = s.points[s.points.length - 1];
      const metricsMap = nodeMetrics.get(nodeId);
      if (last && metricsMap) {
        metricsMap[s.name] = last.value;
      }
    }

    const nodes: NodeMetricsSummary[] = [];
    nodeMetrics.forEach((metrics, nodeId) => {
      nodes.push({ nodeId, metrics, timestamp: Date.now() });
    });

    return {
      totalMetrics: series.length,
      counters,
      gauges,
      histograms,
      nodes,
      timestamp: Date.now(),
    };
  }

  rollup(metricName: string, windowMs?: number): MetricRollup | null {
    const now = Date.now();
    const since = windowMs ? now - windowMs : undefined;

    const series = this.store.query({ name: metricName, since });
    if (series.length === 0) return null;

    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let count = 0;
    let latest = 0;

    for (const s of series) {
      for (const p of s.points) {
        if (p.value < min) min = p.value;
        if (p.value > max) max = p.value;
        sum += p.value;
        count++;
        latest = p.value;
      }
    }

    if (count === 0) return null;

    return {
      name: metricName,
      min: min === Infinity ? 0 : min,
      max: max === -Infinity ? 0 : max,
      avg: sum / count,
      sum,
      count,
      latest,
    };
  }

  rollupAll(windowMs?: number): MetricRollup[] {
    const names = this.store.getNames();
    const rollups: MetricRollup[] = [];

    for (const name of names) {
      const r = this.rollup(name, windowMs);
      if (r) rollups.push(r);
    }

    return rollups;
  }

  getRate(metricName: string, windowMs = 60_000): number {
    const now = Date.now();
    const series = this.store.query({ name: metricName, since: now - windowMs });

    let totalDelta = 0;
    for (const s of series) {
      if (s.points.length < 2) continue;
      const first = s.points[0];
      const last = s.points[s.points.length - 1];
      totalDelta += last.value - first.value;
    }

    return totalDelta / (windowMs / 1000);
  }

  getTopMetrics(n = 10, sortBy: 'value' | 'rate' = 'value'): MetricSeries[] {
    const series = this.store.query();

    if (sortBy === 'value') {
      return series
        .filter((s) => s.points.length > 0)
        .sort((a, b) => {
          const aLast = a.points[a.points.length - 1]?.value ?? 0;
          const bLast = b.points[b.points.length - 1]?.value ?? 0;
          return bLast - aLast;
        })
        .slice(0, n);
    }

    return series
      .filter((s) => s.points.length >= 2)
      .sort((a, b) => {
        const aRate = (a.points[a.points.length - 1]?.value ?? 0) - (a.points[0]?.value ?? 0);
        const bRate = (b.points[b.points.length - 1]?.value ?? 0) - (b.points[0]?.value ?? 0);
        return bRate - aRate;
      })
      .slice(0, n);
  }
}
