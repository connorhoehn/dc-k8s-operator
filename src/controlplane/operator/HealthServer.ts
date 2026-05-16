import * as http from 'node:http';

export type ServerFactory = (handler: http.RequestListener) => http.Server;

export class HealthServer {
  private readonly port: number;
  private readonly serverFactory: ServerFactory;
  private server: http.Server | null = null;
  private isReady = false;

  constructor(port: number, serverFactory: ServerFactory = http.createServer) {
    this.port = port;
    this.serverFactory = serverFactory;
  }

  setReady(ready: boolean): void {
    this.isReady = ready;
  }

  start(): void {
    if (this.server) return;
    this.server = this.serverFactory((req, res) => {
      const url = req.url ?? '';
      if (url === '/healthz') {
        res.writeHead(200);
        res.end('ok');
      } else if (url === '/readyz') {
        res.writeHead(this.isReady ? 200 : 503);
        res.end(this.isReady ? 'ok' : 'not ready');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    this.server.listen(this.port);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      const s = this.server;
      this.server = null;
      if (!s) { resolve(); return; }
      s.close(() => resolve());
    });
  }
}
