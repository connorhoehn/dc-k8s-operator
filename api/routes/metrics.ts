import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { MetricsTimeSeriesStore } from '../../metrics/MetricsTimeSeriesStore';
import { MetricsAggregator } from '../../metrics/MetricsAggregator';

export function registerMetricsRoutes(
  ctx: ControlPlaneContext,
  store: MetricsTimeSeriesStore,
  aggregator: MetricsAggregator,
): void {
  ctx.router.get('/api/metrics', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const windowMs = params.query['window'] ? parseInt(params.query['window'], 10) : undefined;
    const rollups = aggregator.rollupAll(windowMs);
    const summary = aggregator.getClusterSummary();

    sendJson(res, 200, { summary, rollups, timestamp: Date.now() });
  });

  ctx.router.get('/api/metrics/names', (_req: IncomingMessage, res: ServerResponse) => {
    const names = store.getNames();
    sendJson(res, 200, { names, total: names.length });
  });

  ctx.router.get('/api/metrics/series', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const name = params.query['name'];
    const since = params.query['since'] ? parseInt(params.query['since'], 10) : undefined;
    const until = params.query['until'] ? parseInt(params.query['until'], 10) : undefined;
    const limit = params.query['limit'] ? parseInt(params.query['limit'], 10) : undefined;

    const series = store.query({ name: name || undefined, since, until, limit });
    sendJson(res, 200, { series, total: series.length, timestamp: Date.now() });
  });

  ctx.router.get('/api/metrics/top', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const n = params.query['n'] ? parseInt(params.query['n'], 10) : 10;
    const sortBy = params.query['sort'] === 'rate' ? 'rate' : 'value';
    const top = aggregator.getTopMetrics(n, sortBy);
    sendJson(res, 200, { metrics: top, timestamp: Date.now() });
  });

  ctx.router.get('/api/metrics/:name', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const metricName = decodeURIComponent(params.segments[0]);
    const windowMs = params.query['window'] ? parseInt(params.query['window'], 10) : undefined;

    const rollup = aggregator.rollup(metricName, windowMs);
    if (!rollup) {
      sendJson(res, 404, { error: `Metric ${metricName} not found` });
      return;
    }

    const series = store.query({ name: metricName });
    sendJson(res, 200, { rollup, series, timestamp: Date.now() });
  });
}
