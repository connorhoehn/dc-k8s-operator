import { ServerResponse } from 'node:http';
import { sendJson, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

export function registerNodeRoutes(ctx: ControlPlaneContext): void {
  ctx.router.get('/api/nodes', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const membership = ctx.node.getMembership();
    const nodes = Array.from(membership.entries()).map(([id, entry]) => ({
      id,
      status: entry.status,
      address: entry.metadata?.address,
      role: entry.metadata?.role,
      region: entry.metadata?.region,
      zone: entry.zone ?? entry.metadata?.zone,
      lastSeen: entry.lastSeen,
      version: entry.version,
    }));

    sendJson(res, 200, { nodes, total: nodes.length });
  });

  ctx.router.get('/api/nodes/:id', (_req, res: ServerResponse, params: RouteParams) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const nodeId = params.segments[0];
    const membership = ctx.node.getMembership();
    const entry = membership.get(nodeId);

    if (!entry) {
      sendJson(res, 404, { error: `Node ${nodeId} not found` });
      return;
    }

    sendJson(res, 200, {
      id: nodeId,
      status: entry.status,
      address: entry.metadata?.address,
      role: entry.metadata?.role,
      region: entry.metadata?.region,
      zone: entry.zone ?? entry.metadata?.zone,
      lastSeen: entry.lastSeen,
      version: entry.version,
    });
  });
}
