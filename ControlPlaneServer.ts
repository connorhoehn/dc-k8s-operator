import * as http from 'node:http';
import WebSocket = require('ws');
import { warnOnceDeprecated } from '../utils/warnOnceDeprecated';
import { LifecycleAware } from '../common/LifecycleAware';
import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';
import { formatPrometheus } from '../monitoring/metrics/PrometheusExporter';
import { NodeHandle } from '../frontdoor/NodeHandle';
import { createNode } from '../frontdoor/createNode';
import { ObservabilityManager } from '../cluster/observability/ObservabilityManager';
import { ApiRouter, sendJson } from './api/ApiRouter';
import { WebSocketBroadcaster } from './realtime/WebSocketBroadcaster';
import { TokenManager } from './auth/TokenManager';
import { authMiddleware } from './api/middleware/auth';
import { applyCors } from './api/middleware/cors';
import { serveStatic } from './ui/serveStatic';
import { registerHealthRoutes } from './api/routes/health';
import { registerClusterRoutes } from './api/routes/cluster';
import { registerNodeRoutes } from './api/routes/nodes';
import { registerMetricsRoutes } from './api/routes/metrics';
import { registerTopologyRoutes } from './api/routes/topology';
import { registerAlertRoutes } from './api/routes/alerts';
import { registerIntrospectionRoutes } from './api/routes/introspection';
import { registerOperationsRoutes } from './api/routes/operations';
import { registerChaosRoutes } from './api/routes/chaos';
import { registerConfigRoutes } from './api/routes/config';
import { MetricsTimeSeriesStore } from './metrics/MetricsTimeSeriesStore';
import { MetricsAggregator } from './metrics/MetricsAggregator';
import { AlertHistory } from './metrics/AlertHistory';
import { TopologySnapshot } from './topology/TopologySnapshot';
import { TopologyDiff } from './topology/TopologyDiff';
import { ChaosController } from './operations/ChaosController';
import { ConfigController } from './operations/ConfigController';
import { RebalanceController } from './operations/RebalanceController';
import { ScalingController } from './operations/ScalingController';
import { ConsumerRegistry } from './consumers/ConsumerRegistry';
import { ConsumerAgent } from './consumers/ConsumerAgent';
import { registerConsumerRoutes } from './api/routes/consumers';
import { ManagedServiceOrchestrator } from './services/ManagedServiceOrchestrator';
import { registerServiceRoutes } from './api/routes/services';
import { PolicyEngine } from './intelligence/PolicyEngine';
import { AnomalyDetector } from './intelligence/AnomalyDetector';
import { AutoScaler } from './intelligence/AutoScaler';
import { RunbookEngine } from './runbooks/RunbookEngine';
import { AlertPipeline } from './alerting/AlertPipeline';
import { registerPolicyRoutes } from './api/routes/policies';
import { registerRunbookRoutes } from './api/routes/runbooks';
import { registerAlertingRoutes } from './api/routes/alerting';
import { registerResourceRoutes } from './api/routes/resources';
import { MockResourceProvider } from './resources/MockResourceProvider';
import { waitStepExecutor } from './runbooks/steps/WaitStep';
import { conditionalStepExecutor } from './runbooks/steps/ConditionalStep';
import { createScaleStepExecutor } from './runbooks/steps/ScaleStep';
import { createRebalanceStepExecutor } from './runbooks/steps/RebalanceStep';
import {
  ControlPlaneConfig,
  ResolvedControlPlaneConfig,
  resolveControlPlaneConfig,
} from './ControlPlaneConfig';

/**
 * @deprecated Use the K8s operator + dashboard Helm chart (dcore-control-plane)
 * instead. ControlPlaneServer will be removed in the next minor release after
 * dcore-control-plane ships (hub#1658).
 */
export interface ControlPlaneContext {
  router: ApiRouter;
  node: NodeHandle | null;
  observability: ObservabilityManager | null;
  tokenManager: TokenManager;
  version: string;
}

/**
 * @deprecated Use the K8s operator + dashboard Helm chart (dcore-control-plane)
 * instead. ControlPlaneServer will be removed in the next minor release after
 * dcore-control-plane ships (hub#1658).
 */
export class ControlPlaneServer implements LifecycleAware {
  private readonly config: ResolvedControlPlaneConfig;
  private readonly apiRouter: ApiRouter;
  private readonly broadcaster: WebSocketBroadcaster;
  private readonly tokenManager: TokenManager;
  private readonly metricsStore: MetricsTimeSeriesStore;
  private readonly metricsAggregator: MetricsAggregator;
  private readonly alertHistory: AlertHistory;
  private readonly topologySnapshot: TopologySnapshot;
  private readonly topologyDiff: TopologyDiff;
  private readonly chaosController: ChaosController;
  private readonly configController: ConfigController;
  private readonly rebalanceController: RebalanceController;
  private readonly scalingController: ScalingController;
  private readonly consumerRegistry: ConsumerRegistry;
  private readonly serviceOrchestrator: ManagedServiceOrchestrator;
  private readonly policyEngine: PolicyEngine;
  private readonly anomalyDetector: AnomalyDetector;
  private readonly autoScaler: AutoScaler;
  private readonly runbookEngine: RunbookEngine;
  private readonly alertPipeline: AlertPipeline;
  private readonly resourceProvider: MockResourceProvider;
  private readonly agents = new Map<string, ConsumerAgent>();

  private readonly dashboardMetrics: MetricsRegistry;
  private server: http.Server | null = null;
  private wss: WebSocket.Server | null = null;
  private node: NodeHandle | null = null;
  private observability: ObservabilityManager | null = null;
  private dashboardInterval: ReturnType<typeof setInterval> | null = null;
  private _started = false;
  private _port = 0;

  constructor(config?: ControlPlaneConfig) {
    warnOnceDeprecated(
      'ControlPlaneServer',
      'Use the K8s operator + dashboard Helm chart (dcore-control-plane, hub#1658).',
    );
    this.config = resolveControlPlaneConfig(config);

    const secret = this.config.tokenSecret || TokenManager.loadOrCreate(this.config.tokenFile);
    this.config.tokenSecret = secret;
    this.tokenManager = new TokenManager(secret, this.config.readOnlyTokens);

    this.apiRouter = new ApiRouter();
    this.broadcaster = new WebSocketBroadcaster();
    this.dashboardMetrics = new MetricsRegistry('dcore-dashboard', { namespace: 'dcore' });

    // Prometheus scrape endpoint — picked up by ServiceMonitor targeting the dashboard Service.
    this.apiRouter.get('/metrics', (_req, res) => {
      const body = formatPrometheus(this.dashboardMetrics.getSnapshot());
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(body);
    });

    this.metricsStore = new MetricsTimeSeriesStore({
      pollIntervalMs: this.config.dashboardRefreshMs,
    });
    this.metricsAggregator = new MetricsAggregator(this.metricsStore);
    this.alertHistory = new AlertHistory();
    this.topologySnapshot = new TopologySnapshot();
    this.topologyDiff = new TopologyDiff();
    this.chaosController = new ChaosController();
    this.configController = new ConfigController();
    this.rebalanceController = new RebalanceController();
    this.scalingController = new ScalingController();
    this.consumerRegistry = new ConsumerRegistry(this.config.limits.consumerRegistry.heartbeatTimeout);
    this.serviceOrchestrator = new ManagedServiceOrchestrator(this.config.managedServices);
    this.policyEngine = new PolicyEngine();
    this.anomalyDetector = new AnomalyDetector({
      zScoreThreshold: this.config.limits.anomalyDetector.zScoreThreshold,
      minDataPoints: this.config.limits.anomalyDetector.minDataPoints,
      checkIntervalMs: this.config.limits.anomalyDetector.checkIntervalMs,
    });
    this.autoScaler = new AutoScaler({
      maxScaleUpPerCycle: this.config.limits.autoScaler.maxScaleUpPerCycle,
      maxScaleDownPerCycle: this.config.limits.autoScaler.maxScaleDownPerCycle,
    });
    this.runbookEngine = new RunbookEngine();
    this.alertPipeline = new AlertPipeline();
    this.resourceProvider = new MockResourceProvider();

    this.policyEngine.attach(this.metricsStore);
    this.anomalyDetector.attach(this.metricsStore);
    this.autoScaler.attach({
      policyEngine: this.policyEngine,
      scalingController: this.scalingController,
      consumerRegistry: this.consumerRegistry,
      getAgent: (name) => this.getAgentByName(name),
    });
    this.alertPipeline.attach({
      alertHistory: this.alertHistory,
      anomalyDetector: this.anomalyDetector,
      policyEngine: this.policyEngine,
    });

    this.runbookEngine.registerExecutor('wait', waitStepExecutor);
    this.runbookEngine.registerExecutor('condition', conditionalStepExecutor);
    this.runbookEngine.registerExecutor('scale', createScaleStepExecutor(this.scalingController, (name) => this.getAgentByName(name)));
    this.runbookEngine.registerExecutor('rebalance', createRebalanceStepExecutor(this.rebalanceController));

    const ctx: ControlPlaneContext = {
      router: this.apiRouter,
      node: null,
      observability: null,
      tokenManager: this.tokenManager,
      version: '0.14.1',
    };

    registerHealthRoutes(ctx);
    registerClusterRoutes(ctx);
    registerNodeRoutes(ctx);
    registerMetricsRoutes(ctx, this.metricsStore, this.metricsAggregator);
    registerTopologyRoutes(ctx, this.topologySnapshot, this.topologyDiff);
    registerAlertRoutes(ctx, this.alertHistory);
    registerIntrospectionRoutes(ctx, this.metricsStore, this.metricsAggregator);
    registerOperationsRoutes(ctx, this.rebalanceController, this.scalingController);
    registerChaosRoutes(ctx, this.chaosController);
    registerConfigRoutes(ctx, this.configController);
    registerConsumerRoutes(ctx, this.consumerRegistry, (name) => this.getAgentByName(name));
    registerServiceRoutes(ctx, this.serviceOrchestrator);
    registerPolicyRoutes(ctx, this.policyEngine, this.autoScaler);
    registerRunbookRoutes(ctx, this.runbookEngine);
    registerAlertingRoutes(ctx, this.alertPipeline, this.anomalyDetector);
    registerResourceRoutes(ctx, this.resourceProvider);

    this._ctx = ctx;
  }

  private _ctx: ControlPlaneContext;

  get port(): number {
    return this._port;
  }

  get token(): string {
    return this.config.tokenSecret;
  }

  getMetricsStore(): MetricsTimeSeriesStore {
    return this.metricsStore;
  }

  getAlertHistory(): AlertHistory {
    return this.alertHistory;
  }

  getChaosController(): ChaosController {
    return this.chaosController;
  }

  getConfigController(): ConfigController {
    return this.configController;
  }

  getRebalanceController(): RebalanceController {
    return this.rebalanceController;
  }

  getScalingController(): ScalingController {
    return this.scalingController;
  }

  getConsumerRegistry(): ConsumerRegistry {
    return this.consumerRegistry;
  }

  getServiceOrchestrator(): ManagedServiceOrchestrator {
    return this.serviceOrchestrator;
  }

  getPolicyEngine(): PolicyEngine {
    return this.policyEngine;
  }

  getAnomalyDetector(): AnomalyDetector {
    return this.anomalyDetector;
  }

  getAutoScaler(): AutoScaler {
    return this.autoScaler;
  }

  getRunbookEngine(): RunbookEngine {
    return this.runbookEngine;
  }

  getAlertPipeline(): AlertPipeline {
    return this.alertPipeline;
  }

  async start(): Promise<void> {
    if (this._started) return;

    this.node = await createNode({
      ...this.config.node,
      role: this.config.node.role ?? 'controlplane',
      autoStart: true,
    });

    this._ctx.node = this.node;

    this.metricsStore.start();

    const server = http.createServer((req, res) => this.handleRequest(req, res));
    this.server = server;

    this.wss = new WebSocket.Server({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      } catch {
        socket.destroy();
        return;
      }

      const token = url.searchParams.get('token');
      if (!token || !this.tokenManager.validate(token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const wss = this.wss;
      if (!wss) { socket.destroy(); return; }

      if (url.pathname === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.broadcaster.addClient(ws);
        });
      } else if (url.pathname === '/ws/agent') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleAgentConnection(ws);
        });
      } else {
        socket.destroy();
      }
    });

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

    if (this.config.managedServices) {
      await this.serviceOrchestrator.start();
    }

    this.policyEngine.start();
    this.anomalyDetector.start();
    this.autoScaler.start();

    this.startDashboardBroadcast();
    this._started = true;
  }

  async stop(): Promise<void> {
    if (!this._started) return;

    if (this.dashboardInterval) {
      clearInterval(this.dashboardInterval);
      this.dashboardInterval = null;
    }

    this.policyEngine.stop();
    this.anomalyDetector.stop();
    this.autoScaler.stop();
    await this.serviceOrchestrator.stop();
    this.metricsStore.stop();
    this.broadcaster.closeAll();

    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }

    if (this.server) {
      const srv = this.server;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
      });
      this.server = null;
    }

    if (this.node) {
      await this.node.stop();
      this.node = null;
    }

    this._ctx.node = null;
    this._ctx.observability = null;
    this._started = false;
  }

  isStarted(): boolean {
    return this._started;
  }

  getNode(): NodeHandle | null {
    return this.node;
  }

  getBroadcaster(): WebSocketBroadcaster {
    return this.broadcaster;
  }

  private handleAgentConnection(ws: WebSocket): void {
    const connectionId = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const agent = new ConsumerAgent(ws, this.consumerRegistry, connectionId);

    agent.on('registered', (entry) => {
      this.agents.set(entry.registration.name, agent);
      this.broadcaster.broadcast('consumer:registered', entry.status);
    });

    agent.on('disconnected', () => {
      if (agent.name) {
        this.agents.delete(agent.name);
        this.broadcaster.broadcast('consumer:disconnected', { name: agent.name });
      }
    });
  }

  private getAgentByName(name: string): ConsumerAgent | undefined {
    return this.agents.get(name);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const handled = applyCors(this.config.corsOrigins, req, res);
    if (handled) return;

    const url = req.url ?? '/';
    const pathname = url.split('?')[0];

    if (pathname.startsWith('/api/')) {
      if (pathname !== '/api/health' && !authMiddleware(this.tokenManager, req, res)) return;

      this.apiRouter.dispatch(req, res).then((matched) => {
        if (!matched) {
          sendJson(res, 404, { error: 'Not found' });
        }
      }).catch((err) => {
        console.error('[ControlPlane] API request failed:', err);
        sendJson(res, 500, { error: 'Internal server error' });
      });
      return;
    }

    if (serveStatic(req, res)) return;

    sendJson(res, 404, { error: 'Not found' });
  }

  private startDashboardBroadcast(): void {
    this.dashboardInterval = setInterval(() => {
      if (!this.node?.isRunning()) return;

      const membership = this.node.getMembership();
      const nodes = Array.from(membership.entries()).map(([id, entry]) => ({
        id,
        status: entry.status,
        address: entry.metadata?.address,
        role: entry.metadata?.role,
        region: entry.metadata?.region,
        zone: entry.zone ?? entry.metadata?.zone,
      }));

      this.broadcaster.broadcast('nodes', nodes);

      // Broadcast topology changes
      const graph = this.topologySnapshot.buildGraph(membership);
      const changes = this.topologyDiff.computeDiff(graph);
      if (changes.length > 0) {
        this.broadcaster.broadcast('topology:changed', changes);
        for (const change of changes) {
          if (change.type === 'node-removed' || change.type === 'zone-health-changed') {
            this.alertHistory.add(
              change.type === 'zone-health-changed' ? 'warning' : 'info',
              'health',
              change.type === 'zone-health-changed'
                ? `Zone ${change.zone} health changed: ${change.from} -> ${change.to}`
                : `Node ${change.nodeId} removed from cluster`,
            );
          }
        }
      }

      if (this.observability) {
        const dashboard = this.observability.getDashboard();
        this.broadcaster.broadcast('dashboard', dashboard);
      }
    }, this.config.dashboardRefreshMs);
  }
}
