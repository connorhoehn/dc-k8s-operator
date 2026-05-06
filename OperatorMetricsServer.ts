import { MetricsRegistry } from '../monitoring/metrics/MetricsRegistry';
import { PrometheusHttpExporter } from '../monitoring/metrics/PrometheusExporter';

export interface OperatorMetricsServerOptions {
  /** TCP port. Matches controller-runtime default and Tiltfile PORTS['operator-metrics']. */
  port?: number;
  /** Bind address. Default: '0.0.0.0'. */
  host?: string;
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

  constructor(options: OperatorMetricsServerOptions = {}) {
    this.registry = new MetricsRegistry('dcore-operator', { namespace: 'dcore' });
    this.exporter = new PrometheusHttpExporter(this.registry, {
      port: options.port ?? 8081,
      host: options.host ?? '0.0.0.0',
      path: '/metrics',
    });
  }

  /** Start the HTTP listener. Safe to call once. */
  async start(): Promise<void> {
    await this.exporter.start();
  }

  /** Stop the HTTP listener gracefully. */
  async stop(): Promise<void> {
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
}
