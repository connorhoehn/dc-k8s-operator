import { RunbookStep, StepResult, ExecutionContext, StepExecutor } from '../RunbookEngine';
import { RebalanceController } from '../../operations/RebalanceController';

export function createRebalanceStepExecutor(rebalanceController: RebalanceController): StepExecutor {
  return async (step: RunbookStep, _context: ExecutionContext): Promise<StepResult> => {
    const start = Date.now();
    const reason = (step.params.reason as string) || 'runbook';

    const result = rebalanceController.triggerRebalance(reason);

    if (!result.success) {
      return {
        stepId: step.id,
        status: 'failed',
        duration: Date.now() - start,
        error: result.error,
      };
    }

    return {
      stepId: step.id,
      status: 'success',
      duration: Date.now() - start,
      output: { triggered: true, reason },
    };
  };
}
