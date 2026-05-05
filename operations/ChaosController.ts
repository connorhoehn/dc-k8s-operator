import { ChaosInjector } from '../../diagnostics/ChaosInjector';

export type ChaosScenarioType =
  | 'network-latency'
  | 'packet-loss'
  | 'network-partition'
  | 'node-crash'
  | 'memory-pressure'
  | 'cpu-stress'
  | 'message-drop'
  | 'message-corruption'
  | 'message-duplication';

export interface ChaosInjectRequest {
  type: ChaosScenarioType;
  params: Record<string, unknown>;
}

export interface ChaosStatus {
  armed: boolean;
  active: boolean;
  scenarios: string[];
  statistics: {
    totalStarted: number;
    activeCount: number;
    totalDropped: number;
  };
}

export class ChaosController {
  private injector: ChaosInjector | null = null;
  private _armed = false;

  attach(injector: ChaosInjector): void {
    this.injector = injector;
  }

  arm(): void {
    if (!this.injector) return;
    this.injector.start();
    this._armed = true;
  }

  disarm(): void {
    if (!this.injector) return;
    this.injector.stop();
    this._armed = false;
  }

  isArmed(): boolean {
    return this._armed;
  }

  async inject(request: ChaosInjectRequest): Promise<{ success: boolean; error?: string }> {
    if (!this.injector) return { success: false, error: 'No ChaosInjector attached' };
    if (!this._armed) return { success: false, error: 'ChaosInjector is not armed' };

    try {
      switch (request.type) {
        case 'network-latency':
          await this.injector.injectNetworkLatency(request.params['latencyMs'] as number);
          break;
        case 'packet-loss':
          await this.injector.injectPacketLoss(request.params['lossRate'] as number);
          break;
        case 'network-partition':
          await this.injector.injectNetworkPartition(request.params['nodeIds'] as string[]);
          break;
        case 'node-crash':
          await this.injector.injectNodeCrash(request.params['nodeId'] as string);
          break;
        case 'memory-pressure':
          await this.injector.injectMemoryPressure(
            request.params['nodeId'] as string,
            request.params['pressureLevel'] as number,
          );
          break;
        case 'cpu-stress':
          await this.injector.injectCpuStress(
            request.params['nodeId'] as string,
            request.params['cpuLoad'] as number,
          );
          break;
        case 'message-drop':
          await this.injector.injectMessageDrop(request.params['dropRate'] as number);
          break;
        case 'message-corruption':
          await this.injector.injectMessageCorruption(request.params['corruptionRate'] as number);
          break;
        case 'message-duplication':
          await this.injector.injectMessageDuplication(request.params['duplicationRate'] as number);
          break;
        default:
          return { success: false, error: `Unknown scenario type: ${request.type}` };
      }
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async stopScenario(type: string): Promise<{ success: boolean }> {
    if (!this.injector) return { success: false };
    await this.injector.stopScenario(type);
    return { success: true };
  }

  async stopAll(): Promise<{ success: boolean; stopped: number }> {
    if (!this.injector) return { success: false, stopped: 0 };
    const count = this.injector.getActiveScenarios().length;
    await this.injector.stopAll();
    return { success: true, stopped: count };
  }

  getStatus(): ChaosStatus {
    if (!this.injector) {
      return { armed: false, active: false, scenarios: [], statistics: { totalStarted: 0, activeCount: 0, totalDropped: 0 } };
    }

    const stats = this.injector.getStatistics();
    return {
      armed: this._armed,
      active: this.injector.isActive(),
      scenarios: this.injector.getActiveScenarios(),
      statistics: {
        totalStarted: stats.totalScenariosStarted,
        activeCount: stats.activeScenariosCount,
        totalDropped: stats.totalScenariosDropped,
      },
    };
  }
}
