import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readBody, RouteParams } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { MockResourceProvider } from '../../resources/MockResourceProvider';
import { ResourceStatus } from '../../resources/types';

export function registerResourceRoutes(
  ctx: ControlPlaneContext,
  resourceProvider: MockResourceProvider,
): void {
  // Catalog
  ctx.router.get('/api/resources/catalog', (_req: IncomingMessage, res: ServerResponse) => {
    const types = resourceProvider.getCatalog();
    sendJson(res, 200, { types, total: types.length });
  });

  // Instances - list
  ctx.router.get('/api/resources/instances', (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const kind = params.query.kind || undefined;
    const ownerId = params.query.ownerId || undefined;
    const status = (params.query.status as ResourceStatus) || undefined;
    const instances = resourceProvider.getInstances({ kind, ownerId, status });
    sendJson(res, 200, { instances, total: instances.length });
  });

  // Instances - get by id
  ctx.router.get('/api/resources/instances/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const instance = resourceProvider.getInstance(id);
    if (!instance) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    sendJson(res, 200, instance);
  });

  // Instances - provision
  ctx.router.post('/api/resources/instances', async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      if (!body.kind || !body.name || !body.size || !body.ownerId) {
        sendJson(res, 400, { error: 'kind, name, size, and ownerId are required' });
        return;
      }
      const instance = resourceProvider.provision(body);
      sendJson(res, 201, instance);
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
  });

  // Instances - resize
  ctx.router.post('/api/resources/instances/:id/resize', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      if (!body.size) {
        sendJson(res, 400, { error: 'size is required' });
        return;
      }
      const instance = resourceProvider.resize(id, body.size);
      sendJson(res, 200, instance);
    } catch (err: any) {
      sendJson(res, 404, { error: err.message });
    }
  });

  // Instances - stop
  ctx.router.post('/api/resources/instances/:id/stop', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    try {
      const instance = resourceProvider.stop(id);
      sendJson(res, 200, instance);
    } catch (err: any) {
      sendJson(res, 404, { error: err.message });
    }
  });

  // Instances - start
  ctx.router.post('/api/resources/instances/:id/start', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    try {
      const instance = resourceProvider.start(id);
      sendJson(res, 200, instance);
    } catch (err: any) {
      sendJson(res, 404, { error: err.message });
    }
  });

  // Instances - destroy
  ctx.router.delete('/api/resources/instances/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    resourceProvider.destroy(id);
    sendJson(res, 200, { deleted: true });
  });

  // Instances - add consumer
  ctx.router.post('/api/resources/instances/:id/consumers', async (req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      if (!body.appId) {
        sendJson(res, 400, { error: 'appId is required' });
        return;
      }
      resourceProvider.addConsumer(id, body.appId);
      sendJson(res, 200, { added: true });
    } catch (err: any) {
      sendJson(res, 404, { error: err.message });
    }
  });

  // Instances - remove consumer
  ctx.router.delete('/api/resources/instances/:id/consumers/:appId', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const appId = decodeURIComponent(params.segments[1]);
    resourceProvider.removeConsumer(id, appId);
    sendJson(res, 200, { removed: true });
  });

  // Applications - list
  ctx.router.get('/api/resources/applications', (_req: IncomingMessage, res: ServerResponse) => {
    const apps = resourceProvider.getApplications();
    sendJson(res, 200, { applications: apps, total: apps.length });
  });

  // Applications - get by id
  ctx.router.get('/api/resources/applications/:id', (_req: IncomingMessage, res: ServerResponse, params: RouteParams) => {
    const id = decodeURIComponent(params.segments[0]);
    const app = resourceProvider.getApplication(id);
    if (!app) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    sendJson(res, 200, app);
  });

  // Applications - register
  ctx.router.post('/api/resources/applications', async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      if (!body.name || !body.environment) {
        sendJson(res, 400, { error: 'name and environment are required' });
        return;
      }
      const app = resourceProvider.registerApplication(body);
      sendJson(res, 201, app);
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
  });
}
