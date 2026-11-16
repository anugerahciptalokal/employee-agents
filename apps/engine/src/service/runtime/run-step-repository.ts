import { randomUUID } from 'crypto';
import {
  STEP_KINDS,
  type RunStep,
  type StepKind,
  type StepStatus
} from '@employee-agents/contracts/contracts/service';
import type { ExecutionDatabase } from '../db/database';
import { transitionStep } from './transitions';

export type RunStepCreateErrorCode =
  | 'RUN_NOT_FOUND'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_NOT_IN_RUN'
  | 'VALIDATION_ERROR';

export interface RunStepCreateError {
  code: RunStepCreateErrorCode;
  message: string;
}

export type RunStepCreateResult =
  | {
      ok: true;
      value: RunStep;
    }
  | {
      ok: false;
      error: RunStepCreateError;
    };

export interface CreateRunStepInput {
  runId: string;
  planId: string;
  title: string;
  kind: StepKind;
  dependsOn?: string[];
}

function errorResult(
  code: RunStepCreateErrorCode,
  message: string
): RunStepCreateResult {
  return { ok: false, error: { code, message } };
}

export class RunStepRepository {
  constructor(private readonly database: ExecutionDatabase) {}

  public create(input: CreateRunStepInput): RunStepCreateResult {
    const title = input.title.trim();
    if (!title) {
      return errorResult('VALIDATION_ERROR', 'Run step title is required.');
    }

    if (!STEP_KINDS.includes(input.kind)) {
      return errorResult('VALIDATION_ERROR', `Unknown run step kind: ${input.kind}`);
    }

    return this.database.write((connection) => {
      const run = connection
        .prepare('SELECT id FROM runs WHERE id = ?')
        .get(input.runId);

      if (!run) {
        return errorResult('RUN_NOT_FOUND', `Run ${input.runId} was not found.`);
      }

      const plan = connection
        .prepare('SELECT run_id AS runId FROM plans WHERE id = ?')
        .get(input.planId) as { runId: string } | undefined;

      if (!plan) {
        return errorResult('PLAN_NOT_FOUND', `Plan ${input.planId} was not found.`);
      }

      if (plan.runId !== input.runId) {
        return errorResult(
          'PLAN_NOT_IN_RUN',
          `Plan ${input.planId} does not belong to run ${input.runId}.`
        );
      }

      const sequence = connection
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_steps WHERE plan_id = ?')
        .get(input.planId) as { seq: number };

      const step: RunStep = {
        id: randomUUID(),
        runId: input.runId,
        planId: input.planId,
        seq: sequence.seq + 1,
        title,
        kind: input.kind,
        status: 'pending',
        dependsOn: input.dependsOn ?? [],
        createdAt: Date.now()
      };

      connection
        .prepare(
          `INSERT INTO run_steps
            (id, run_id, plan_id, seq, title, kind, status, depends_on_json, created_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          step.id,
          step.runId,
          step.planId,
          step.seq,
          step.title,
          step.kind,
          step.status,
          JSON.stringify(step.dependsOn),
          step.createdAt,
          0
        );

      return { ok: true, value: step };
    });
  }

  public listByRun(runId: string): RunStep[] {
    const rows = this.database.read((connection) =>
      connection
        .prepare(
          `SELECT id, run_id AS runId, plan_id AS planId, seq, title, kind, status,
                  depends_on_json AS dependsOnJson, created_at AS createdAt
           FROM run_steps
           WHERE run_id = ?
           ORDER BY seq ASC`
        )
        .all(runId)
    ) as Array<{
      id: string;
      runId: string;
      planId: string;
      seq: number;
      title: string;
      kind: StepKind;
      status: StepStatus;
      dependsOnJson: string;
      createdAt: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      runId: row.runId,
      planId: row.planId,
      seq: row.seq,
      title: row.title,
      kind: row.kind,
      status: row.status,
      dependsOn: JSON.parse(row.dependsOnJson || '[]'),
      createdAt: row.createdAt
    }));
  }

  public updateStatus(
    stepId: string,
    expectedVersion: number,
    nextStatus: StepStatus
  ): { ok: true; value: RunStep & { version: number } } | { ok: false; error: { code: string; message: string } } {
    return this.database.write((connection) => {
      const row = connection
        .prepare(
          `SELECT id, run_id AS runId, plan_id AS planId, seq, title, kind, status,
                  depends_on_json AS dependsOnJson, created_at AS createdAt, version
           FROM run_steps
           WHERE id = ?`
        )
        .get(stepId) as
        | {
            id: string;
            runId: string;
            planId: string;
            seq: number;
            title: string;
            kind: StepKind;
            status: StepStatus;
            dependsOnJson: string;
            createdAt: number;
            version: number;
          }
        | undefined;

      if (!row) {
        return { ok: false, error: { code: 'STEP_NOT_FOUND', message: `Step ${stepId} was not found.` } };
      }

      if (row.version !== expectedVersion) {
        return {
          ok: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `Expected step version ${expectedVersion} but found ${row.version}.`
          }
        };
      }

      const currentStep: RunStep = {
        id: row.id,
        runId: row.runId,
        planId: row.planId,
        seq: row.seq,
        title: row.title,
        kind: row.kind,
        status: row.status,
        dependsOn: JSON.parse(row.dependsOnJson || '[]'),
        createdAt: row.createdAt
      };

      const transitioned = transitionStep(currentStep, nextStatus);
      if (!transitioned.ok) {
        return {
          ok: false,
          error: {
            code: transitioned.error.code,
            message: transitioned.error.message
          }
        };
      }

      const nextVersion = row.version + 1;
      const updated = connection
        .prepare('UPDATE run_steps SET status = ?, version = ? WHERE id = ? AND version = ?')
        .run(nextStatus, nextVersion, stepId, expectedVersion);

      if (updated.changes !== 1) {
        return {
          ok: false,
          error: { code: 'VERSION_CONFLICT', message: `Concurrent modification on step ${stepId}.` }
        };
      }

      return { ok: true, value: { ...transitioned.value, version: nextVersion } };
    });
  }
}
