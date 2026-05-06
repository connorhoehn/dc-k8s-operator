import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

// AlertHistory removed in k8s-cleanup wave.
// Use K8s Events (EventRecorder) + Alertmanager for alert history and routing.
const GONE = { error: 'AlertHistory removed. Use kubectl get events -n dcore-system or query Alertmanager /api/v2/alerts.' };

export function registerAlertRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/alerts', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/alerts/active', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.post('/api/alerts/:id/ack', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });
}
