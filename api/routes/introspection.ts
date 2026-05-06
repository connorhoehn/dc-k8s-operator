import { ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

export function registerIntrospectionRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/introspection', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const membership = ctx.node.getMembership();
    const memberCount = membership.size;
    let aliveCount = 0;
    let suspectCount = 0;
    let deadCount = 0;

    membership.forEach((entry) => {
      switch (entry.status) {
        case 'ALIVE': aliveCount++; break;
        case 'SUSPECT': suspectCount++; break;
        case 'DEAD': deadCount++; break;
      }
    });

    const healthRatio = memberCount > 0 ? aliveCount / memberCount : 0;

    sendJson(res, 200, {
      cluster: {
        totalNodes: memberCount,
        aliveNodes: aliveCount,
        suspectNodes: suspectCount,
        deadNodes: deadCount,
        healthRatio,
        isHealthy: healthRatio >= 0.8,
      },
      timestamp: Date.now(),
    });
  });

  ctx.router.get('/api/introspection/performance', (_req, res: ServerResponse, _params: RouteParams) => {
    sendJson(res, 410, { error: 'Rate computation removed. Use Prometheus rate() on dc_* metrics instead.', timestamp: Date.now() });
  });
}
