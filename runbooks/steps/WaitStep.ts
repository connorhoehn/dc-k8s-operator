import { RunbookStep, StepResult, ExecutionContext, StepExecutor } from '../RunbookEngine';

export const waitStepExecutor: StepExecutor = async (step: RunbookStep, _context: ExecutionContext): Promise<StepResult> => {
  const durationMs = (step.params.durationMs as number) || 1000;
  const start = Date.now();

  await new Promise((resolve) => setTimeout(resolve, durationMs));

  return {
    stepId: step.id,
    status: 'success',
    duration: Date.now() - start,
    output: { waited: durationMs },
  };
};
