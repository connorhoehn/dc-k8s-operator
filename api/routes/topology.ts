import { ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { TopologySnapshot } from '../../topology/TopologySnapshot';
import { TopologyDiff } from '../../topology/TopologyDiff';

export function registerTopologyRoutes(
  ctx: ControlPlaneContext,
  snapshot: TopologySnapshot,
  diff: TopologyDiff,
): void {
  ctx.router.get('/api/topology', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const membership = ctx.node.getMembership();
    const graph = snapshot.buildGraph(membership);
    sendJson(res, 200, graph);
  });

  ctx.router.get('/api/topology/diff', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const membership = ctx.node.getMembership();
    const graph = snapshot.buildGraph(membership);
    const changes = diff.computeDiff(graph);
    sendJson(res, 200, { changes, timestamp: Date.now() });
  });

  ctx.router.get('/api/topology/zones', (_req, res: ServerResponse) => {
    if (!ctx.node?.isRunning()) {
      sendJson(res, 503, { error: 'Node not running' });
      return;
    }

    const membership = ctx.node.getMembership();
    const graph = snapshot.buildGraph(membership);
    sendJson(res, 200, { zones: graph.zones, regions: graph.regions });
  });
}
