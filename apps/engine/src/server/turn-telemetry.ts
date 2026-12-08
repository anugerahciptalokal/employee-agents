import { randomUUID } from 'crypto';

export interface TurnToolCallEntry {
  name: string;
  label: string;
  at: number;
}

export interface TurnTraceRecord {
  id: string;
  turnId: string;
  conversationId: string;
  agentId?: string;
  model?: string;
  status: 'success' | 'error';
  durationMs: number;
  toolCallsCount: number;
  toolCalls?: TurnToolCallEntry[];
  errorMessage?: string;
  createdAt: number;
}

export interface TurnTraceRecorderOptions {
  turnId: string;
  conversationId: string;
  agentId?: string;
  model?: string;
  persist?: (trace: TurnTraceRecord) => void;
}

const MAX_RECORDED_TOOL_CALLS = 100;

/**
 * Lightweight per-turn telemetry recorder that tracks latency, tool call count,
 * ordered tool call history, and final completion status for SQLite observability.
 */
export class TurnTraceRecorder {
  private readonly id = randomUUID();
  private readonly startedAt = Date.now();
  private toolCallsCount = 0;
  private readonly toolCalls: TurnToolCallEntry[] = [];
  private finished = false;
  private readonly options: TurnTraceRecorderOptions;

  constructor(options: TurnTraceRecorderOptions) {
    this.options = options;
  }

  public incrementToolCalls(by = 1): void {
    this.toolCallsCount += by;
  }

  public recordToolCall(entry: { name?: string; label: string; at?: number }): void {
    this.toolCallsCount += 1;
    if (this.toolCalls.length >= MAX_RECORDED_TOOL_CALLS) return;
    const label = String(entry.label || '').trim().slice(0, 200);
    const name = String(entry.name || '').trim().slice(0, 120);
    if (!label && !name) return;
    this.toolCalls.push({
      name: name || label,
      label: label || name,
      at: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : Date.now()
    });
  }

  public finish(status: 'success' | 'error', errorMessage?: string): TurnTraceRecord {
    const record: TurnTraceRecord = {
      id: this.id,
      turnId: this.options.turnId,
      conversationId: this.options.conversationId,
      agentId: this.options.agentId,
      model: this.options.model,
      status,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      toolCallsCount: this.toolCallsCount,
      ...(this.toolCalls.length > 0 ? { toolCalls: [...this.toolCalls] } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      createdAt: Date.now()
    };
    if (!this.finished) {
      this.finished = true;
      try {
        this.options.persist?.(record);
      } catch {
        // Telemetry persistence is best-effort and must never break turn delivery
      }
    }
    return record;
  }
}
