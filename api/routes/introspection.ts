import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

// MetricsTimeSeriesStore and MetricsAggregator removed in k8s-cleanup wave.
// Node introspection is now available via ClusterMember CR status conditions.
const GONE = { error: 'Introspection API removed. Use kubectl get clustermembers -n dcore-system.' };

export function registerIntrospectionRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/introspection', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/introspection/metrics', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });
}
