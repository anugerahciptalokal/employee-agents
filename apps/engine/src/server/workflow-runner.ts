import type { WorkspaceDatabase, WorkflowRecord, WorkflowRunRecord } from '../core/db';
import { computeNextRoutineRunAt } from './routine-schedule';

const MAX_CONSECUTIVE_FAILURES = 5;

export interface WorkflowDagStep {
  id: string;
  agentId: string;
  prompt: string;
  dependsOn?: string[];
  maxRetries?: number;
}

export interface WorkflowDagExecutionResult {
  success: boolean;
  outputs: Record<string, string>;
  failedStepId?: string;
  error?: string;
}

/**
 * Executes due scheduled workflows stored in SQLite, supports multi-step DAG execution,
 * and supports multi-tenant workspace database ticks.
 */
export class WorkflowScheduler {
  private readonly db: WorkspaceDatabase;
  private readonly executeWorkflow: (workflow: WorkflowRecord) => Promise<void>;
  private running = false;

  constructor(
    db: WorkspaceDatabase,
    executeWorkflow: (workflow: WorkflowRecord) => Promise<void>
  ) {
    this.db = db;
    this.executeWorkflow = executeWorkflow;
  }

  public async runDueWorkflows(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.runDueForDatabase(this.db, this.executeWorkflow, now);
    } finally {
      this.running = false;
    }
  }

  public async runDueWorkflowsForTenants(
    tenants: Array<{
      db: WorkspaceDatabase;
      execute: (workflow: WorkflowRecord) => Promise<void>;
    }>,
    now = Date.now()
  ): Promise<number> {
    let total = 0;
    for (const tenant of tenants) {
      total += await this.runDueForDatabase(tenant.db, tenant.execute, now);
    }
    return total;
  }

  public async runWorkflowNow(
    workflow: WorkflowRecord,
    targetDb: WorkspaceDatabase = this.db,
    executor: (wf: WorkflowRecord) => Promise<void> = this.executeWorkflow,
    now = Date.now()
  ): Promise<WorkflowRunRecord> {
    const run = targetDb.startWorkflowRun(workflow, 'manual');
    try {
      await executor(workflow);
      targetDb.finishWorkflowRun(run.id, 'success');
      targetDb.markWorkflowRun(workflow.id, now, workflow.nextRunAt, {
        status: 'success',
        error: null,
        consecutiveFailures: 0
      });
      return { ...run, status: 'success', finishedAt: Date.now() };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      targetDb.finishWorkflowRun(run.id, 'error', errorMessage);
      targetDb.markWorkflowRun(workflow.id, now, workflow.nextRunAt, {
        status: 'error',
        error: errorMessage,
        consecutiveFailures: workflow.consecutiveFailures + 1
      });
      return { ...run, status: 'error', finishedAt: Date.now(), error: errorMessage };
    }
  }

  private async runDueForDatabase(
    targetDb: WorkspaceDatabase,
    executor: (workflow: WorkflowRecord) => Promise<void>,
    now: number
  ): Promise<number> {
    let count = 0;
    const due = targetDb
      .listWorkflows()
      .filter((wf) => wf.enabled && wf.nextRunAt <= now);

    for (const wf of due) {
      const nextRunAt = computeNextRoutineRunAt(wf, now);
      const run = targetDb.startWorkflowRun(wf, 'scheduled');
      try {
        await executor(wf);
        targetDb.finishWorkflowRun(run.id, 'success');
        targetDb.markWorkflowRun(wf.id, now, nextRunAt, {
          status: 'success',
          error: null,
          consecutiveFailures: 0
        });
        count += 1;
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        const failures = (wf.consecutiveFailures ?? 0) + 1;
        const shouldAutoPause = failures >= MAX_CONSECUTIVE_FAILURES;
        targetDb.finishWorkflowRun(run.id, 'error', errorMessage);
        // Advance nextRunAt so a failing routine does not hot-loop every tick, and auto-pause after threshold
        targetDb.markWorkflowRun(wf.id, now, nextRunAt, {
          status: 'error',
          error: errorMessage,
          consecutiveFailures: failures,
          enabled: shouldAutoPause ? false : undefined
        });
      }
    }
    return count;
  }

  /**
   * Executes a multi-step DAG in topological dependency order with bounded retries.
   */
  public async executeDagSteps(
    steps: WorkflowDagStep[],
    runStep: (step: WorkflowDagStep, dependencyOutputs: Record<string, string>) => Promise<string>
  ): Promise<WorkflowDagExecutionResult> {
    const remaining = new Map<string, WorkflowDagStep>(steps.map((s) => [s.id, s]));
    const completed = new Set<string>();
    const outputs: Record<string, string> = {};

    while (remaining.size > 0) {
      const ready = Array.from(remaining.values()).filter((step) =>
        (step.dependsOn || []).every((depId) => completed.has(depId))
      );

      if (ready.length === 0) {
        return {
          success: false,
          outputs,
          error: 'Workflow DAG contains a cycle or missing dependency.'
        };
      }

      for (const step of ready) {
        remaining.delete(step.id);
      }

      const waveResults = await Promise.all(
        ready.map(async (step) => {
          const maxRetries = Math.max(0, step.maxRetries ?? 0);
          let attempt = 0;
          let lastErr: unknown;

          while (attempt <= maxRetries) {
            try {
              const depOutputs: Record<string, string> = {};
              for (const depId of step.dependsOn || []) {
                if (outputs[depId] !== undefined) {
                  depOutputs[depId] = outputs[depId];
                }
              }
              const output = await runStep(step, depOutputs);
              return { stepId: step.id, ok: true as const, output };
            } catch (err) {
              lastErr = err;
              attempt += 1;
            }
          }

          return {
            stepId: step.id,
            ok: false as const,
            error: lastErr instanceof Error ? lastErr.message : String(lastErr)
          };
        })
      );

      for (const res of waveResults) {
        if (!res.ok) {
          return {
            success: false,
            outputs,
            failedStepId: res.stepId,
            error: res.error
          };
        }
        outputs[res.stepId] = res.output;
        completed.add(res.stepId);
      }
    }

    return { success: true, outputs };
  }
}
