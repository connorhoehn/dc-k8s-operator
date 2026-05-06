import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

// MetricsTimeSeriesStore and MetricsAggregator removed in k8s-cleanup wave.
// Consume metrics via Prometheus /metrics endpoint and PromQL recording rules.
// See docs/observability/migration-from-custom.md for the full mapping.
const GONE = { error: 'Custom metrics API removed. Query Prometheus via PromQL or scrape /metrics.' };

export function registerMetricsRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/metrics', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/metrics/names', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/metrics/:name', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });
}
