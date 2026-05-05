import { ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

export function registerClusterRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/cluster', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const dashboard = ctx.observability?.getDashboard() ?? null;
    sendJson(res, 200, {
      dashboard,
      timestamp: Date.now(),
    });
  });

  ctx.router.get('/api/cluster/scaling', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const analysis = ctx.observability?.getScalingAnalysis('1hour') ?? null;
    sendJson(res, 200, { analysis, timestamp: Date.now() });
  });
}
