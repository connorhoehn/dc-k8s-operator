import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { RebalanceController } from '../../operations/RebalanceController';
import { ScalingController } from '../../operations/ScalingController';
import { authMiddleware } from '../middleware/auth';
import { validateIntRange, validateRequiredFields } from '../validation';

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
    const limitValidation = validateIntRange(params.query['limit'], 'limit', 1, 500, 50);
    if (!limitValidation.valid) {
      sendJson(res, 400, { error: limitValidation.error });
      return;
    }
    sendJson(res, 200, { events: rebalanceCtrl.getRecentEvents(limitValidation.value) });
  });

  ctx.router.get('/api/operations/scaling', async (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const horizon = params.query['horizon'] ?? '1hour';
    if (horizon !== '1hour' && horizon !== '6hours' && horizon !== '24hours') {
      sendJson(res, 400, { error: 'horizon must be one of: 1hour, 6hours, 24hours' });
      return;
    }
    const recommendation = await scalingCtrl.getRecommendation(horizon);
    sendJson(res, 200, recommendation);
  });

  ctx.router.post('/api/operations/scaling/intent', async (req: IncomingMessage, res: ServerResponse) => {
    if (!authMiddleware(ctx.tokenManager, req, res, 'admin')) return;
    try {
      const body = await readBody(req);
      const intent = JSON.parse(body);

      const errors = validateRequiredFields(intent, ['action', 'count']);
      if (errors.length > 0) {
        sendJson(res, 400, { error: errors[0].error });
        return;
      }

      if (intent.action !== 'scale-up' && intent.action !== 'scale-down') {
        sendJson(res, 400, { error: 'action must be "scale-up" or "scale-down"' });
        return;
      }

      if (typeof intent.count !== 'number' || intent.count < 1) {
        sendJson(res, 400, { error: 'count must be a positive number' });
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
