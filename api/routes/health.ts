import { ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

export function registerHealthRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/health', (_req, res: ServerResponse) => {
    const running = ctx.node?.isRunning() ?? false;
    sendJson(res, running ? 200 : 503, {
      status: running ? 'healthy' : 'starting',
      timestamp: Date.now(),
      uptime: process.uptime(),
      version: ctx.version,
    });
  });
}
