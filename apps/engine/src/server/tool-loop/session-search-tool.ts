import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import type { WorkspaceDatabase } from '../../core/db';
import { resolveSessionSearchScope } from '../engine-hooks';

export interface SessionSearchMatch {
  id: string;
  conversationId: string;
  conversationType: 'agent' | 'channel';
  sender: string;
  snippet: string;
  timestamp: number;
}

export interface SessionSearchToolResult {
  ok: boolean;
  matches: SessionSearchMatch[];
  output: string;
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
const MAX_SNIPPET_CHARS = 300;

export const SESSION_SEARCH_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'session_search',
      description:
        'Search past messages within the current conversation only to recall earlier discussions, decisions, or context.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keyword or phrase to search in the current conversation history.'
          },
          limit: {
            type: 'number',
            description: 'Maximum number of matching messages to return (1 to 20, default 8).'
          }
        },
        required: ['query']
      }
    }
  }
];

export function executeSessionSearchTool(params: {
  db: WorkspaceDatabase;
  currentConversationId: string;
  agentId?: string;
  workspaceRoot?: string;
  args: Record<string, unknown>;
}): SessionSearchToolResult {
  const query = typeof params.args.query === 'string' ? params.args.query.trim() : '';
  if (!query) {
    return {
      ok: false,
      matches: [],
      output: '[session_search] Error: query is required.'
    };
  }

  const scopedConversationId = (params.currentConversationId || '').trim();
  if (!scopedConversationId) {
    return {
      ok: false,
      matches: [],
      output: '[session_search] Error: active conversation scope is required.'
    };
  }

  const allowedConversationIds = resolveSessionSearchScope({
    db: params.db,
    agentId: params.agentId,
    currentConversationId: scopedConversationId,
    workspaceRoot: params.workspaceRoot
  });

  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, Math.floor(typeof params.args.limit === 'number' ? params.args.limit : DEFAULT_LIMIT))
  );

  const rows = params.db.searchConversationMessages({
    query,
    conversationIds: allowedConversationIds,
    limit
  });

  const matches: SessionSearchMatch[] = rows.map((row) => ({
    id: row.id,
    conversationId: row.conversationId,
    conversationType: row.conversationType,
    sender: row.sender,
    snippet:
      row.content.length > MAX_SNIPPET_CHARS
        ? `${row.content.slice(0, MAX_SNIPPET_CHARS)}...`
        : row.content,
    timestamp: row.timestamp
  }));

  if (matches.length === 0) {
    return {
      ok: true,
      matches: [],
      output: `[session_search] No past messages matched "${query}".`
    };
  }

  const lines = matches.map((m, idx) => {
    const iso = new Date(m.timestamp).toISOString();
    return `${idx + 1}. [${m.conversationType}:${m.conversationId}] (${m.sender}, ${iso})\n   ${m.snippet}`;
  });

  return {
    ok: true,
    matches,
    output: `[session_search] Found ${matches.length} match(es) for "${query}":\n${lines.join('\n')}`
  };
}
