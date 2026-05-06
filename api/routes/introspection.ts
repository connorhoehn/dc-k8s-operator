import { ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { MetricsTimeSeriesStore } from '../../metrics/MetricsTimeSeriesStore';

export function registerIntrospectionRoutes(
  ctx: ControlPlaneContext,
  store: MetricsTimeSeriesStore,
): void {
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
      metrics: {
        seriesCount: store.seriesCount,
        names: store.getNames().length,
      },
      timestamp: Date.now(),
    });
  });

  ctx.router.get('/api/introspection/performance', (_req, res: ServerResponse, _params: RouteParams) => {
    // Rate computation via MetricsAggregator removed — use Prometheus rate() function instead.
    sendJson(res, 410, { error: 'Rate computation removed. Use Prometheus rate() on dc_* metrics instead.', timestamp: Date.now() });
  });
}
