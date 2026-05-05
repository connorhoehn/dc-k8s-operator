import { RunbookStep, StepResult, ExecutionContext, StepExecutor } from '../RunbookEngine';
import { ScalingController } from '../../operations/ScalingController';

export function createScaleStepExecutor(scalingController: ScalingController): StepExecutor {
  return async (step: RunbookStep, _context: ExecutionContext): Promise<StepResult> => {
    const start = Date.now();
    const action = (step.params.action as 'scale-up' | 'scale-down') || 'scale-up';
    const count = (step.params.count as number) || 1;

    scalingController.recordIntent({ action, count });

    return {
      stepId: step.id,
      status: 'success',
      duration: Date.now() - start,
      output: { action, count, recorded: true },
    };
  };
}
