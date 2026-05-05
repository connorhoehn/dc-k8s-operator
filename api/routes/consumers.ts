import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { ConsumerRegistry } from '../../consumers/ConsumerRegistry';
import { ConsumerAgent } from '../../consumers/ConsumerAgent';
import { CONTROL_METHODS } from '../../consumers/AgentProtocol';

export function registerConsumerRoutes(
  ctx: ControlPlaneContext,
  registry: ConsumerRegistry,
  getAgent: (name: string) => ConsumerAgent | undefined,
): void {
  ctx.router.get('/api/consumers', (_req: IncomingMessage, res: ServerResponse) => {
    const consumers = registry.getAll();
    sendJson(res, 200, {
      consumers: consumers.map((c) => c.status),
      total: consumers.length,
      connected: registry.getConnected().length,
    });
  });

  ctx.router.get('/api/consumers/:name', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const name = decodeURIComponent(params.segments[0]);
    const entry = registry.get(name);

    if (!entry) {
      sendJson(res, 404, { error: `Consumer "${name}" not found` });
      return;
    }

    sendJson(res, 200, entry.status);
  });

  ctx.router.post('/api/consumers/:name/scale', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const name = decodeURIComponent(params.segments[0]);
    const agent = getAgent(name);

    if (!agent) {
      sendJson(res, 404, { error: `Consumer "${name}" not connected` });
      return;
    }

    try {
      const body = await readBody(req);
      const parsed = JSON.parse(body);

      if (typeof parsed.targetCount !== 'number' || parsed.targetCount < 0) {
        sendJson(res, 400, { error: 'Invalid targetCount: must be a non-negative number' });
        return;
      }

      const result = await agent.sendCommand(CONTROL_METHODS.SCALE, parsed);
      sendJson(res, 200, { success: true, result });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });

  ctx.router.post('/api/consumers/:name/restart', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const name = decodeURIComponent(params.segments[0]);
    const agent = getAgent(name);

    if (!agent) {
      sendJson(res, 404, { error: `Consumer "${name}" not connected` });
      return;
    }

    try {
      const body = await readBody(req);
      const parsed = body ? JSON.parse(body) : {};

      const result = await agent.sendCommand(CONTROL_METHODS.RESTART, parsed);
      sendJson(res, 200, { success: true, result });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });

  ctx.router.post('/api/consumers/:name/health-check', async (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const name = decodeURIComponent(params.segments[0]);
    const agent = getAgent(name);

    if (!agent) {
      sendJson(res, 404, { error: `Consumer "${name}" not connected` });
      return;
    }

    try {
      const result = await agent.sendCommand(CONTROL_METHODS.HEALTH_CHECK);
      sendJson(res, 200, { success: true, health: result });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });

  ctx.router.post('/api/consumers/:name/update-dependency', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const name = decodeURIComponent(params.segments[0]);
    const agent = getAgent(name);

    if (!agent) {
      sendJson(res, 404, { error: `Consumer "${name}" not connected` });
      return;
    }

    try {
      const body = await readBody(req);
      const parsed = body ? JSON.parse(body) : {};

      const result = await agent.sendCommand(CONTROL_METHODS.UPDATE_DEPENDENCY, parsed);
      sendJson(res, 200, { success: true, result });
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });
}
