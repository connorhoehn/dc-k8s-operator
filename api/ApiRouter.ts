import { IncomingMessage, ServerResponse } from 'node:http';
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';

/**
 * @deprecated Use the K8s API server directly (kubectl proxy, aggregated API,
 * or the dashboard's typed kube client). ApiRouter will be removed in the next
 * minor release after dcore-control-plane ships (hub#1653).
 */
export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: RouteParams,
) => void | Promise<void>;

/**
 * @deprecated See ApiRouter.
 */
export interface RouteParams {
  path: string;
  segments: string[];
  query: Record<string, string>;
}

interface Route {
  method: string;
  pattern: RegExp;
  paramNames: string[];
  handler: RouteHandler;
}

/**
 * @deprecated Use the K8s API server directly (kubectl proxy, aggregated API,
 * or the dashboard's typed kube client). ApiRouter will be removed in the next
 * minor release after dcore-control-plane ships (hub#1653).
 */
export class ApiRouter {
  private readonly routes: Route[] = [];

  constructor() {
    warnOnceDeprecated(
      'ApiRouter',
      'Use the K8s API server or the dashboard kube client (dcore-control-plane, hub#1653).',
    );
  }

  get(path: string, handler: RouteHandler): void {
    this.addRoute('GET', path, handler);
  }

  post(path: string, handler: RouteHandler): void {
    this.addRoute('POST', path, handler);
  }

  put(path: string, handler: RouteHandler): void {
    this.addRoute('PUT', path, handler);
  }

  delete(path: string, handler: RouteHandler): void {
    this.addRoute('DELETE', path, handler);
  }

  private addRoute(method: string, path: string, handler: RouteHandler): void {
    const paramNames: string[] = [];
    const patternStr = path.replace(/:([^/]+)/g, (_match, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    const pattern = new RegExp(`^${patternStr}$`);
    this.routes.push({ method, pattern, paramNames, handler });
  }

  async dispatch(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = req.url ?? '/';
    const [pathname, queryStr] = url.split('?');
    const method = req.method ?? 'GET';

    const query: Record<string, string> = {};
    if (queryStr) {
      for (const part of queryStr.split('&')) {
        const [k, v] = part.split('=');
        if (k) query[decodeURIComponent(k)] = decodeURIComponent(v ?? '');
      }
    }

    for (const route of this.routes) {
      if (route.method !== method) continue;
      const match = pathname.match(route.pattern);
      if (!match) continue;

      const segments = match.slice(1);
      const params: RouteParams = { path: pathname, segments, query };

      await route.handler(req, res, params);
      return true;
    }

    return false;
  }
}

/**
 * @deprecated Use the K8s API server or the dashboard kube client instead.
 */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

/**
 * @deprecated Use the K8s API server or the dashboard kube client instead.
 */
export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const maxSize = 1024 * 1024; // 1 MiB

  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxSize) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString('utf8');
}
