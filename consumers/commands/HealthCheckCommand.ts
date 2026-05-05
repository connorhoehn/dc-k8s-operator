import { CONTROL_METHODS } from '../AgentProtocol';
import { ConsumerAgent } from '../ConsumerAgent';
import { AgentHealthReport } from '../AgentProtocol';

export async function executeHealthCheck(agent: ConsumerAgent): Promise<AgentHealthReport> {
  const result = await agent.sendCommand(CONTROL_METHODS.HEALTH_CHECK);
  return result as AgentHealthReport;
}
