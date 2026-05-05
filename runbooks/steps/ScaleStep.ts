import { RunbookStep, StepResult, ExecutionContext, StepExecutor } from '../RunbookEngine';
import { ScalingController } from '../../operations/ScalingController';
import { ConsumerAgent } from '../../consumers/ConsumerAgent';

export function createScaleStepExecutor(
  scalingController: ScalingController,
  getAgent: (name: string) => ConsumerAgent | undefined,
): StepExecutor {
  return async (step: RunbookStep, _context: ExecutionContext): Promise<StepResult> => {
    const start = Date.now();
    const action = (step.params.action as 'scale-up' | 'scale-down') || 'scale-up';
    const count = (step.params.count as number) || 1;
    const consumer = step.params.consumer as string | undefined;

    const intentIndex = scalingController.recordIntent({ action, count });

    if (!consumer) {
      return {
        stepId: step.id,
        status: 'failed',
        duration: Date.now() - start,
        error: 'Missing required parameter: consumer',
      };
    }

    const agent = getAgent(consumer);
    if (!agent) {
      return {
        stepId: step.id,
        status: 'failed',
        duration: Date.now() - start,
        error: `Consumer "${consumer}" not connected`,
      };
    }

    try {
      await agent.sendCommand('control.scale', { action, count });
      scalingController.markApplied(intentIndex);
      return {
        stepId: step.id,
        status: 'success',
        duration: Date.now() - start,
        output: { action, count, consumer, dispatched: true },
      };
    } catch (err) {
      return {
        stepId: step.id,
        status: 'failed',
        duration: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}
