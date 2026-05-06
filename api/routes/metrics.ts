import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

export function registerMetricsRoutes(ctx: ControlPlaneContext): void {
  const gone = (res: ServerResponse, msg: string) =>
    sendJson(res, 410, { error: msg, timestamp: Date.now() });

  ctx.router.get('/api/metrics', (_req: IncomingMessage, res: ServerResponse, _params: RouteParams) =>
    gone(res, 'In-process metrics removed. Use Prometheus /metrics endpoint instead.'));

  ctx.router.get('/api/metrics/names', (_req: IncomingMessage, res: ServerResponse) =>
    gone(res, 'In-process metrics removed. Use Prometheus /metrics endpoint instead.'));

  ctx.router.get('/api/metrics/series', (_req: IncomingMessage, res: ServerResponse, _params: RouteParams) =>
    gone(res, 'In-process metrics removed. Use Prometheus /metrics endpoint instead.'));

  ctx.router.get('/api/metrics/top', (_req: IncomingMessage, res: ServerResponse, _params: RouteParams) =>
    gone(res, 'In-process metrics removed. Use Prometheus topk() instead.'));

  ctx.router.get('/api/metrics/:name', (_req: IncomingMessage, res: ServerResponse, _params: RouteParams) =>
    gone(res, 'In-process metrics removed. Use Prometheus /metrics endpoint instead.'));
}
