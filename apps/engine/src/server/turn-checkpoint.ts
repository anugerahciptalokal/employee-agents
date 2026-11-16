import type { AgentMemoryStore } from '../backend/agent-memory-store';
import { syncMemoriesToInstructionsMarkdown } from './markdown-instructions';

export interface TurnCheckpointStep {
  toolName: string;
  argsSummary: string;
  resultSummary: string;
  at: number;
}

export interface TurnCheckpointRecord {
  conversationId: string;
  originalPrompt: string;
  steps: TurnCheckpointStep[];
  lastPartialText?: string;
  status: 'running' | 'interrupted';
  failureReason?: string;
  updatedAt: number;
}

export interface WorkspaceStateStoreLike {
  getWorkspaceState(key: string): string | null;
  setWorkspaceState(key: string, value: string): void;
}

const CHECKPOINT_KEY_PREFIX = 'turn.checkpoint.';
const MAX_CHECKPOINT_STEPS = 10;
const MAX_RESULT_SUMMARY_CHARS = 1200;
const MAX_CHECKPOINT_AGE_MS = 24 * 60 * 60 * 1000;

function checkpointKey(conversationId: string): string {
  return `${CHECKPOINT_KEY_PREFIX}${conversationId}`;
}

function readCheckpointRaw(
  db: WorkspaceStateStoreLike,
  conversationId: string
): TurnCheckpointRecord | null {
  try {
    const raw = db.getWorkspaceState(checkpointKey(conversationId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TurnCheckpointRecord;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.steps)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveTurnCheckpoint(
  db: WorkspaceStateStoreLike,
  conversationId: string,
  input: {
    originalPrompt: string;
    step: Omit<TurnCheckpointStep, 'at'>;
    lastPartialText?: string;
  }
): TurnCheckpointRecord {
  const existing = readCheckpointRaw(db, conversationId);
  const steps: TurnCheckpointStep[] = existing?.status === 'running' ? [...existing.steps] : [];
  steps.push({
    toolName: input.step.toolName,
    argsSummary: String(input.step.argsSummary || '').slice(0, 300),
    resultSummary: String(input.step.resultSummary || '').slice(0, MAX_RESULT_SUMMARY_CHARS),
    at: Date.now()
  });

  const record: TurnCheckpointRecord = {
    conversationId,
    originalPrompt: (input.originalPrompt || existing?.originalPrompt || '').slice(0, 1000),
    steps: steps.slice(-MAX_CHECKPOINT_STEPS),
    lastPartialText: (input.lastPartialText || existing?.lastPartialText || '').slice(0, 800) || undefined,
    status: 'running',
    updatedAt: Date.now()
  };

  db.setWorkspaceState(checkpointKey(conversationId), JSON.stringify(record));
  return record;
}

export function markTurnCheckpointInterrupted(
  db: WorkspaceStateStoreLike,
  conversationId: string,
  failureReason: string
): TurnCheckpointRecord | null {
  const existing = readCheckpointRaw(db, conversationId);
  if (!existing || existing.steps.length === 0) {
    return null;
  }
  const updated: TurnCheckpointRecord = {
    ...existing,
    status: 'interrupted',
    failureReason: String(failureReason || 'Interrupted').slice(0, 400),
    updatedAt: Date.now()
  };
  db.setWorkspaceState(checkpointKey(conversationId), JSON.stringify(updated));
  return updated;
}

export function getInterruptedTurnCheckpoint(
  db: WorkspaceStateStoreLike,
  conversationId: string
): TurnCheckpointRecord | null {
  const existing = readCheckpointRaw(db, conversationId);
  if (!existing || existing.status !== 'interrupted' || existing.steps.length === 0) {
    return null;
  }
  if (Date.now() - existing.updatedAt > MAX_CHECKPOINT_AGE_MS) {
    clearTurnCheckpoint(db, conversationId);
    return null;
  }
  return existing;
}

export function clearTurnCheckpoint(db: WorkspaceStateStoreLike, conversationId: string): void {
  try {
    db.setWorkspaceState(checkpointKey(conversationId), '');
  } catch {
    // Non-fatal
  }
}

export function buildInterruptedCheckpointPromptBlock(checkpoint: TurnCheckpointRecord): string {
  const stepLines = checkpoint.steps
    .map(
      (s, idx) =>
        `${idx + 1}. ${s.toolName}(${s.argsSummary}) -> ${s.resultSummary.replace(/\s+/g, ' ').slice(0, 400)}`
    )
    .join('\n');

  return [
    '[INTERRUPTED TURN CHECKPOINT]',
    `Previous request: ${checkpoint.originalPrompt}`,
    `Interrupted reason: ${checkpoint.failureReason || 'Connection or quota interruption'}`,
    'Completed tool steps already executed (DO NOT repeat these identical calls if continuing):',
    stepLines,
    checkpoint.lastPartialText ? `Last partial progress note: ${checkpoint.lastPartialText}` : '',
    'RESUME INSTRUCTION: If the user is asking you to continue (e.g. "lanjutkan", "continue", "resume"), DO NOT re-run the already completed tool calls above. Pick up directly from the next remaining step using these findings. If the user starts an unrelated topic, ignore this checkpoint.'
  ]
    .filter(Boolean)
    .join('\n');
}

export function flushInterruptedTurnToMemory(input: {
  memoryStore: Pick<AgentMemoryStore, 'saveMemory' | 'listMemories'>;
  agentId: string;
  checkpoint: TurnCheckpointRecord;
  turnId?: string;
  dataRoot?: string;
}): boolean {
  const { memoryStore, agentId, checkpoint, turnId, dataRoot } = input;
  if (!agentId || !checkpoint || checkpoint.steps.length === 0) {
    return false;
  }
  const summaryLines = checkpoint.steps
    .slice(-6)
    .map((s) => `${s.toolName}(${s.argsSummary})`)
    .join(', ');
  const text = [
    `Interrupted task progress (${checkpoint.failureReason || 'interrupted'}): "${checkpoint.originalPrompt.slice(0, 180)}".`,
    `Already inspected/completed: ${summaryLines}.`,
    checkpoint.lastPartialText ? `Progress note: ${checkpoint.lastPartialText.slice(0, 240)}` : ''
  ]
    .filter(Boolean)
    .join(' ');

  memoryStore.saveMemory({
    ownerId: agentId,
    ownerType: 'agent',
    category: 'fact',
    text: text.slice(0, 900),
    sourceTurnId: turnId
  });
  if (dataRoot) {
    try {
      syncMemoriesToInstructionsMarkdown(agentId, memoryStore.listMemories(agentId), dataRoot);
    } catch {
      // Non-fatal
    }
  }
  return true;
}
