import { ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { MetricsTimeSeriesStore } from '../../metrics/MetricsTimeSeriesStore';
import { MetricsAggregator } from '../../metrics/MetricsAggregator';

export function registerIntrospectionRoutes(
  ctx: ControlPlaneContext,
  store: MetricsTimeSeriesStore,
  aggregator: MetricsAggregator,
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

  ctx.router.get('/api/introspection/performance', (_req, res: ServerResponse, params: RouteParams) => {
    const windowMs = params.query['window'] ? parseInt(params.query['window'], 10) : 60_000;

    const rates: Record<string, number> = {};
    const names = store.getNames();
    for (const name of names) {
      if (name.includes('count') || name.includes('total')) {
        rates[name] = aggregator.getRate(name, windowMs);
      }
    }

    sendJson(res, 200, { rates, windowMs, timestamp: Date.now() });
  });
}
