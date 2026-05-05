import { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const STATIC_DIR = path.join(__dirname, 'static');

const SPA_ROUTES = ['/', '/index.html', '/topology', '/consumers', '/services', '/operations', '/policies', '/runbooks', '/metrics', '/config'];

export function serveStatic(req: IncomingMessage, res: ServerResponse): boolean {
  const url = req.url ?? '/';
  const pathname = url.split('?')[0];

  let filePath: string;
  if (SPA_ROUTES.includes(pathname)) {
    filePath = path.join(STATIC_DIR, 'index.html');
  } else if (pathname.startsWith('/static/')) {
    filePath = path.join(STATIC_DIR, pathname.slice('/static/'.length));
  } else {
    return false;
  }

  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(STATIC_DIR))) {
    res.writeHead(403);
    res.end();
    return true;
  }

  try {
    const content = fs.readFileSync(resolved);
    const ext = path.extname(resolved);
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
    });
    res.end(content);
    return true;
  } catch {
    return false;
  }
}
