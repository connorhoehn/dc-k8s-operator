import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { MetricsTimeSeriesStore } from '../../metrics/MetricsTimeSeriesStore';

export function registerMetricsRoutes(
  ctx: ControlPlaneContext,
  store: MetricsTimeSeriesStore,
): void {
  ctx.router.get('/api/metrics', (_req: IncomingMessage, res: ServerResponse, _params: RouteParams) => {
    // MetricsAggregator removed — use Prometheus recording rules for rollup aggregation.
    sendJson(res, 410, { error: 'Aggregated rollup removed. Use Prometheus /metrics endpoint instead.', timestamp: Date.now() });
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

  ctx.router.get('/api/metrics/top', (_req: IncomingMessage, res: ServerResponse, _params: RouteParams) => {
    sendJson(res, 410, { error: 'Top-N rollup removed. Use Prometheus topk() instead.', timestamp: Date.now() });
  });

  ctx.router.get('/api/metrics/:name', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const metricName = decodeURIComponent(params.segments[0]);

    const series = store.query({ name: metricName });
    if (!series.length) {
      sendJson(res, 404, { error: `Metric ${metricName} not found` });
      return;
    }

    sendJson(res, 200, { series, timestamp: Date.now() });
  });
}
