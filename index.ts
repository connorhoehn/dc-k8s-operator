// ControlPlaneServer removed — use K8s operator + Helm charts.
// DependencyManager is deprecated — use Helm resource_deps / K8s init containers.
export { DependencyManager } from './agent/DependencyManager';

// K8s-native operator — exposed via src/controlplane/operator/index.ts
export * from './operator/index';

// Removed in k8s-cleanup wave — K8s-native replacements:
// ControlPlaneConfig / ApiRouter / WebSocketBroadcaster / TokenManager  → K8s API server + ServiceAccount tokens
// MetricsTimeSeriesStore / MetricsAggregator                            → Prometheus TSDB + recording rules
// AlertHistory / AlertPipeline / WebhookSender                         → K8s Events + Alertmanager
// PolicyEngine / AnomalyDetector / AutoScaler                          → PrometheusRule + ScalingPolicy CRs
// TopologySnapshot / TopologyDiff                                       → kubectl get clustermembers.distributed-core.dev
// ChaosController / ConfigController / RebalanceController              → ChaosPolicy CR / ConfigMap / rollout restart
// ScalingController                                                     → kubectl scale / HPA / ScalingPolicy CR
// ConsumerRegistry / ConsumerAgent / AgentProtocol / SidecarAgent       → Workload CR + operator lifecycle
// ProcessManager                                                        → K8s Pod lifecycle
// ManagedServiceOrchestrator / RedisServer / SqsHttpServer              → K8s StatefulSets + Helm subcharts
// RunbookEngine                                                         → RunbookController creating K8s Jobs
