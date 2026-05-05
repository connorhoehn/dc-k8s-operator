import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { ChaosController } from '../../operations/ChaosController';

export function registerChaosRoutes(ctx: ControlPlaneContext, chaosCtrl: ChaosController): void {
  ctx.router.get('/api/chaos/status', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, chaosCtrl.getStatus());
  });

  ctx.router.post('/api/chaos/arm', (_req: IncomingMessage, res: ServerResponse) => {
    chaosCtrl.arm();
    sendJson(res, 200, { armed: true });
  });

  ctx.router.post('/api/chaos/disarm', (_req: IncomingMessage, res: ServerResponse) => {
    chaosCtrl.disarm();
    sendJson(res, 200, { armed: false });
  });

  ctx.router.post('/api/chaos/inject', async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readBody(req);
      const request = JSON.parse(body);

      if (!request.type) {
        sendJson(res, 400, { error: 'Missing required field: type' });
        return;
      }

      const result = await chaosCtrl.inject({
        type: request.type,
        params: request.params ?? {},
      });

      sendJson(res, result.success ? 200 : 400, result);
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
  });

  ctx.router.post('/api/chaos/stop/:type', async (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const type = params.segments[0];
    const result = await chaosCtrl.stopScenario(type);
    sendJson(res, 200, result);
  });

  ctx.router.post('/api/chaos/stop-all', async (_req: IncomingMessage, res: ServerResponse) => {
    const result = await chaosCtrl.stopAll();
    sendJson(res, 200, result);
  });
}
