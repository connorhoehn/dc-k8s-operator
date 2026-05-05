import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { RunbookEngine, RunbookDefinition } from '../../runbooks/RunbookEngine';

export function registerRunbookRoutes(ctx: ControlPlaneContext, runbookEngine: RunbookEngine): void {
  ctx.router.get('/api/runbooks', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { runbooks: runbookEngine.getRunbooks(), total: runbookEngine.getRunbooks().length });
  });

  ctx.router.get('/api/runbooks/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const runbook = runbookEngine.getRunbook(id);
    if (!runbook) {
      sendJson(res, 404, { error: `Runbook "${id}" not found` });
      return;
    }
    sendJson(res, 200, runbook);
  });

  ctx.router.post('/api/runbooks', async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readBody(req);
      const runbook = JSON.parse(body) as RunbookDefinition;

      if (!runbook.id || !runbook.name || !Array.isArray(runbook.steps)) {
        sendJson(res, 400, { error: 'Missing required fields: id, name, steps' });
        return;
      }

      runbook.createdAt = runbook.createdAt || Date.now();
      runbook.updatedAt = Date.now();
      runbookEngine.addRunbook(runbook);
      sendJson(res, 201, { created: true, id: runbook.id });
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
  });

  ctx.router.delete('/api/runbooks/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const removed = runbookEngine.removeRunbook(id);
    if (!removed) {
      sendJson(res, 404, { error: `Runbook "${id}" not found` });
      return;
    }
    sendJson(res, 200, { deleted: true, id });
  });

  ctx.router.post('/api/runbooks/:id/execute', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);

    try {
      const body = await readBody(req);
      const variables = body ? JSON.parse(body).variables : undefined;

      const execution = await runbookEngine.execute(id, variables);
      sendJson(res, 200, execution);
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
  });

  ctx.router.get('/api/runbooks/executions', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { executions: runbookEngine.getExecutions() });
  });

  ctx.router.post('/api/runbooks/executions/:id/abort', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const aborted = runbookEngine.abort(id);
    sendJson(res, aborted ? 200 : 404, { aborted });
  });
}
