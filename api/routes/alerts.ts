import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { AlertHistory, AlertSeverity, AlertCategory } from '../../metrics/AlertHistory';

export function registerAlertRoutes(ctx: ControlPlaneContext, alertHistory: AlertHistory): void {
  ctx.router.get('/api/alerts', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const severity = params.query['severity'] as AlertSeverity | undefined;
    const category = params.query['category'] as AlertCategory | undefined;
    const acknowledged = params.query['acknowledged'] !== undefined
      ? params.query['acknowledged'] === 'true'
      : undefined;
    const since = params.query['since'] ? parseInt(params.query['since'], 10) : undefined;
    const limit = params.query['limit'] ? parseInt(params.query['limit'], 10) : 50;

    const alerts = alertHistory.getAll({ severity, category, acknowledged, since, limit });
    sendJson(res, 200, {
      alerts,
      total: alertHistory.count,
      active: alertHistory.activeCount,
    });
  });

  ctx.router.get('/api/alerts/active', (_req: IncomingMessage, res: ServerResponse) => {
    const alerts = alertHistory.getActive();
    sendJson(res, 200, { alerts, total: alerts.length });
  });

  ctx.router.post('/api/alerts/:id/ack', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = params.segments[0];
    let by: string | undefined;

    try {
      const body = await readBody(req);
      if (body) {
        const parsed = JSON.parse(body);
        by = parsed.by;
      }
    } catch {
      // No body is fine
    }

    const success = alertHistory.acknowledge(id, by);
    if (!success) {
      const alert = alertHistory.getById(id);
      if (!alert) {
        sendJson(res, 404, { error: `Alert ${id} not found` });
      } else {
        sendJson(res, 409, { error: 'Alert already acknowledged' });
      }
      return;
    }

    sendJson(res, 200, { acknowledged: true, id });
  });
}
