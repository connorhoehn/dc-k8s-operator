import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { RebalanceController } from '../../operations/RebalanceController';
import { ScalingController } from '../../operations/ScalingController';
import { authMiddleware } from '../middleware/auth';

export function registerOperationsRoutes(
  ctx: ControlPlaneContext,
  rebalanceCtrl: RebalanceController,
  scalingCtrl: ScalingController,
): void {
  ctx.router.post('/api/operations/rebalance', async (req: IncomingMessage, res: ServerResponse) => {
    if (!authMiddleware(ctx.tokenManager, req, res, 'admin')) return;
    let reason = 'manual';
    try {
      const body = await readBody(req);
      if (body) {
        const parsed = JSON.parse(body);
        if (parsed.reason) reason = parsed.reason;
      }
    } catch {
      // Default reason
    }

    const result = rebalanceCtrl.triggerRebalance(reason);
    sendJson(res, result.success ? 200 : 503, result);
  });

  ctx.router.get('/api/operations/rebalance/status', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, rebalanceCtrl.getStatus());
  });

  ctx.router.get('/api/operations/rebalance/events', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const limit = params.query['limit'] ? parseInt(params.query['limit'], 10) : 50;
    sendJson(res, 200, { events: rebalanceCtrl.getRecentEvents(limit) });
  });

  ctx.router.get('/api/operations/scaling', async (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const horizon = (params.query['horizon'] ?? '1hour') as '1hour' | '6hours' | '24hours';
    const recommendation = await scalingCtrl.getRecommendation(horizon);
    sendJson(res, 200, recommendation);
  });

  ctx.router.post('/api/operations/scaling/intent', async (req: IncomingMessage, res: ServerResponse) => {
    if (!authMiddleware(ctx.tokenManager, req, res, 'admin')) return;
    try {
      const body = await readBody(req);
      const intent = JSON.parse(body);
      if (!intent.action || !intent.count) {
        sendJson(res, 400, { error: 'Missing required fields: action, count' });
        return;
      }
      scalingCtrl.recordIntent(intent);
      sendJson(res, 201, { recorded: true, intent });
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
  });

  ctx.router.get('/api/operations/scaling/history', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { history: scalingCtrl.getIntentHistory() });
  });
}
