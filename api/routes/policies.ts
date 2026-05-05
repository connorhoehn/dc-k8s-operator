import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { PolicyEngine, PolicyRule } from '../../intelligence/PolicyEngine';
import { AutoScaler } from '../../intelligence/AutoScaler';

export function registerPolicyRoutes(
  ctx: ControlPlaneContext,
  policyEngine: PolicyEngine,
  autoScaler: AutoScaler,
): void {
  ctx.router.get('/api/policies', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { rules: policyEngine.getRules(), total: policyEngine.getRules().length });
  });

  ctx.router.get('/api/policies/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const rule = policyEngine.getRule(id);
    if (!rule) {
      sendJson(res, 404, { error: `Policy "${id}" not found` });
      return;
    }
    sendJson(res, 200, rule);
  });

  ctx.router.post('/api/policies', async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const body = await readBody(req);
      const rule = JSON.parse(body) as PolicyRule;

      if (!rule.id || !rule.name || !rule.condition || !rule.action) {
        sendJson(res, 400, { error: 'Missing required fields: id, name, condition, action' });
        return;
      }

      policyEngine.addRule(rule);
      sendJson(res, 201, { created: true, id: rule.id });
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
    }
  });

  ctx.router.delete('/api/policies/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const removed = policyEngine.removeRule(id);
    if (!removed) {
      sendJson(res, 404, { error: `Policy "${id}" not found` });
      return;
    }
    sendJson(res, 200, { deleted: true, id });
  });

  ctx.router.get('/api/policies/evaluations', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, { evaluations: policyEngine.getEvaluationHistory() });
  });

  ctx.router.get('/api/autoscaler', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 200, {
      config: autoScaler.getConfig(),
      running: autoScaler.isRunning(),
      recentEvents: autoScaler.getEvents(20),
    });
  });

  ctx.router.post('/api/autoscaler/enable', (_req: IncomingMessage, res: ServerResponse) => {
    autoScaler.setEnabled(true);
    sendJson(res, 200, { enabled: true });
  });

  ctx.router.post('/api/autoscaler/disable', (_req: IncomingMessage, res: ServerResponse) => {
    autoScaler.setEnabled(false);
    sendJson(res, 200, { enabled: false });
  });
}
