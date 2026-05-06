import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

// PolicyEngine and AutoScaler were removed in the k8s-cleanup wave.
// Use PrometheusRule CRs + ScalingPolicy CRs instead. See docs/decisions/anomaly-detector-kill.md.
const GONE = { error: 'PolicyEngine and AutoScaler have been removed. Use PrometheusRule + ScalingPolicy CRs.' };

export function registerPolicyRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/policies', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/policies/:id', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.post('/api/policies', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.delete('/api/policies/:id', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/policies/evaluations', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.get('/api/autoscaler', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.post('/api/autoscaler/enable', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });

  ctx.router.post('/api/autoscaler/disable', (_req: IncomingMessage, res: ServerResponse) => {
    sendJson(res, 410, GONE);
  });
}
