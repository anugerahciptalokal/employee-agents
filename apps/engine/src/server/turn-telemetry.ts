import { randomUUID } from 'crypto';

export interface TurnTraceRecord {
  id: string;
  turnId: string;
  conversationId: string;
  agentId?: string;
  model?: string;
  status: 'success' | 'error';
  durationMs: number;
  toolCallsCount: number;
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

/**
 * Lightweight per-turn telemetry recorder that tracks latency, tool call count,
 * and final completion status for SQLite observability.
 */
export class TurnTraceRecorder {
  private readonly id = randomUUID();
  private readonly startedAt = Date.now();
  private toolCallsCount = 0;
  private finished = false;
  private readonly options: TurnTraceRecorderOptions;

  constructor(options: TurnTraceRecorderOptions) {
    this.options = options;
  }

  public incrementToolCalls(by = 1): void {
    this.toolCallsCount += by;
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
