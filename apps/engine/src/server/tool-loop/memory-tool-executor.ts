import type { AgentMemoryStore, MemoryEntry } from '../../backend/agent-memory-store';
import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import { syncMemoriesToInstructionsMarkdown } from '../markdown-instructions';

export const MEMORY_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'remember',
      description:
        'Save a durable fact, user preference, or standing instruction into long-term agent memory.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Concise fact, preference, or instruction to remember.' },
          category: {
            type: 'string',
            enum: ['preference', 'fact', 'instruction', 'context'],
            description: 'Memory category (default: fact).'
          }
        },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_memories',
      description: 'Search long-term agent memories by keyword.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keyword or phrase to search in saved memories.' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'forget_memory',
      description: 'Delete an outdated or incorrect memory entry by its ID.',
      parameters: {
        type: 'object',
        properties: {
          memoryId: { type: 'string', description: 'ID of the memory entry to remove.' }
        },
        required: ['memoryId']
      }
    }
  }
];

const VALID_MEMORY_CATEGORIES = new Set<MemoryEntry['category']>([
  'preference',
  'fact',
  'instruction',
  'context'
]);

/**
 * Executes a long-term memory tool call (`remember`, `search_memories`, `forget_memory`).
 */
export function executeMemoryToolCall(params: {
  toolName: string;
  args: Record<string, unknown>;
  agentId: string;
  memoryStore: AgentMemoryStore;
  turnId?: string;
  dataRoot?: string;
}): { ok: boolean; result?: unknown; error?: string } {
  const { toolName, args, agentId, memoryStore, turnId, dataRoot } = params;
  if (toolName === 'remember') {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text) {
      return { ok: false, error: 'Missing required "text" parameter.' };
    }
    const rawCat = typeof args.category === 'string' ? args.category.trim().toLowerCase() : 'fact';
    const category = VALID_MEMORY_CATEGORIES.has(rawCat as MemoryEntry['category'])
      ? (rawCat as MemoryEntry['category'])
      : 'fact';
    const saved = memoryStore.saveMemory({
      ownerId: agentId,
      ownerType: 'agent',
      category,
      text,
      sourceTurnId: turnId
    });
    if (dataRoot) {
      syncMemoriesToInstructionsMarkdown(agentId, memoryStore.listMemories(agentId), dataRoot);
    }
    return { ok: true, result: saved };
  }

  if (toolName === 'search_memories') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const matches = query ? memoryStore.searchMemories(agentId, query) : memoryStore.listMemories(agentId);
    return {
      ok: true,
      result: matches.map((m) => ({ id: m.id, category: m.category, text: m.text }))
    };
  }

  if (toolName === 'forget_memory') {
    const memoryId = typeof args.memoryId === 'string' ? args.memoryId.trim() : '';
    if (!memoryId) {
      return { ok: false, error: 'Missing required "memoryId" parameter.' };
    }
    const owned = memoryStore.listMemories(agentId).some((m) => m.id === memoryId);
    if (!owned) {
      return { ok: false, error: `Memory ${memoryId} not found.` };
    }
    const deleted = memoryStore.deleteMemory(memoryId);
    if (deleted && dataRoot) {
      syncMemoriesToInstructionsMarkdown(agentId, memoryStore.listMemories(agentId), dataRoot);
    }
    return deleted
      ? { ok: true, result: { deleted: true, memoryId } }
      : { ok: false, error: `Memory ${memoryId} not found.` };
  }

  return { ok: false, error: `Unsupported memory tool: ${toolName}` };
}
