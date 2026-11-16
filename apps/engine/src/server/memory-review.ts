import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import type { AgentMemoryStore, MemoryEntry } from '../backend/agent-memory-store';
import { syncMemoriesToInstructionsMarkdown } from './markdown-instructions';

export interface ExtractedMemoryCandidate {
  category: MemoryEntry['category'];
  text: string;
}

export interface MemoryReviewMessage {
  senderName: string;
  content: string;
}

export type MemoryExtractorFn = (params: {
  agentId: string;
  conversationId: string;
  recentMessages: MemoryReviewMessage[];
  existingMemories: MemoryEntry[];
}) => Promise<ExtractedMemoryCandidate[]>;

export interface MemoryReviewSchedulerOptions {
  turnInterval?: number;
  memoryStore: AgentMemoryStore;
  extractMemories: MemoryExtractorFn;
  cursorFilePath?: string;
}

const VALID_CATEGORIES = new Set<MemoryEntry['category']>([
  'preference',
  'fact',
  'instruction',
  'context'
]);

/**
 * Parses JSON array output from a background memory extraction completion.
 */
export function parseExtractedMemoriesJson(rawText: string): ExtractedMemoryCandidate[] {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return [];

  const jsonMatch = trimmed.match(/\[[\s\S]*\]/);
  const candidate = jsonMatch ? jsonMatch[0] : trimmed;

  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: ExtractedMemoryCandidate[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const text = typeof record.text === 'string' ? record.text.trim() : '';
      if (!text) continue;
      const rawCategory =
        typeof record.category === 'string' ? record.category.trim().toLowerCase() : 'fact';
      const category = VALID_CATEGORIES.has(rawCategory as MemoryEntry['category'])
        ? (rawCategory as MemoryEntry['category'])
        : 'fact';
      results.push({ category, text });
    }
    return results;
  } catch {
    return [];
  }
}

function normalizeMemoryText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Periodically extracts durable facts, preferences, and instructions from
 * recent conversation turns every `turnInterval` completed turns.
 */
export class MemoryReviewScheduler {
  private readonly turnInterval: number;
  private readonly memoryStore: AgentMemoryStore;
  private readonly extractMemories: MemoryExtractorFn;
  private readonly cursorFilePath?: string;
  private readonly turnCounters = new Map<string, number>();

  constructor(options: MemoryReviewSchedulerOptions) {
    this.turnInterval = Math.max(1, options.turnInterval ?? 10);
    this.memoryStore = options.memoryStore;
    this.extractMemories = options.extractMemories;
    this.cursorFilePath = options.cursorFilePath;
    this.loadCursors();
  }

  private loadCursors(): void {
    if (!this.cursorFilePath || !existsSync(this.cursorFilePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.cursorFilePath, 'utf-8')) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            this.turnCounters.set(k, v);
          }
        }
      }
    } catch {
      // Corrupt cursor file is non-fatal
    }
  }

  private saveCursors(): void {
    if (!this.cursorFilePath) return;
    try {
      mkdirSync(dirname(this.cursorFilePath), { recursive: true });
      const data = Object.fromEntries(this.turnCounters.entries());
      writeFileSync(this.cursorFilePath, JSON.stringify(data, null, 2), 'utf-8');
    } catch {
      // Best-effort persistence
    }
  }

  public async recordTurn(params: {
    agentId: string;
    conversationId: string;
    recentMessages: MemoryReviewMessage[];
    turnId?: string;
    memoryStore?: AgentMemoryStore;
    dataRoot?: string;
  }): Promise<number> {
    const key = `${params.agentId}:${params.conversationId}`;
    const nextCount = (this.turnCounters.get(key) ?? 0) + 1;
    this.turnCounters.set(key, nextCount);
    this.saveCursors();

    if (nextCount % this.turnInterval !== 0) {
      return 0;
    }

    const store = params.memoryStore ?? this.memoryStore;
    const existingMemories = store.listMemories(params.agentId);
    const extracted = await this.extractMemories({
      agentId: params.agentId,
      conversationId: params.conversationId,
      recentMessages: params.recentMessages,
      existingMemories
    });

    const seen = new Set(existingMemories.map((m) => normalizeMemoryText(m.text)));
    let savedCount = 0;

    for (const item of extracted) {
      const normalized = normalizeMemoryText(item.text);
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      store.saveMemory({
        ownerId: params.agentId,
        ownerType: 'agent',
        category: item.category,
        text: item.text.trim(),
        sourceTurnId: params.turnId
      });
      savedCount += 1;
    }

    if (savedCount > 0 && params.dataRoot) {
      syncMemoriesToInstructionsMarkdown(params.agentId, store.listMemories(params.agentId), params.dataRoot);
    }

    return savedCount;
  }
}
