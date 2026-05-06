import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

// AlertPipeline + WebhookSender removed in k8s-cleanup wave.
// Use Alertmanager routes + receivers instead. See docs/decisions/anomaly-detector-kill.md.
const GONE = { error: 'AlertPipeline removed. Configure Alertmanager routes + receivers via PrometheusRule CR.' };

export function registerAlertingRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/alerting/rules', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.post('/api/alerting/rules', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.delete('/api/alerting/rules/:id', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/alerting/events', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/anomalies', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, { error: 'AnomalyDetector removed. Use PrometheusRule CR with stddev_over_time.' });
  });

  ctx.router.get('/api/anomalies/active', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, { error: 'AnomalyDetector removed. Use PrometheusRule CR with stddev_over_time.' });
  });
}
