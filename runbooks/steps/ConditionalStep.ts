import { RunbookStep, StepResult, ExecutionContext, StepExecutor } from '../RunbookEngine';

export const conditionalStepExecutor: StepExecutor = async (step: RunbookStep, context: ExecutionContext): Promise<StepResult> => {
  const start = Date.now();
  const variable = step.params.variable as string;
  const operator = step.params.operator as string;
  const expected = step.params.value;

  const actual = context.variables[variable];

  let conditionMet = false;
  switch (operator) {
    case 'eq': conditionMet = actual === expected; break;
    case 'neq': conditionMet = actual !== expected; break;
    case 'gt': conditionMet = (actual as number) > (expected as number); break;
    case 'lt': conditionMet = (actual as number) < (expected as number); break;
    case 'exists': conditionMet = actual !== undefined; break;
    default: conditionMet = false;
  }

  if (!conditionMet) {
    return {
      stepId: step.id,
      status: 'failed',
      duration: Date.now() - start,
      error: `Condition not met: ${variable} ${operator} ${expected} (actual: ${actual})`,
    };
  }

  return {
    stepId: step.id,
    status: 'success',
    duration: Date.now() - start,
    output: { conditionMet, variable, actual },
  };
};
