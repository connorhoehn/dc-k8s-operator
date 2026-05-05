import * as net from 'node:net';
import { EventEmitter } from 'events';
import { LifecycleAware } from '../../../common/LifecycleAware';
import { RespParser, RespValue } from './RespParser';
import { serializeReply, serializeOk, serializeError, serializeInteger, RespReply } from './RespSerializer';
import { MemoryKVStore } from '../../../persistence/kv/MemoryKVStore';
import { InMemoryTTLStore } from '../../../persistence/ttl/InMemoryTTLStore';

export interface RedisServerConfig {
  port?: number;
  host?: string;
}

interface ClientState {
  parser: RespParser;
  subscribedChannels: Set<string>;
}

export class RedisServer extends EventEmitter implements LifecycleAware {
  private readonly config: Required<RedisServerConfig>;
  private readonly store: MemoryKVStore<string, string>;
  private readonly ttlStore: InMemoryTTLStore<string>;
  private readonly pubsubChannels = new Map<string, Set<net.Socket>>();
  private server: net.Server | null = null;
  private clients = new Map<net.Socket, ClientState>();
  private _started = false;
  private _port = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config?: RedisServerConfig) {
    super();
    this.config = { port: config?.port ?? 6380, host: config?.host ?? '127.0.0.1' };
    this.store = new MemoryKVStore<string, string>({ compare: (a, b) => a.localeCompare(b) });
    this.ttlStore = new InMemoryTTLStore<string>();
  }

  get port(): number {
    return this._port;
  }

  isStarted(): boolean {
    return this._started;
  }

  async start(): Promise<void> {
    if (this._started) return;

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, this.config.host, () => {
        server.off('error', reject);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this._port = addr.port;
        }
        resolve();
      });
    });

    this.sweepTimer = setInterval(() => this.sweepExpired(), 1000);
    this._started = true;
    this.emit('started', { port: this._port });
  }

  async stop(): Promise<void> {
    if (!this._started) return;

    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    this.clients.forEach((_state, socket) => {
      socket.destroy();
    });
    this.clients.clear();

    if (this.server) {
      const srv = this.server;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
      });
      this.server = null;
    }

    this._started = false;
  }

  private handleConnection(socket: net.Socket): void {
    const state: ClientState = { parser: new RespParser(), subscribedChannels: new Set() };
    this.clients.set(socket, state);

    socket.on('data', (data) => {
      const commands = state.parser.feed(data);
      for (const cmd of commands) {
        this.executeCommand(socket, state, cmd);
      }
    });

    socket.on('close', () => {
      state.subscribedChannels.forEach((ch) => {
        const subs = this.pubsubChannels.get(ch);
        if (subs) {
          subs.delete(socket);
          if (subs.size === 0) this.pubsubChannels.delete(ch);
        }
      });
      this.clients.delete(socket);
    });

    socket.on('error', () => {
      socket.destroy();
    });
  }

  private executeCommand(socket: net.Socket, state: ClientState, args: RespValue[]): void {
    if (!args || args.length === 0) return;

    const cmd = String(args[0]).toUpperCase();

    switch (cmd) {
      case 'PING': this.cmdPing(socket, args); break;
      case 'ECHO': this.cmdEcho(socket, args); break;
      case 'SET': this.cmdSet(socket, args); break;
      case 'GET': this.cmdGet(socket, args); break;
      case 'DEL': this.cmdDel(socket, args); break;
      case 'EXISTS': this.cmdExists(socket, args); break;
      case 'KEYS': this.cmdKeys(socket, args); break;
      case 'MGET': this.cmdMget(socket, args); break;
      case 'MSET': this.cmdMset(socket, args); break;
      case 'EXPIRE': this.cmdExpire(socket, args); break;
      case 'TTL': this.cmdTtl(socket, args); break;
      case 'PUBLISH': this.cmdPublish(socket, args); break;
      case 'SUBSCRIBE': this.cmdSubscribe(socket, state, args); break;
      case 'UNSUBSCRIBE': this.cmdUnsubscribe(socket, state, args); break;
      case 'INFO': this.cmdInfo(socket); break;
      case 'DBSIZE': this.cmdDbsize(socket); break;
      case 'FLUSHDB':
      case 'FLUSHALL': this.cmdFlush(socket); break;
      case 'QUIT': socket.write(serializeOk()); socket.end(); break;
      case 'COMMAND': socket.write(serializeOk()); break;
      default:
        socket.write(serializeError(`unknown command '${cmd}'`));
    }
  }

  private cmdPing(socket: net.Socket, args: RespValue[]): void {
    if (args.length > 1) {
      socket.write(serializeReply(String(args[1])));
    } else {
      socket.write(Buffer.from('+PONG\r\n'));
    }
  }

  private cmdEcho(socket: net.Socket, args: RespValue[]): void {
    if (args.length < 2) {
      socket.write(serializeError('wrong number of arguments for \'echo\' command'));
      return;
    }
    socket.write(serializeReply(String(args[1])));
  }

  private cmdSet(socket: net.Socket, args: RespValue[]): void {
    if (args.length < 3) {
      socket.write(serializeError('wrong number of arguments for \'set\' command'));
      return;
    }
    const key = String(args[1]);
    const value = String(args[2]);

    this.store.put(key, value);

    let ttlMs: number | undefined;
    for (let i = 3; i < args.length - 1; i++) {
      const flag = String(args[i]).toUpperCase();
      if (flag === 'EX') {
        ttlMs = parseInt(String(args[i + 1]), 10) * 1000;
        i++;
      } else if (flag === 'PX') {
        ttlMs = parseInt(String(args[i + 1]), 10);
        i++;
      }
    }

    if (ttlMs !== undefined) {
      this.ttlStore.setTTL(key, { kind: 'relative', ttlMs });
    } else {
      this.ttlStore.clearTTL(key);
    }

    socket.write(serializeOk());
  }

  private async cmdGet(socket: net.Socket, args: RespValue[]): Promise<void> {
    if (args.length < 2) {
      socket.write(serializeError('wrong number of arguments for \'get\' command'));
      return;
    }
    const key = String(args[1]);

    if (this.ttlStore.isExpired(key)) {
      await this.store.delete(key);
      this.ttlStore.clearTTL(key);
      socket.write(serializeReply(null));
      return;
    }

    const value = await this.store.get(key);
    socket.write(serializeReply(value ?? null));
  }

  private async cmdDel(socket: net.Socket, args: RespValue[]): Promise<void> {
    let count = 0;
    for (let i = 1; i < args.length; i++) {
      const key = String(args[i]);
      const val = await this.store.get(key);
      if (val !== undefined) {
        await this.store.delete(key);
        this.ttlStore.clearTTL(key);
        count++;
      }
    }
    socket.write(serializeInteger(count));
  }

  private async cmdExists(socket: net.Socket, args: RespValue[]): Promise<void> {
    let count = 0;
    for (let i = 1; i < args.length; i++) {
      const key = String(args[i]);
      if (!this.ttlStore.isExpired(key)) {
        const val = await this.store.get(key);
        if (val !== undefined) count++;
      }
    }
    socket.write(serializeInteger(count));
  }

  private async cmdKeys(socket: net.Socket, args: RespValue[]): Promise<void> {
    const pattern = args.length > 1 ? String(args[1]) : '*';
    const regex = this.patternToRegex(pattern);
    const keys: RespReply[] = [];

    const entries: Array<{ key: string }> = [];
    for await (const entry of this.store.scan({})) {
      entries.push(entry);
    }

    for (const entry of entries) {
      if (!this.ttlStore.isExpired(entry.key) && regex.test(entry.key)) {
        keys.push(entry.key);
      }
    }

    socket.write(serializeReply(keys));
  }

  private async cmdMget(socket: net.Socket, args: RespValue[]): Promise<void> {
    const results: RespReply[] = [];
    for (let i = 1; i < args.length; i++) {
      const key = String(args[i]);
      if (this.ttlStore.isExpired(key)) {
        await this.store.delete(key);
        this.ttlStore.clearTTL(key);
        results.push(null);
      } else {
        const val = await this.store.get(key);
        results.push(val ?? null);
      }
    }
    socket.write(serializeReply(results));
  }

  private cmdMset(socket: net.Socket, args: RespValue[]): void {
    if (args.length < 3 || (args.length - 1) % 2 !== 0) {
      socket.write(serializeError('wrong number of arguments for \'mset\' command'));
      return;
    }
    for (let i = 1; i < args.length; i += 2) {
      this.store.put(String(args[i]), String(args[i + 1]));
    }
    socket.write(serializeOk());
  }

  private cmdExpire(socket: net.Socket, args: RespValue[]): void {
    if (args.length < 3) {
      socket.write(serializeError('wrong number of arguments for \'expire\' command'));
      return;
    }
    const key = String(args[1]);
    const seconds = parseInt(String(args[2]), 10);

    this.store.get(key).then((val) => {
      if (val === undefined) {
        socket.write(serializeInteger(0));
      } else {
        this.ttlStore.setTTL(key, { kind: 'relative', ttlMs: seconds * 1000 });
        socket.write(serializeInteger(1));
      }
    });
  }

  private cmdTtl(socket: net.Socket, args: RespValue[]): void {
    if (args.length < 2) {
      socket.write(serializeError('wrong number of arguments for \'ttl\' command'));
      return;
    }
    const key = String(args[1]);

    this.store.get(key).then((val) => {
      if (val === undefined) {
        socket.write(serializeInteger(-2));
      } else {
        const state = this.ttlStore.getTTL(key);
        if (!state) {
          socket.write(serializeInteger(-1));
        } else {
          const remaining = Math.max(0, Math.ceil((state.expiresAtMs - Date.now()) / 1000));
          socket.write(serializeInteger(remaining));
        }
      }
    });
  }

  private cmdPublish(socket: net.Socket, args: RespValue[]): void {
    if (args.length < 3) {
      socket.write(serializeError('wrong number of arguments for \'publish\' command'));
      return;
    }
    const channel = String(args[1]);
    const message = String(args[2]);
    let count = 0;

    const subscribers = this.pubsubChannels.get(channel);
    if (subscribers) {
      const msg = serializeReply(['message', channel, message]);
      subscribers.forEach((sub) => {
        sub.write(msg);
        count++;
      });
    }

    socket.write(serializeInteger(count));
  }

  private cmdSubscribe(socket: net.Socket, state: ClientState, args: RespValue[]): void {
    for (let i = 1; i < args.length; i++) {
      const channel = String(args[i]);
      state.subscribedChannels.add(channel);

      let subs = this.pubsubChannels.get(channel);
      if (!subs) {
        subs = new Set();
        this.pubsubChannels.set(channel, subs);
      }
      subs.add(socket);

      socket.write(serializeReply(['subscribe', channel, state.subscribedChannels.size]));
    }
  }

  private cmdUnsubscribe(socket: net.Socket, state: ClientState, args: RespValue[]): void {
    const channels = args.length > 1
      ? args.slice(1).map(String)
      : Array.from(state.subscribedChannels);

    for (const channel of channels) {
      state.subscribedChannels.delete(channel);
      const subs = this.pubsubChannels.get(channel);
      if (subs) {
        subs.delete(socket);
        if (subs.size === 0) this.pubsubChannels.delete(channel);
      }
      socket.write(serializeReply(['unsubscribe', channel, state.subscribedChannels.size]));
    }
  }

  private async cmdInfo(socket: net.Socket): Promise<void> {
    const size = await this.store.size();
    const info = [
      '# Server',
      'redis_version:7.0.0-dcore',
      'tcp_port:' + this._port,
      '',
      '# Keyspace',
      'db0:keys=' + size,
      '',
    ].join('\r\n');
    socket.write(serializeReply(info));
  }

  private async cmdDbsize(socket: net.Socket): Promise<void> {
    const size = await this.store.size();
    socket.write(serializeInteger(size));
  }

  private async cmdFlush(socket: net.Socket): Promise<void> {
    try {
      const keys: string[] = [];
      for await (const entry of this.store.scan({})) {
        keys.push(entry.key);
      }
      for (const key of keys) {
        await this.store.delete(key);
        this.ttlStore.clearTTL(key);
      }
    } catch {
      // best-effort flush
    }
    socket.write(serializeOk());
  }

  private async sweepExpired(): Promise<void> {
    const expired = this.ttlStore.expiredKeys();
    for (const key of expired) {
      await this.store.delete(key);
      this.ttlStore.clearTTL(key);
    }
  }

  private patternToRegex(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    const regexStr = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${regexStr}$`);
  }
}
