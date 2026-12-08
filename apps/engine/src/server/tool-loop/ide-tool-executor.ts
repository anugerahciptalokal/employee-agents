import fs from 'fs';
import path from 'path';
import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import { getDataLayoutPaths } from '../../core/data-root';
import type { IdeBridgeHub, IdeNodeInfo, IdeToolName } from '../ide-bridge';
import type { SavedMediaAttachment } from './types';

export interface CachedIdeInstructionDoc {
  path: string;
  content: string;
  cachedAt: number;
}

interface WorkspaceStateLike {
  getWorkspaceState(key: string): string | null;
  setWorkspaceState(key: string, value: string): void;
}

const IDE_INSTRUCTION_CACHE_PREFIX = 'ide.instructionDoc.';
const IDE_INSTRUCTION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const IDE_INSTRUCTION_CACHE_MAX_CHARS = 24_000;

function instructionCacheKey(rootPath: string): string {
  return `${IDE_INSTRUCTION_CACHE_PREFIX}${rootPath.trim().replace(/\/+$/, '')}`;
}

export function getCachedIdeInstructionDoc(
  db: Pick<WorkspaceStateLike, 'getWorkspaceState'> | undefined,
  rootPath: string | undefined
): CachedIdeInstructionDoc | null {
  const trimmedRoot = rootPath?.trim();
  if (!db || !trimmedRoot) return null;
  try {
    const raw = db.getWorkspaceState(instructionCacheKey(trimmedRoot));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedIdeInstructionDoc;
    if (!parsed || typeof parsed.path !== 'string' || typeof parsed.content !== 'string') {
      return null;
    }
    if (
      typeof parsed.cachedAt === 'number' &&
      Date.now() - parsed.cachedAt > IDE_INSTRUCTION_CACHE_TTL_MS
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveCachedIdeInstructionDoc(
  db: Pick<WorkspaceStateLike, 'setWorkspaceState'> | undefined,
  rootPath: string | undefined,
  doc: { path: string; content: string }
): void {
  const trimmedRoot = rootPath?.trim();
  if (!db || !trimmedRoot || !doc.path || !doc.content) return;
  try {
    const record: CachedIdeInstructionDoc = {
      path: doc.path,
      content: doc.content.slice(0, IDE_INSTRUCTION_CACHE_MAX_CHARS),
      cachedAt: Date.now()
    };
    db.setWorkspaceState(instructionCacheKey(trimmedRoot), JSON.stringify(record));
  } catch {
    // Non-fatal
  }
}

const IDE_TOOL_NAMES = new Set<IdeToolName>([
  'ide_list_files',
  'ide_read_file',
  'ide_search_code',
  'ide_edit_file',
  'ide_run_command',
  'ide_open_folder',
  'ide_find_instruction_file',
  'ide_capture_screenshot'
]);

export const IDE_BRIDGE_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'ide_list_files',
      description:
        'List files inside the user’s connected local IDE workspace folder (VS Code or Antigravity).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative subfolder (default ".").' },
          limit: { type: 'number', description: 'Max files to return (default 200).' },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_read_file',
      description:
        'Read a file directly from the user’s connected local IDE workspace folder (VS Code or Antigravity).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the open IDE folder.' },
          startLine: {
            type: 'number',
            description: 'Optional 1-based start line to read a specific slice of a large file.'
          },
          endLine: {
            type: 'number',
            description: 'Optional 1-based end line (inclusive) to read a specific slice.'
          },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_search_code',
      description:
        'Search for text across files in the user’s connected local IDE workspace folder.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring to search for.' },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_edit_file',
      description:
        'Create or edit a file directly inside the user’s connected local IDE workspace folder (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the open IDE folder.' },
          content: {
            type: 'string',
            description: 'Full file content to write (for new files or full replacement).'
          },
          target: {
            type: 'string',
            description: 'Exact existing snippet to replace (used with replacement).'
          },
          replacement: {
            type: 'string',
            description: 'Replacement snippet (used with target).'
          },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_run_command',
      description:
        'Run a shell command inside the user’s connected local IDE workspace folder (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
          timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.' },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_open_folder',
      description:
        'Open a local project folder directly inside the user’s connected VS Code or Antigravity IDE (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Absolute or ~-relative local directory path to open (e.g. "~/my-work/dev/web-ssr-live").'
          },
          newWindow: {
            type: 'boolean',
            description:
              'Optional. Set true to open in a new IDE window, or false to open in the current empty window.'
          },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_find_instruction_file',
      description:
        'Find and read a Markdown instruction file (defaults to AGENTS.md, or a custom name like "bbbb" -> "bbbb.md") in the user’s open IDE workspace folder.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Optional Markdown filename or stem (default "AGENTS.md"). Example: "bbbb" resolves to "bbbb.md".'
          },
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'ide_capture_screenshot',
      description:
        'Capture a screenshot of the user’s local desktop/browser via the connected IDE extension and automatically attach it to your chat reply.',
      parameters: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', description: 'Optional target IDE deviceId.' }
        }
      }
    }
  }
];

const CLOUD_SANDBOX_FILE_TOOLS = new Set<string>([
  'workspace_list_files',
  'workspace_read_file',
  'workspace_write_file',
  'workspace_patch_file',
  'workspace_search_files'
]);

/**
 * When at least one Local IDE Extension is connected to the workspace, hide
 * cloud-sandbox workspace file tools so the model cannot accidentally read an
 * empty cloud folder instead of the user's real local IDE project.
 * Keeps `workspace_send_file` available for chat attachments.
 */
export function filterToolsForIdeMode<T extends { function: { name: string } }>(
  tools: T[],
  nodes: IdeNodeInfo[]
): T[] {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return tools;
  }
  return tools.filter((tool) => !CLOUD_SANDBOX_FILE_TOOLS.has(tool.function.name));
}

export function buildIdeBridgeSystemPrompt(
  nodes: IdeNodeInfo[],
  preferredIdeDeviceId?: string,
  cachedInstructionDoc?: Pick<CachedIdeInstructionDoc, 'path' | 'content'> | null
): string {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return [
      '=== LOCAL IDE EXTENSION STATUS ===',
      'No Local IDE Extension is currently connected to this workspace.',
      'If the user asks you to inspect, edit, or run commands in a local project folder on their Mac/PC, clearly explain that no Local IDE is currently connected and advise them to open VS Code or Antigravity with the Employee Agents extension paired to this workspace.'
    ].join('\n');
  }

  const trimmedPreferred = preferredIdeDeviceId?.trim();
  const preferredNode = trimmedPreferred
    ? nodes.find((n) => n.deviceId === trimmedPreferred)
    : undefined;

  const summary = nodes
    .map((n) => {
      const activeTag = preferredNode && n.deviceId === preferredNode.deviceId ? ' [CURRENT ACTIVE IDE WINDOW]' : '';
      const folderStatus = n.rootPath ? ` | local path: "${n.rootPath}"` : ' | [NO FOLDER OPEN]';
      return `- ${n.ideName} | project: "${n.projectName}"${folderStatus} | deviceId: "${n.deviceId}"${activeTag}`;
    })
    .join('\n');

  const hasAnyOpenFolder = nodes.some((n) => Boolean(n.rootPath && n.rootPath.trim()));
  const activeHasNoFolder = Boolean(preferredNode && !preferredNode.rootPath?.trim());
  const noFolderRule =
    !hasAnyOpenFolder || activeHasNoFolder
      ? 'EMPTY IDE WINDOW RULE: A connected IDE window currently has [NO FOLDER OPEN]. Do NOT call `ide_list_files`, `ide_read_file`, `ide_search_code`, or `ide_edit_file` on a window with [NO FOLDER OPEN]. You CAN and MUST immediately call `ide_open_folder` whenever you know or can infer the local folder path (e.g. from conversation history like `/Users/.../my-work/dev/<project>`), OR call `ide_run_command` (e.g. `ls ~/my-work/dev`) to locate the exact folder name first and then call `ide_open_folder`. NEVER claim you cannot open folders or ask the user to check manually when `ide_open_folder` and `ide_run_command` are available.'
      : '';

  const multiNodeRule = preferredNode
    ? `The user is chatting directly from the IDE window "${preferredNode.projectName}" (deviceId: "${preferredNode.deviceId}"). ALWAYS default to this CURRENT ACTIVE IDE WINDOW without asking which project to use unless they explicitly name a different connected project.`
    : nodes.length > 1
      ? 'Multiple local IDE workspaces are currently connected. If the user asks to work on a local project without naming which one, FIRST call `ask_user_question` listing the connected projects so they can pick the target `deviceId`.'
      : '';

  const instructionRule = cachedInstructionDoc
    ? [
        `=== PROJECT INSTRUCTIONS (${cachedInstructionDoc.path} — ALREADY LOADED, DO NOT SEARCH AGAIN) ===`,
        cachedInstructionDoc.content,
        '=== END PROJECT INSTRUCTIONS ==='
      ].join('\n')
    : 'PROJECT MARKDOWN INSTRUCTIONS RULE: When YOU are the executing developer working on an open IDE workspace folder (not delegating as a Team Lead), FIRST call `ide_find_instruction_file` (default `name: "AGENTS.md"`). If `AGENTS.md` is found, read and follow its instructions immediately. If `AGENTS.md` is NOT found, ask the user whether they have a custom Markdown instruction file for this project (for example, if they reply "namanya bbbb", immediately call `ide_find_instruction_file` with `name: "bbbb"` to locate and read `bbbb.md`).';

  const isDirectIdeChat = Boolean(preferredNode);
  const headerLine = isDirectIdeChat
    ? '=== ACTIVE LOCAL IDE EXTENSION MODE ==='
    : '=== LOCAL IDE CAPABILITY (OPTIONAL — USE ONLY FOR CODING/LOCAL-FILE REQUESTS) ===';

  const intentGateRule =
    'INTENT GATE RULE: Do NOT call any `ide_*` tool (`ide_find_instruction_file`, `ide_list_files`, `ide_read_file`, `ide_search_code`, `ide_edit_file`, `ide_run_command`) for casual chat, general Q&A, image/media questions, image generation, or any topic unrelated to local code, files, git, or terminal work.';

  const executionLines = isDirectIdeChat
    ? [
        'MANDATORY EXECUTION RULE: The user is chatting from their live local IDE right now. When the request is about code, files, git, or commands and a folder is open, you HAVE direct read/write/terminal access via `ide_list_files`, `ide_read_file`, `ide_search_code`, `ide_edit_file`, `ide_run_command`, and `ide_find_instruction_file`. You can also call `ide_open_folder` to open a specific local project folder in their IDE.',
        'Use `ide_list_files`, `ide_read_file`, and `ide_search_code` immediately whenever the user asks about an open workspace, project, files, or code.',
        'Use `ide_edit_file` to create/modify files directly inside their open local folder and `ide_run_command` to run `npm install`, builds, or tests locally (the IDE will automatically show an Approve/Reject card to the user).'
      ]
    : [
        'OPTIONAL IDE ACCESS: A local IDE is connected and available ONLY if the user explicitly asks about their local repository, source code, files, git branches, or terminal commands. When they do ask about local code/projects, you have direct access via `ide_list_files`, `ide_read_file`, `ide_search_code`, `ide_edit_file`, `ide_run_command`, `ide_open_folder`, and `ide_find_instruction_file`.'
      ];

  return [
    headerLine,
    'CONNECTED LOCAL IDE WORKSPACE(S):',
    summary,
    intentGateRule,
    noFolderRule,
    instructionRule,
    ...executionLines,
    'When the user asks which local IDEs or folders are connected, list the connected IDE(s) above clearly with their project name and local path.',
    'PRIVACY & UX RULE: NEVER include internal deviceId values, agent UUIDs, or channel IDs in your user-facing replies or handoff messages — use internal IDs only in tool call arguments and refer to workspaces and teammates by human-readable name.',
    multiNodeRule
  ]
    .filter(Boolean)
    .join('\n');
}

export async function executeIdeBridgeTool(input: {
  toolName: string;
  args: Record<string, unknown>;
  conversationId: string;
  ideBridgeHub?: IdeBridgeHub;
  ideWorkspaceId?: string;
  preferredIdeDeviceId?: string;
  db?: Pick<WorkspaceStateLike, 'setWorkspaceState'>;
  dataRoot?: string;
  savedAttachments?: SavedMediaAttachment[];
}): Promise<{ handled: boolean; observation?: string }> {
  if (!IDE_TOOL_NAMES.has(input.toolName as IdeToolName)) {
    return { handled: false };
  }

  if (!input.ideBridgeHub || !input.ideWorkspaceId) {
    return {
      handled: true,
      observation: `[${input.toolName}] Error: IDE Bridge is not configured on this server.`
    };
  }

  const nodes = input.ideBridgeHub.listNodes(input.ideWorkspaceId);
  const preferredMatch = input.preferredIdeDeviceId?.trim()
    ? nodes.find((n) => n.deviceId === input.preferredIdeDeviceId?.trim())?.deviceId
    : undefined;
  const requestedDeviceId =
    typeof input.args.deviceId === 'string' && input.args.deviceId.trim()
      ? input.args.deviceId.trim()
      : preferredMatch || nodes[0]?.deviceId;

  if (!requestedDeviceId) {
    return {
      handled: true,
      observation: `[${input.toolName}] Error: No IDE extension is currently connected for this workspace.`
    };
  }

  const targetNode = nodes.find((n) => n.deviceId === requestedDeviceId);
  if (
    input.toolName !== 'ide_open_folder' &&
    input.toolName !== 'ide_capture_screenshot' &&
    input.toolName !== 'ide_run_command' &&
    targetNode &&
    !targetNode.rootPath?.trim()
  ) {
    return {
      handled: true,
      observation: `[${input.toolName}] Error: No workspace folder is currently open in "${targetNode.ideName}" (deviceId: "${targetNode.deviceId}"). Call ide_open_folder with the target local path, or use ide_run_command (e.g. ls ~/my-work/dev) to locate the folder first.`
    };
  }

  const result = await input.ideBridgeHub.invokeTool(input.ideWorkspaceId, requestedDeviceId, {
    toolName: input.toolName as IdeToolName,
    args: input.args,
    conversationId: input.conversationId
  });

  if (
    input.toolName === 'ide_find_instruction_file' &&
    targetNode?.rootPath &&
    result &&
    typeof result === 'object'
  ) {
    const rec = result as { found?: boolean; path?: string; content?: string };
    if (rec.found === true && typeof rec.path === 'string' && typeof rec.content === 'string') {
      saveCachedIdeInstructionDoc(input.db, targetNode.rootPath, {
        path: rec.path,
        content: rec.content
      });
    }
  }

  if (
    input.toolName === 'ide_capture_screenshot' &&
    result &&
    typeof result === 'object'
  ) {
    const shot = result as { dataBase64?: string; fileName?: string; mimeType?: string };
    if (typeof shot.dataBase64 === 'string' && shot.dataBase64.length > 0 && input.dataRoot) {
      const safeName = (shot.fileName || `ide-screenshot-${Date.now()}.png`).replace(
        /[^a-zA-Z0-9._-]/g,
        '_'
      );
      const safeConv =
        (input.conversationId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_') || 'ide-screenshots';
      const relDir = path.join('attachments', safeConv);
      const layout = getDataLayoutPaths(input.dataRoot);
      const absDir = path.join(layout.attachmentsDir, safeConv);
      fs.mkdirSync(absDir, { recursive: true });
      const buf = Buffer.from(shot.dataBase64, 'base64');
      const relativePath = path.join(relDir, safeName).replace(/\\/g, '/');
      fs.writeFileSync(path.join(absDir, safeName), buf);
      input.savedAttachments?.push({
        relativePath,
        apiUrl: `/api/attachments/file?path=${encodeURIComponent(relativePath)}`,
        fileName: safeName,
        mimeType: shot.mimeType || 'image/png',
        size: buf.length
      });
      return {
        handled: true,
        observation: `[ide_capture_screenshot] Captured local screenshot "${safeName}" (${buf.length} bytes) and attached it to your reply.`
      };
    }
  }

  return {
    handled: true,
    observation: `[${input.toolName}] ${typeof result === 'string' ? result : JSON.stringify(result)}`
  };
}
