import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import type { IdeBridgeHub, IdeNodeInfo, IdeToolName } from '../ide-bridge';

const IDE_TOOL_NAMES = new Set<IdeToolName>([
  'ide_list_files',
  'ide_read_file',
  'ide_search_code',
  'ide_edit_file',
  'ide_run_command'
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
  preferredIdeDeviceId?: string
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
      return `- ${n.ideName} | project: "${n.projectName}"${n.rootPath ? ` | local path: "${n.rootPath}"` : ''} | deviceId: "${n.deviceId}"${activeTag}`;
    })
    .join('\n');

  const multiNodeRule = preferredNode
    ? `The user is chatting directly from the IDE window "${preferredNode.projectName}" (deviceId: "${preferredNode.deviceId}"). ALWAYS default to this CURRENT ACTIVE IDE WINDOW without asking which project to use unless they explicitly name a different connected project.`
    : nodes.length > 1
      ? 'Multiple local IDE workspaces are currently connected. If the user asks to work on a local project without naming which one, FIRST call `ask_user_question` listing the connected projects so they can pick the target `deviceId`.'
      : '';

  return [
    '=== ACTIVE LOCAL IDE EXTENSION MODE ===',
    'CONNECTED LOCAL IDE WORKSPACE(S):',
    summary,
    'MANDATORY EXECUTION RULE: The user has a live local IDE connected right now. You HAVE direct read/write/terminal access to their local computer via `ide_list_files`, `ide_read_file`, `ide_search_code`, `ide_edit_file`, and `ide_run_command`.',
    'ALWAYS use `ide_list_files`, `ide_read_file`, and `ide_search_code` immediately whenever the user asks about their workspace, project, files, or code. NEVER claim the workspace is empty or that you lack access to their local folder.',
    'ALWAYS use `ide_edit_file` to create/modify files directly inside their open local folder and `ide_run_command` to run `npm install`, builds, or tests locally (the IDE will automatically show an Approve/Reject card to the user).',
    'When the user asks which local IDEs or folders are connected, list the connected IDE(s) above clearly with their project name and local path.',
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

  const result = await input.ideBridgeHub.invokeTool(input.ideWorkspaceId, requestedDeviceId, {
    toolName: input.toolName as IdeToolName,
    args: input.args,
    conversationId: input.conversationId
  });

  return {
    handled: true,
    observation: `[${input.toolName}] ${typeof result === 'string' ? result : JSON.stringify(result)}`
  };
}
