import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';
import { PrometheusHttpExporter } from '../monitoring/metrics/PrometheusExporter';
import type { ControllerMetrics } from '../controlplane/k8s/operator/Controller';

export interface OperatorMetricsServerOptions {
  /** TCP port. Matches controller-runtime default and Tiltfile PORTS['operator-metrics']. */
  port?: number;
  /** Bind address. Default: '0.0.0.0'. */
  host?: string;
}

export interface ControllerMetricSource {
  name: string;
  metrics(): ControllerMetrics;
}

/**
 * Metrics server for the distributed-core operator.
 *
 * Mirrors the controller-runtime metrics.Server pattern: a dedicated HTTP
 * listener on port 8081 serving /metrics in Prometheus text format.
 *
 * The server owns its MetricsRegistry so reconcilers can register their own
 * gauges and counters against it via getRegistry().
 *
 * Usage:
 *   const ms = new OperatorMetricsServer({ port: 8081 });
 *   await ms.start();
 *   // register reconciler metrics
 *   ms.getRegistry().gauge('workload_reconcile_errors', { controller: 'WorkloadController' }, 0);
 *   // ... on shutdown:
 *   await ms.stop();
 */
export class OperatorMetricsServer {
  private readonly registry: MetricsRegistry;
  private readonly exporter: PrometheusHttpExporter;
  private readonly controllers: ControllerMetricSource[] = [];
  private scrapeInterval: ReturnType<typeof setInterval> | null = null;

  constructor(options: OperatorMetricsServerOptions = {}) {
    this.registry = new MetricsRegistry('dcore-operator', { namespace: 'dcore' });
    this.exporter = new PrometheusHttpExporter(this.registry, {
      port: options.port ?? 8081,
      host: options.host ?? '0.0.0.0',
      path: '/metrics',
    });
    // Leader status gauge — set to 1 when this instance holds the leader lease.
    this.registry.gauge('leader_status', {}, 0, 'Whether this operator instance is the current leader (1=leader)');
  }

  /** Register a controller whose metrics will be scraped on each /metrics request. */
  registerController(source: ControllerMetricSource): void {
    this.controllers.push(source);
  }

  /** Set leader status (1 = leader, 0 = follower). */
  setLeader(isLeader: boolean): void {
    this.registry.gauge('leader_status', {}, isLeader ? 1 : 0);
  }

  /** Start the HTTP listener. Safe to call once. */
  async start(): Promise<void> {
    // Scrape controller metrics every 5 s to keep the registry current.
    this.scrapeInterval = setInterval(() => this.scrapeControllers(), 5_000);
    await this.exporter.start();
  }

  /** Stop the HTTP listener gracefully. */
  async stop(): Promise<void> {
    if (this.scrapeInterval) {
      clearInterval(this.scrapeInterval);
      this.scrapeInterval = null;
    }
    await this.exporter.stop();
  }

  /** The actual bound port (populated after start()). */
  get port(): number {
    return this.exporter.port;
  }

  /** Access the underlying registry to register reconciler metrics. */
  getRegistry(): MetricsRegistry {
    return this.registry;
  }

  private scrapeControllers(): void {
    for (const src of this.controllers) {
      const m = src.metrics();
      const labels = { controller: src.name };
      this.registry.counter('reconcile_total', labels, m.reconcileTotal, 'Total reconcile attempts per controller');
      this.registry.counter('reconcile_errors_total', labels, m.reconcileErrors, 'Total failed reconciles per controller');
      this.registry.gauge('workqueue_depth', labels, m.queueDepth, 'Current workqueue depth per controller');
    }
  }
}
