import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';

const DEPRECATED_MSG = 'Deprecated: use ResourceClaim CRs instead. See docs/migration/mockresourceprovider-to-resourceclaim.md';

// All /api/resources/* routes are removed in favour of the ResourceClaim CRD.
// These 410 stubs preserve API discoverability during the migration window.
export function registerResourceRoutes(ctx: ControlPlaneContext): void {
  const gone = (_req: IncomingMessage, res: ServerResponse) =>
    sendJson(res, 410, { error: DEPRECATED_MSG });

  ctx.router.get('/api/resources/catalog', gone);
  ctx.router.get('/api/resources/instances', gone);
  ctx.router.get('/api/resources/instances/:id', gone);
  ctx.router.post('/api/resources/instances', gone);
  ctx.router.post('/api/resources/instances/:id/resize', gone);
  ctx.router.post('/api/resources/instances/:id/stop', gone);
  ctx.router.post('/api/resources/instances/:id/start', gone);
  ctx.router.delete('/api/resources/instances/:id', gone);
  ctx.router.post('/api/resources/instances/:id/consumers', gone);
  ctx.router.delete('/api/resources/instances/:id/consumers/:appId', gone);
  ctx.router.get('/api/resources/applications', gone);
  ctx.router.get('/api/resources/applications/:id', gone);
  ctx.router.post('/api/resources/applications', gone);
}
