import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import type { WorkspaceDatabase } from '../../core/db';
import {
  formatRoutineScheduleSummary,
  type RoutineScheduleType,
  type RoutineTargetType
} from '../routine-schedule';
import { resolveRoutinePolicy } from '../engine-hooks';

const MIN_INTERVAL_MINUTES = 1;
const DEFAULT_MAX_WORKFLOWS_PER_WORKSPACE = 25;

export interface CronjobToolResult {
  ok: boolean;
  workflowId?: string;
  output: string;
}

export const CRONJOB_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'cronjob_manage',
      description:
        'Create, list, pause, resume, or delete recurring scheduled routines for an agent or channel in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'list', 'pause', 'resume', 'delete'],
            description: 'Scheduled routine action to perform.'
          },
          id: {
            type: 'string',
            description: 'Routine ID (required for pause, resume, delete).'
          },
          name: {
            type: 'string',
            description: 'Human-readable name for the routine (required for create).'
          },
          prompt: {
            type: 'string',
            description: 'Instruction prompt executed each time the routine fires (required for create).'
          },
          target_type: {
            type: 'string',
            enum: ['agent', 'channel'],
            description: 'Target scope: "agent" (DM) or "channel" (group). Defaults to "agent".'
          },
          target_id: {
            type: 'string',
            description: 'Target agent ID or channel ID. Defaults to the current agent ID when target_type is "agent".'
          },
          schedule_type: {
            type: 'string',
            enum: ['interval', 'daily', 'weekdays', 'weekly'],
            description: 'Schedule cadence. Defaults to "interval".'
          },
          interval_minutes: {
            type: 'number',
            description: 'Recurrence interval in minutes (minimum 1 minute, required when schedule_type is "interval").'
          },
          schedule_time: {
            type: 'string',
            description: '24-hour clock time "HH:MM" for daily, weekdays, or weekly schedules (e.g. "09:00").'
          },
          schedule_day_of_week: {
            type: 'number',
            description: 'Day of week (0=Sunday .. 6=Saturday) for weekly schedules.'
          },
          timezone: {
            type: 'string',
            description: 'IANA timezone (e.g. "Asia/Jakarta", "UTC"). Defaults to "UTC".'
          }
        },
        required: ['action']
      }
    }
  }
];

export function executeCronjobTool(params: {
  db: WorkspaceDatabase;
  agentId: string;
  workspaceRoot?: string;
  args: Record<string, unknown>;
  maxWorkflowsPerWorkspace?: number;
}): CronjobToolResult {
  const action = typeof params.args.action === 'string' ? params.args.action.trim().toLowerCase() : 'list';
  const routinePolicy = resolveRoutinePolicy({
    workspaceRoot: params.workspaceRoot,
    agentId: params.agentId
  });
  const maxQuota = params.maxWorkflowsPerWorkspace ?? routinePolicy.maxRoutines ?? DEFAULT_MAX_WORKFLOWS_PER_WORKSPACE;

  const isOwnedByAgent = (wf: { agentId?: string; targetType: string; targetId: string }): boolean =>
    wf.agentId === params.agentId ||
    (wf.targetType === 'agent' && wf.targetId === params.agentId);

  if (action === 'list') {
    const workflows = params.db.listWorkflows().filter(isOwnedByAgent);
    if (workflows.length === 0) {
      return { ok: true, output: '[cronjob_manage] No scheduled routines configured.' };
    }
    const lines = workflows.map((wf) => {
      const state = wf.enabled ? 'active' : 'paused';
      const summary = formatRoutineScheduleSummary(wf);
      const target = `${wf.targetType}:${wf.targetId}`;
      return `- [${state}] ${wf.name} (id: ${wf.id}, ${summary}, target: ${target})`;
    });
    return {
      ok: true,
      output: `[cronjob_manage] Scheduled routines (${workflows.length}):\n${lines.join('\n')}`
    };
  }

  if (action === 'create') {
    const name = typeof params.args.name === 'string' ? params.args.name.trim() : '';
    const prompt = typeof params.args.prompt === 'string' ? params.args.prompt.trim() : '';
    const rawTargetType = typeof params.args.target_type === 'string' ? params.args.target_type.trim().toLowerCase() : 'agent';
    const targetType: RoutineTargetType = rawTargetType === 'channel' ? 'channel' : 'agent';
    const targetId =
      typeof params.args.target_id === 'string' && params.args.target_id.trim()
        ? params.args.target_id.trim()
        : params.agentId;

    const rawScheduleType =
      typeof params.args.schedule_type === 'string' ? params.args.schedule_type.trim().toLowerCase() : 'interval';
    const scheduleType: RoutineScheduleType =
      rawScheduleType === 'daily' || rawScheduleType === 'weekdays' || rawScheduleType === 'weekly'
        ? rawScheduleType
        : 'interval';
    const intervalMinutes =
      typeof params.args.interval_minutes === 'number' ? params.args.interval_minutes : Number.NaN;
    const scheduleTime = typeof params.args.schedule_time === 'string' ? params.args.schedule_time.trim() : undefined;
    const scheduleDayOfWeek =
      typeof params.args.schedule_day_of_week === 'number' ? params.args.schedule_day_of_week : undefined;
    const timezone = typeof params.args.timezone === 'string' ? params.args.timezone.trim() : undefined;

    if (!name || !prompt) {
      return {
        ok: false,
        output: '[cronjob_manage] Error: name and prompt are required for action="create".'
      };
    }
    if (targetType === 'channel' && !routinePolicy.allowChannelTarget) {
      return {
        ok: false,
        output:
          '[cronjob_manage] Error: channel-targeted scheduled routines are not enabled in this workspace.'
      };
    }
    if (targetType === 'channel' && (!params.args.target_id || !String(params.args.target_id).trim())) {
      return {
        ok: false,
        output: '[cronjob_manage] Error: target_id (channel ID) is required when target_type="channel".'
      };
    }
    if (scheduleType === 'interval' && (!Number.isFinite(intervalMinutes) || intervalMinutes < MIN_INTERVAL_MINUTES)) {
      return {
        ok: false,
        output: `[cronjob_manage] Error: minimum interval is ${MIN_INTERVAL_MINUTES} minute.`
      };
    }

    const existing = params.db.listWorkflows();
    if (existing.length >= maxQuota) {
      return {
        ok: false,
        output: `[cronjob_manage] Error: workspace scheduled routine quota limit (${maxQuota}) reached.`
      };
    }

    const created = params.db.createWorkflow({
      name,
      targetType,
      targetId,
      agentId: targetType === 'agent' ? targetId : params.agentId,
      prompt,
      scheduleType,
      scheduleTime,
      scheduleDayOfWeek,
      timezone,
      intervalMs:
        scheduleType === 'interval'
          ? Math.floor(intervalMinutes * 60_000)
          : 86_400_000,
      enabled: true
    });

    return {
      ok: true,
      workflowId: created.id,
      output: `[cronjob_manage] Created routine "${created.name}" (id: ${created.id}, ${formatRoutineScheduleSummary(created)}, target: ${created.targetType}:${created.targetId}).`
    };
  }

  if (action === 'pause' || action === 'resume') {
    const id = typeof params.args.id === 'string' ? params.args.id.trim() : '';
    if (!id) {
      return { ok: false, output: `[cronjob_manage] Error: id is required for action="${action}".` };
    }
    const targetWorkflow = params.db.listWorkflows().find((wf) => wf.id === id);
    if (!targetWorkflow || !isOwnedByAgent(targetWorkflow)) {
      return { ok: false, output: `[cronjob_manage] Error: scheduled task "${id}" not found.` };
    }
    const updated = params.db.setWorkflowEnabled(id, action === 'resume');
    if (!updated) {
      return { ok: false, output: `[cronjob_manage] Error: scheduled task "${id}" not found.` };
    }
    return {
      ok: true,
      workflowId: id,
      output: `[cronjob_manage] Scheduled task "${id}" is now ${action === 'resume' ? 'active' : 'paused'}.`
    };
  }

  if (action === 'delete') {
    const id = typeof params.args.id === 'string' ? params.args.id.trim() : '';
    if (!id) {
      return { ok: false, output: '[cronjob_manage] Error: id is required for action="delete".' };
    }
    const targetWorkflow = params.db.listWorkflows().find((wf) => wf.id === id);
    if (!targetWorkflow || !isOwnedByAgent(targetWorkflow)) {
      return { ok: false, output: `[cronjob_manage] Error: scheduled task "${id}" not found.` };
    }
    const deleted = params.db.deleteWorkflow(id);
    if (!deleted) {
      return { ok: false, output: `[cronjob_manage] Error: scheduled task "${id}" not found.` };
    }
    return {
      ok: true,
      workflowId: id,
      output: `[cronjob_manage] Deleted scheduled task "${id}".`
    };
  }

  return { ok: false, output: `[cronjob_manage] Error: unsupported action "${action}".` };
}
