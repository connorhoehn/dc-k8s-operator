import { CONTROL_METHODS } from '../AgentProtocol';
import { ConsumerAgent } from '../ConsumerAgent';

export interface ScaleParams {
  targetCount: number;
  graceful?: boolean;
  drainTimeout?: number;
}

export interface ScaleResult {
  previousCount: number;
  newCount: number;
  pidsAdded: number[];
  pidsStopped: number[];
}

export async function executeScale(agent: ConsumerAgent, params: ScaleParams): Promise<ScaleResult> {
  const result = await agent.sendCommand(CONTROL_METHODS.SCALE, params as unknown as Record<string, unknown>);
  return result as ScaleResult;
}
