/**
 * @deprecated since v0.14.2 — MockResourceProvider and ResourceCatalog are
 * replaced by the ResourceClaim CR + ResourceClass CR provisioner pattern
 * (distributed-core.dev/v1alpha1). Provision real resources via the operator.
 * Files will be removed in hub#1651.
 */
import { ResourceInstance, ResourceStatus, Application, ResourceSize } from './types';
import { RESOURCE_CATALOG } from './ResourceCatalog';
import { randomBytes } from 'node:crypto';

export class MockResourceProvider {
  private instances = new Map<string, ResourceInstance>();
  private applications = new Map<string, Application>();
  private provisioningTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor() {
    this.seedData();
  }

  private seedData(): void {
    // Seed applications
    const apps: Omit<Application, 'resources' | 'consuming'>[] = [
      { id: 'app-wsg', name: 'websocket-gateway', description: 'Real-time WebSocket infrastructure', environment: 'production', status: 'active', registeredAt: Date.now() - 86400000 * 30 },
      { id: 'app-lvs', name: 'live-video-streaming', description: 'SFU-based live video platform', environment: 'production', status: 'active', registeredAt: Date.now() - 86400000 * 20 },
      { id: 'app-vnl', name: 'vnlads', description: 'Ad serving and analytics platform', environment: 'staging', status: 'active', registeredAt: Date.now() - 86400000 * 10 },
      { id: 'app-mq', name: 'message-queue', description: 'Standalone distributed message queue', environment: 'production', status: 'active', registeredAt: Date.now() - 86400000 * 5 },
    ];
    for (const app of apps) {
      this.applications.set(app.id, { ...app, resources: [], consuming: [] });
    }

    // Seed resource instances
    const seeds: { kind: string; name: string; size: ResourceSize; ownerId: string; consumers: string[]; status: ResourceStatus }[] = [
      { kind: 'queue', name: 'events-main', size: 'md', ownerId: 'app-wsg', consumers: ['app-lvs', 'app-vnl'], status: 'running' },
      { kind: 'queue', name: 'video-ingest', size: 'lg', ownerId: 'app-lvs', consumers: [], status: 'running' },
      { kind: 'queue', name: 'ad-impressions', size: 'sm', ownerId: 'app-vnl', consumers: [], status: 'running' },
      { kind: 'cache', name: 'session-store', size: 'md', ownerId: 'app-wsg', consumers: ['app-lvs'], status: 'running' },
      { kind: 'cache', name: 'ad-cache', size: 'sm', ownerId: 'app-vnl', consumers: [], status: 'running' },
      { kind: 'kvstore', name: 'user-profiles', size: 'md', ownerId: 'app-wsg', consumers: ['app-lvs', 'app-vnl'], status: 'running' },
      { kind: 'kvstore', name: 'stream-metadata', size: 'sm', ownerId: 'app-lvs', consumers: [], status: 'running' },
      { kind: 'lock-group', name: 'room-locks', size: 'sm', ownerId: 'app-lvs', consumers: [], status: 'running' },
      { kind: 'lock-group', name: 'session-locks', size: 'md', ownerId: 'app-wsg', consumers: [], status: 'running' },
      { kind: 'presence', name: 'global-presence', size: 'lg', ownerId: 'app-wsg', consumers: ['app-lvs'], status: 'running' },
      { kind: 'video-room', name: 'default-rooms', size: 'md', ownerId: 'app-lvs', consumers: [], status: 'running' },
      { kind: 'stream', name: 'live-broadcast', size: 'md', ownerId: 'app-lvs', consumers: ['app-vnl'], status: 'running' },
      { kind: 'cursor-space', name: 'collab-cursors', size: 'sm', ownerId: 'app-wsg', consumers: [], status: 'running' },
      { kind: 'api-key', name: 'wsg-prod-key', size: 'md', ownerId: 'app-wsg', consumers: [], status: 'running' },
      { kind: 'api-key', name: 'lvs-prod-key', size: 'md', ownerId: 'app-lvs', consumers: [], status: 'running' },
      { kind: 'rbac-policy', name: 'platform-rbac', size: 'md', ownerId: 'app-wsg', consumers: ['app-lvs', 'app-vnl'], status: 'running' },
    ];

    for (const seed of seeds) {
      const id = `res-${randomBytes(4).toString('hex')}`;
      const typeDef = RESOURCE_CATALOG.find(t => t.kind === seed.kind);
      if (!typeDef) continue;
      const instance: ResourceInstance = {
        id,
        kind: seed.kind,
        name: seed.name,
        status: seed.status,
        size: seed.size,
        config: Object.fromEntries(typeDef.configSchema.map(f => [f.key, f.default])),
        ownerId: seed.ownerId,
        consumers: seed.consumers,
        connectionString: typeDef.connectionStringTemplate
          .replace('{name}', seed.name)
          .replace('{host}', '10.43.0.' + Math.floor(Math.random() * 254 + 1))
          .replace('{port}', String(3000 + Math.floor(Math.random() * 6000)))
          .replace('{token}', randomBytes(16).toString('hex')),
        createdAt: Date.now() - Math.floor(Math.random() * 86400000 * 30),
        updatedAt: Date.now() - Math.floor(Math.random() * 86400000),
        metrics: {
          requests: Math.floor(Math.random() * 100000),
          errors: Math.floor(Math.random() * 100),
          latencyP50: Math.floor(Math.random() * 20) + 1,
          latencyP99: Math.floor(Math.random() * 200) + 10,
        },
      };
      this.instances.set(id, instance);
      const owner = this.applications.get(seed.ownerId);
      if (owner) owner.resources.push(id);
      for (const cid of seed.consumers) {
        const consumer = this.applications.get(cid);
        if (consumer) consumer.consuming.push(id);
      }
    }
  }

  getCatalog() {
    return RESOURCE_CATALOG;
  }

  getInstances(filters?: { kind?: string; ownerId?: string; status?: ResourceStatus }): ResourceInstance[] {
    let results = Array.from(this.instances.values());
    if (filters?.kind) results = results.filter(r => r.kind === filters.kind);
    if (filters?.ownerId) results = results.filter(r => r.ownerId === filters.ownerId);
    if (filters?.status) results = results.filter(r => r.status === filters.status);
    return results;
  }

  getInstance(id: string): ResourceInstance | undefined {
    return this.instances.get(id);
  }

  provision(params: { kind: string; name: string; size: ResourceSize; config: Record<string, unknown>; ownerId: string }): ResourceInstance {
    const typeDef = RESOURCE_CATALOG.find(t => t.kind === params.kind);
    if (!typeDef) throw new Error(`Unknown resource kind: ${params.kind}`);

    const id = `res-${randomBytes(4).toString('hex')}`;
    const instance: ResourceInstance = {
      id,
      kind: params.kind,
      name: params.name,
      status: 'pending',
      size: params.size,
      config: { ...Object.fromEntries(typeDef.configSchema.map(f => [f.key, f.default])), ...params.config },
      ownerId: params.ownerId,
      consumers: [],
      connectionString: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.instances.set(id, instance);

    const owner = this.applications.get(params.ownerId);
    if (owner) owner.resources.push(id);

    // Simulate provisioning lifecycle
    setTimeout(() => {
      instance.status = 'provisioning';
      instance.updatedAt = Date.now();
    }, 500);

    const timer = setTimeout(() => {
      instance.status = 'running';
      instance.connectionString = typeDef.connectionStringTemplate
        .replace('{name}', params.name)
        .replace('{host}', '10.43.0.' + Math.floor(Math.random() * 254 + 1))
        .replace('{port}', String(3000 + Math.floor(Math.random() * 6000)))
        .replace('{token}', randomBytes(16).toString('hex'));
      instance.updatedAt = Date.now();
      instance.metrics = { requests: 0, errors: 0, latencyP50: 0, latencyP99: 0 };
      this.provisioningTimers.delete(id);
    }, 3000);
    this.provisioningTimers.set(id, timer);

    return instance;
  }

  resize(id: string, size: ResourceSize): ResourceInstance {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`Resource not found: ${id}`);
    instance.size = size;
    instance.status = 'provisioning';
    instance.updatedAt = Date.now();
    setTimeout(() => {
      instance.status = 'running';
      instance.updatedAt = Date.now();
    }, 2000);
    return instance;
  }

  stop(id: string): ResourceInstance {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`Resource not found: ${id}`);
    instance.status = 'stopped';
    instance.updatedAt = Date.now();
    return instance;
  }

  start(id: string): ResourceInstance {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`Resource not found: ${id}`);
    instance.status = 'provisioning';
    instance.updatedAt = Date.now();
    setTimeout(() => {
      instance.status = 'running';
      instance.updatedAt = Date.now();
    }, 1500);
    return instance;
  }

  destroy(id: string): void {
    const instance = this.instances.get(id);
    if (!instance) return;
    const timer = this.provisioningTimers.get(id);
    if (timer) { clearTimeout(timer); this.provisioningTimers.delete(id); }
    const owner = this.applications.get(instance.ownerId);
    if (owner) owner.resources = owner.resources.filter(r => r !== id);
    for (const cid of instance.consumers) {
      const consumer = this.applications.get(cid);
      if (consumer) consumer.consuming = consumer.consuming.filter(r => r !== id);
    }
    this.instances.delete(id);
  }

  addConsumer(instanceId: string, appId: string): void {
    const instance = this.instances.get(instanceId);
    if (!instance) throw new Error(`Resource not found: ${instanceId}`);
    if (!instance.consumers.includes(appId)) instance.consumers.push(appId);
    const app = this.applications.get(appId);
    if (app && !app.consuming.includes(instanceId)) app.consuming.push(instanceId);
  }

  removeConsumer(instanceId: string, appId: string): void {
    const instance = this.instances.get(instanceId);
    if (instance) instance.consumers = instance.consumers.filter(c => c !== appId);
    const app = this.applications.get(appId);
    if (app) app.consuming = app.consuming.filter(r => r !== instanceId);
  }

  getApplications(): Application[] {
    return Array.from(this.applications.values());
  }

  getApplication(id: string): Application | undefined {
    return this.applications.get(id);
  }

  registerApplication(params: { name: string; description?: string; environment: Application['environment'] }): Application {
    const id = `app-${randomBytes(4).toString('hex')}`;
    const app: Application = {
      id,
      name: params.name,
      description: params.description,
      environment: params.environment,
      status: 'active',
      registeredAt: Date.now(),
      resources: [],
      consuming: [],
    };
    this.applications.set(id, app);
    return app;
  }
}
