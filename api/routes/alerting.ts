import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { AlertPipeline, AlertRule } from '../../alerting/AlertPipeline';

export function registerAlertingRoutes(
  ctx: ControlPlaneContext,
  alertPipeline: AlertPipeline,
): void {
  ctx.router.get('/api/alerting/rules', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { rules: alertPipeline.getRules(), total: alertPipeline.getRules().length });
  });

  ctx.router.post('/api/alerting/rules', async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readBody(req);
      const rule = JSON.parse(body) as AlertRule;

      if (!rule.id || !rule.name || !rule.routing) {
        sendJson(res, 400, { error: 'Missing required fields: id, name, routing' });
        return;
      }

      alertPipeline.addRule(rule);
      sendJson(res, 201, { created: true, id: rule.id });
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
  });

  ctx.router.delete('/api/alerting/rules/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const removed = alertPipeline.removeRule(id);
    if (!removed) {
      sendJson(res, 404, { error: `Alert rule "${id}" not found` });
      return;
    }
    sendJson(res, 200, { deleted: true, id });
  });

  ctx.router.get('/api/alerting/events', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { events: alertPipeline.getEvents() });
  });

  // /api/anomalies removed — AnomalyDetector was deleted in the k8s-cleanup wave.
  // Use Prometheus stddev_over_time / avg_over_time rules via PrometheusRule CR instead.
  ctx.router.get('/api/anomalies', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, { error: 'AnomalyDetector removed. Use PrometheusRule CR with stddev_over_time.' });
  });

  ctx.router.get('/api/anomalies/active', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, { error: 'AnomalyDetector removed. Use PrometheusRule CR with stddev_over_time.' });
  });
}
