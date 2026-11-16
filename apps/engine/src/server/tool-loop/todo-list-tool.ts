import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';

export type TodoItemStatus = 'pending' | 'in_progress' | 'done';

export interface TodoItem {
  id: string;
  title: string;
  status: TodoItemStatus;
}

const VALID_STATUSES = new Set<TodoItemStatus>(['pending', 'in_progress', 'done']);
const MAX_TODOS_PER_CONVERSATION = 50;
const MAX_STORED_CONVERSATIONS = 500;
const TODO_ENTRY_TTL_MS = 24 * 60 * 60 * 1000;

interface StoredTodoEntry {
  items: TodoItem[];
  updatedAt: number;
}

const conversationTodoStore = new Map<string, StoredTodoEntry>();

function buildTodoStoreKey(conversationId: string, ownerUserId?: string): string {
  const scope = ownerUserId?.trim() || 'local';
  const conv = (conversationId || 'default').trim();
  return `${scope}:${conv}`;
}

function pruneTodoStore(now = Date.now()): void {
  for (const [key, entry] of conversationTodoStore.entries()) {
    if (now - entry.updatedAt > TODO_ENTRY_TTL_MS) {
      conversationTodoStore.delete(key);
    }
  }
  while (conversationTodoStore.size > MAX_STORED_CONVERSATIONS) {
    const oldestKey = conversationTodoStore.keys().next().value;
    if (!oldestKey) break;
    conversationTodoStore.delete(oldestKey);
  }
}

export const TODO_LIST_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'todo_list',
      description:
        'Manage a structured multi-step task checklist for the current conversation to track progress cleanly.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['set', 'add', 'update', 'list', 'clear'],
            description: 'Checklist operation to perform.'
          },
          items: {
            type: 'array',
            description: 'Full list of checklist items (used with action="set").',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done'] }
              },
              required: ['title']
            }
          },
          id: {
            type: 'string',
            description: 'Item ID (used with action="update").'
          },
          title: {
            type: 'string',
            description: 'Item title (used with action="add" or optional rename on "update").'
          },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done'],
            description: 'New status for action="add" or action="update".'
          }
        },
        required: ['action']
      }
    }
  }
];

function statusIcon(status: TodoItemStatus): string {
  if (status === 'done') return '[x]';
  if (status === 'in_progress') return '[~]';
  return '[ ]';
}

function formatTodoList(items: TodoItem[]): string {
  if (items.length === 0) {
    return '[todo_list] Checklist is empty.';
  }
  const doneCount = items.filter((item) => item.status === 'done').length;
  const lines = items.map((item) => `${statusIcon(item.status)} ${item.id}. ${item.title}`);
  return `[todo_list] (${doneCount}/${items.length} done)\n${lines.join('\n')}`;
}

export function clearConversationTodos(conversationId: string, ownerUserId?: string): void {
  conversationTodoStore.delete(buildTodoStoreKey(conversationId, ownerUserId));
}

export function getConversationTodos(conversationId: string, ownerUserId?: string): TodoItem[] {
  const entry = conversationTodoStore.get(buildTodoStoreKey(conversationId, ownerUserId));
  return [...(entry?.items ?? [])];
}

export function getTodoStoreSize(): number {
  return conversationTodoStore.size;
}

export function executeTodoListTool(params: {
  conversationId: string;
  ownerUserId?: string;
  args: Record<string, unknown>;
}): string {
  pruneTodoStore();
  const convKey = buildTodoStoreKey(params.conversationId, params.ownerUserId);
  const action = typeof params.args.action === 'string' ? params.args.action.trim().toLowerCase() : 'list';
  const current = conversationTodoStore.get(convKey)?.items ?? [];

  const saveItems = (items: TodoItem[]) => {
    conversationTodoStore.delete(convKey);
    conversationTodoStore.set(convKey, { items, updatedAt: Date.now() });
    pruneTodoStore();
  };

  if (action === 'list') {
    return formatTodoList(current);
  }

  if (action === 'clear') {
    conversationTodoStore.delete(convKey);
    return '[todo_list] Checklist cleared.';
  }

  if (action === 'set') {
    const rawItems = Array.isArray(params.args.items) ? params.args.items : [];
    const next: TodoItem[] = [];
    for (let i = 0; i < Math.min(rawItems.length, MAX_TODOS_PER_CONVERSATION); i++) {
      const raw = rawItems[i] as Record<string, unknown>;
      const title = typeof raw?.title === 'string' ? raw.title.trim() : '';
      if (!title) continue;
      const rawStatus = typeof raw?.status === 'string' ? raw.status.trim().toLowerCase() : 'pending';
      const status: TodoItemStatus = VALID_STATUSES.has(rawStatus as TodoItemStatus)
        ? (rawStatus as TodoItemStatus)
        : 'pending';
      const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : String(next.length + 1);
      next.push({ id, title, status });
    }
    saveItems(next);
    return formatTodoList(next);
  }

  if (action === 'add') {
    const title = typeof params.args.title === 'string' ? params.args.title.trim() : '';
    if (!title) {
      return '[todo_list] Error: title is required for action="add".';
    }
    if (current.length >= MAX_TODOS_PER_CONVERSATION) {
      return `[todo_list] Error: maximum of ${MAX_TODOS_PER_CONVERSATION} items reached.`;
    }
    const rawStatus = typeof params.args.status === 'string' ? params.args.status.trim().toLowerCase() : 'pending';
    const status: TodoItemStatus = VALID_STATUSES.has(rawStatus as TodoItemStatus)
      ? (rawStatus as TodoItemStatus)
      : 'pending';
    const nextItem: TodoItem = {
      id: typeof params.args.id === 'string' && params.args.id.trim() ? params.args.id.trim() : String(current.length + 1),
      title,
      status
    };
    const next = [...current, nextItem];
    saveItems(next);
    return formatTodoList(next);
  }

  if (action === 'update') {
    const id = typeof params.args.id === 'string' ? params.args.id.trim() : '';
    if (!id) {
      return '[todo_list] Error: id is required for action="update".';
    }
    const target = current.find((item) => item.id === id);
    if (!target) {
      return `[todo_list] Error: item "${id}" not found.`;
    }
    if (typeof params.args.title === 'string' && params.args.title.trim()) {
      target.title = params.args.title.trim();
    }
    if (typeof params.args.status === 'string') {
      const nextStatus = params.args.status.trim().toLowerCase() as TodoItemStatus;
      if (!VALID_STATUSES.has(nextStatus)) {
        return '[todo_list] Error: status must be pending, in_progress, or done.';
      }
      target.status = nextStatus;
    }
    saveItems(current);
    return formatTodoList(current);
  }

  return `[todo_list] Error: unsupported action "${action}".`;
}
