import { CONTROL_METHODS } from '../AgentProtocol';
import { ConsumerAgent } from '../ConsumerAgent';

export interface RestartParams {
  rolling?: boolean;
  delayMs?: number;
  signal?: string;
}

export interface RestartResult {
  restarted: number;
  duration: number;
}

export async function executeRestart(agent: ConsumerAgent, params: RestartParams): Promise<RestartResult> {
  const result = await agent.sendCommand(CONTROL_METHODS.RESTART, params as unknown as Record<string, unknown>);
  return result as RestartResult;
}
