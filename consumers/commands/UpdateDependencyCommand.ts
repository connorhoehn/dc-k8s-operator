import { CONTROL_METHODS } from '../AgentProtocol';
import { ConsumerAgent } from '../ConsumerAgent';

export interface UpdateDependencyParams {
  packages?: string[];
  all?: boolean;
  registry?: string;
}

export interface UpdateDependencyResult {
  updated: string[];
  duration: number;
  stdout: string;
  exitCode: number;
}

export async function executeUpdateDependency(
  agent: ConsumerAgent,
  params: UpdateDependencyParams,
): Promise<UpdateDependencyResult> {
  const result = await agent.sendCommand(
    CONTROL_METHODS.UPDATE_DEPENDENCY,
    params as unknown as Record<string, unknown>,
  );
  return result as UpdateDependencyResult;
}
