import { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../ApiRouter';
import { ControlPlaneContext } from '../../ControlPlaneServer';
import { ManagedServiceOrchestrator } from '../../services/ManagedServiceOrchestrator';

export function registerServiceRoutes(
  ctx: ControlPlaneContext,
  orchestrator: ManagedServiceOrchestrator,
): void {
  ctx.router.get('/api/services', (_req: IncomingMessage, res: ServerResponse) => {
    const services = orchestrator.getServiceList();
    sendJson(res, 200, { services, total: services.length });
  });

  ctx.router.get('/api/services/redis', (_req: IncomingMessage, res: ServerResponse) => {
    const redis = orchestrator.getRedisServer();
    if (!redis) {
      sendJson(res, 404, { error: 'Redis service not configured' });
      return;
    }
    sendJson(res, 200, {
      name: 'dcore-redis',
      port: redis.port,
      started: redis.isStarted(),
      connectionString: `redis://127.0.0.1:${redis.port}`,
    });
  });

  ctx.router.get('/api/services/sqs', (_req: IncomingMessage, res: ServerResponse) => {
    const sqs = orchestrator.getSqsServer();
    if (!sqs) {
      sendJson(res, 404, { error: 'SQS service not configured' });
      return;
    }
    sendJson(res, 200, {
      name: 'dcore-sqs',
      port: sqs.port,
      started: sqs.isStarted(),
      connectionString: `http://127.0.0.1:${sqs.port}`,
    });
  });

  ctx.router.get('/api/services/locks', (_req: IncomingMessage, res: ServerResponse) => {
    const locks = orchestrator.getLockServer();
    if (!locks) {
      sendJson(res, 404, { error: 'Locks service not configured' });
      return;
    }
    sendJson(res, 200, {
      name: 'dcore-locks',
      port: locks.port,
      started: locks.isStarted(),
      connectionString: `http://127.0.0.1:${locks.port}/locks`,
    });
  });
}
