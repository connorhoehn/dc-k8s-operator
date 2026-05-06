/**
 * @deprecated since v0.14.2 — RunbookEngine and the step library (ScaleStep,
 * RebalanceStep, WaitStep, ConditionalStep) are replaced by the RunbookController
 * which creates K8s Jobs from Runbook CRs (hub#R2 + R7). Files will be removed
 * in hub#1647.
 */
import { EventEmitter } from 'events';

export interface RunbookDefinition {
  id: string;
  name: string;
  description?: string;
  steps: RunbookStep[];
  createdAt: number;
  updatedAt: number;
}

export interface RunbookStep {
  id: string;
  type: string;
  params: Record<string, unknown>;
  onFailure?: 'abort' | 'continue' | 'retry';
  maxRetries?: number;
}

export interface RunbookExecution {
  id: string;
  runbookId: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  currentStep: number;
  startedAt: number;
  completedAt: number | null;
  stepResults: StepResult[];
  error?: string;
}

export interface StepResult {
  stepId: string;
  status: 'success' | 'failed' | 'skipped';
  duration: number;
  output?: unknown;
  error?: string;
}

export type StepExecutor = (step: RunbookStep, context: ExecutionContext) => Promise<StepResult>;

export interface ExecutionContext {
  runbookId: string;
  executionId: string;
  variables: Record<string, unknown>;
}

export class RunbookEngine extends EventEmitter {
  private readonly runbooks = new Map<string, RunbookDefinition>();
  private readonly executions: RunbookExecution[] = [];
  private readonly executors = new Map<string, StepExecutor>();
  private readonly maxExecutions = 100;
  private nextExecId = 1;

  registerExecutor(type: string, executor: StepExecutor): void {
    this.executors.set(type, executor);
  }

  addRunbook(runbook: RunbookDefinition): void {
    this.runbooks.set(runbook.id, runbook);
    this.emit('runbook:added', runbook);
  }

  removeRunbook(id: string): boolean {
    const removed = this.runbooks.delete(id);
    if (removed) this.emit('runbook:removed', id);
    return removed;
  }

  getRunbook(id: string): RunbookDefinition | undefined {
    return this.runbooks.get(id);
  }

  getRunbooks(): RunbookDefinition[] {
    return Array.from(this.runbooks.values());
  }

  getExecutions(limit = 20): RunbookExecution[] {
    return this.executions.slice(-limit).reverse();
  }

  getExecution(id: string): RunbookExecution | undefined {
    return this.executions.find((e) => e.id === id);
  }

  async execute(runbookId: string, variables?: Record<string, unknown>): Promise<RunbookExecution> {
    const runbook = this.runbooks.get(runbookId);
    if (!runbook) throw new Error(`Runbook "${runbookId}" not found`);

    const executionId = `exec-${this.nextExecId++}`;
    const execution: RunbookExecution = {
      id: executionId,
      runbookId,
      status: 'running',
      currentStep: 0,
      startedAt: Date.now(),
      completedAt: null,
      stepResults: [],
    };

    this.recordExecution(execution);
    this.emit('execution:started', execution);

    const context: ExecutionContext = {
      runbookId,
      executionId,
      variables: variables ?? {},
    };

    for (let i = 0; i < runbook.steps.length; i++) {
      if (execution.status === 'aborted') break;

      execution.currentStep = i;
      const step = runbook.steps[i];
      const executor = this.executors.get(step.type);

      if (!executor) {
        const result: StepResult = {
          stepId: step.id,
          status: 'failed',
          duration: 0,
          error: `No executor registered for step type "${step.type}"`,
        };
        execution.stepResults.push(result);

        if (step.onFailure === 'abort' || !step.onFailure) {
          execution.status = 'failed';
          execution.error = result.error;
          break;
        }
        continue;
      }

      const result = await this.executeStep(step, executor, context);
      execution.stepResults.push(result);

      if (result.status === 'failed') {
        if (step.onFailure === 'abort' || !step.onFailure) {
          execution.status = 'failed';
          execution.error = result.error;
          break;
        }
      }
    }

    if (execution.status === 'running') {
      execution.status = 'completed';
    }
    execution.completedAt = Date.now();
    this.emit('execution:completed', execution);
    return execution;
  }

  abort(executionId: string): boolean {
    const execution = this.executions.find((e) => e.id === executionId);
    if (!execution || execution.status !== 'running') return false;
    execution.status = 'aborted';
    execution.completedAt = Date.now();
    this.emit('execution:aborted', execution);
    return true;
  }

  private async executeStep(step: RunbookStep, executor: StepExecutor, context: ExecutionContext): Promise<StepResult> {
    const retries = step.maxRetries ?? 0;

    for (let attempt = 0; attempt <= retries; attempt++) {
      const start = Date.now();
      try {
        const result = await executor(step, context);
        return result;
      } catch (err) {
        if (attempt === retries) {
          return {
            stepId: step.id,
            status: 'failed',
            duration: Date.now() - start,
            error: (err as Error).message,
          };
        }
      }
    }

    return { stepId: step.id, status: 'failed', duration: 0, error: 'Unknown error' };
  }

  private recordExecution(execution: RunbookExecution): void {
    this.executions.push(execution);
    if (this.executions.length > this.maxExecutions) {
      this.executions.shift();
    }
  }
}
