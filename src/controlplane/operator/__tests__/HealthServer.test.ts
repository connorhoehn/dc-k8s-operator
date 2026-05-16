import { describe, test, expect, jest } from '@jest/globals';
import type * as http from 'node:http';
import { HealthServer, type ServerFactory } from '../HealthServer';

function makeTestFactory(): {
  factory: ServerFactory;
  request: (url: string) => { status: number; body: string };
  closeFn: ReturnType<typeof jest.fn>;
} {
  let capturedHandler: http.RequestListener | undefined;
  const closeFn = jest.fn((cb?: () => void) => { cb?.(); });
  const fakeServer = {
    listen: jest.fn(),
    close: closeFn,
  } as unknown as http.Server;

  const factory: ServerFactory = (handler) => {
    capturedHandler = handler;
    return fakeServer;
  };

  const request = (url: string): { status: number; body: string } => {
    let statusCode = 200;
    let responseBody = '';
    const req = { url } as http.IncomingMessage;
    const res = {
      writeHead: (code: number) => { statusCode = code; },
      end: (body?: string) => { responseBody = body ?? ''; },
    } as unknown as http.ServerResponse;
    capturedHandler!(req, res);
    return { status: statusCode, body: responseBody };
  };

  return { factory, request, closeFn };
}

describe('HealthServer', () => {
  test('/healthz returns 200 ok', () => {
    const { factory, request } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    server.start();
    const { status, body } = request('/healthz');
    expect(status).toBe(200);
    expect(body).toBe('ok');
  });

  test('/readyz returns 503 when not ready', () => {
    const { factory, request } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    server.start();
    expect(request('/readyz').status).toBe(503);
  });

  test('/readyz returns 200 after setReady(true)', () => {
    const { factory, request } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    server.start();
    server.setReady(true);
    expect(request('/readyz').status).toBe(200);
  });

  test('/readyz returns 503 again after setReady(false)', () => {
    const { factory, request } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    server.start();
    server.setReady(true);
    server.setReady(false);
    expect(request('/readyz').status).toBe(503);
  });

  test('unknown path returns 404', () => {
    const { factory, request } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    server.start();
    expect(request('/metrics').status).toBe(404);
    expect(request('/').status).toBe(404);
  });

  test('start() is idempotent — second call does not create a second server', () => {
    const calls: http.RequestListener[] = [];
    const fakeServer = { listen: jest.fn(), close: jest.fn() } as unknown as http.Server;
    const factory: ServerFactory = (h) => { calls.push(h); return fakeServer; };
    const server = new HealthServer(8081, factory);
    server.start();
    server.start();
    expect(calls).toHaveLength(1);
  });

  test('stop() calls server.close()', async () => {
    const { factory, closeFn } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    server.start();
    await server.stop();
    expect(closeFn).toHaveBeenCalled();
  });

  test('stop() resolves immediately when never started (server is null)', async () => {
    const { factory, closeFn } = makeTestFactory();
    const server = new HealthServer(8081, factory);
    // No start() call — this.server stays null.
    await expect(server.stop()).resolves.toBeUndefined();
    expect(closeFn).not.toHaveBeenCalled();
  });

  test('undefined req.url falls back to empty string, returning 404 (line 23 ?? branch)', () => {
    let captured: http.RequestListener | undefined;
    const fakeServer = { listen: jest.fn() } as unknown as http.Server;
    const factory: ServerFactory = (h) => { captured = h; return fakeServer; };
    const server = new HealthServer(8081, factory);
    server.start();

    let status = 0;
    const req = {} as http.IncomingMessage; // url is undefined
    const res = {
      writeHead: (code: number) => { status = code; },
      end: jest.fn(),
    } as unknown as http.ServerResponse;
    captured!(req, res);
    expect(status).toBe(404);
  });
});
