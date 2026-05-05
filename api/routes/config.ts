import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { ConfigController } from '../../operations/ConfigController';
import { authMiddleware } from '../middleware/auth';

export function registerConfigRoutes(ctx: ControlPlaneContext, configCtrl: ConfigController): void {
  ctx.router.get('/api/config', (_req: IncomingMessage, res: ServerResponse) => {
    const snapshot = configCtrl.getSnapshot();
    sendJson(res, 200, snapshot);
  });

  ctx.router.get('/api/config/keys', (_req: IncomingMessage, res: ServerResponse) => {
    const keys = configCtrl.getRegisteredKeys();
    sendJson(res, 200, { keys, total: keys.length });
  });

  ctx.router.get('/api/config/:key', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const key = decodeURIComponent(params.segments[0]);
    const result = configCtrl.get(key);

    if (!result.found) {
      sendJson(res, 404, { error: `Config key "${key}" not found` });
      return;
    }

    sendJson(res, 200, { key, value: result.value });
  });

  ctx.router.put('/api/config/:key', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    if (!authMiddleware(ctx.tokenManager, req, res, 'admin')) return;
    const key = decodeURIComponent(params.segments[0]);

    try {
      const body = await readBody(req);
      const parsed = JSON.parse(body);

      if (!('value' in parsed)) {
        sendJson(res, 400, { error: 'Missing required field: value' });
        return;
      }

      const result = await configCtrl.set(key, parsed.value);
      if (!result.success) {
        sendJson(res, 400, { error: result.error });
        return;
      }

      sendJson(res, 200, { key, value: parsed.value, updated: true });
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
  });

  ctx.router.delete('/api/config/:key', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    if (!authMiddleware(ctx.tokenManager, req, res, 'admin')) return;
    const key = decodeURIComponent(params.segments[0]);
    const result = await configCtrl.clear(key);

    if (!result.success) {
      sendJson(res, 400, { error: result.error });
      return;
    }

    sendJson(res, 200, { key, deleted: true });
  });
}
