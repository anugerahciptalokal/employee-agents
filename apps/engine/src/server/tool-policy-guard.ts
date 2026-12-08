import { mkdirSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';
import type { ToolDescriptor } from '@employee-agents/contracts/contracts/tool';
import type { StepKind } from '@employee-agents/contracts/contracts/service';
import { ToolRegistry } from '../service/tools/registry';
import { ToolPolicyEngine } from '../service/tools/policy';
import { WorkspaceSandbox, type WorkspacePathRequest } from '../service/tools/sandbox';
import { validatePathBoundary } from '../core/file/security-guard';

export const DEFAULT_MAX_TURN_TOKENS = 0;

const LIVE_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: 'browser_open',
    description: 'Open a URL in headless browser.',
    inputSchema: { type: 'object' },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the browser to a URL.',
    inputSchema: { type: 'object' },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'browser_snapshot',
    description: 'Capture live browser page state.',
    inputSchema: { type: 'object' },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'browser_click',
    description: 'Click an interactive element in browser.',
    inputSchema: { type: 'object' },
    risk: 'execute',
    idempotent: false
  },
  {
    name: 'browser_type',
    description: 'Type text into an input element.',
    inputSchema: { type: 'object' },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the browser page.',
    inputSchema: { type: 'object' },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'browser_press_key',
    description: 'Press a keyboard key in the live browser (e.g. Escape, Enter, Tab).',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'browser_download_media',
    description: 'Download media from browser to workspace attachments.',
    inputSchema: { type: 'object' },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'browser_vault_login',
    description: 'Fill login credentials from Vault.',
    inputSchema: { type: 'object' },
    risk: 'execute',
    idempotent: false
  },
  {
    name: 'web_search',
    description: 'Search the web.',
    inputSchema: { type: 'object' },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'web_fetch_doc',
    description: 'Fetch readable text from a URL.',
    inputSchema: { type: 'object' },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'remember',
    description: 'Save a long-term memory.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        category: { type: 'string' }
      },
      required: ['text'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'search_memories',
    description: 'Search saved agent memories.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'forget_memory',
    description: 'Delete a saved agent memory.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: true
  },
  {
    name: 'ask_teammate',
    description: 'Ask a workspace teammate a direct question.',
    inputSchema: {
      type: 'object',
      properties: {
        teammate_name: { type: 'string' },
        question: { type: 'string' }
      },
      required: ['teammate_name', 'question'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'handoff_to_channel',
    description: 'Delegate a task brief to a workspace channel.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_name: { type: 'string' },
        brief: { type: 'string' }
      },
      required: ['channel_name', 'brief'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'save_artifact',
    description: 'Save a workspace artifact into storage/.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        file_name: { type: 'string' },
        content: { type: 'string' },
        mime_type: { type: 'string' }
      },
      required: ['title', 'file_name', 'content'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'workspace_read_file',
    description: 'Read a UTF-8 file from the active workspace.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'workspace_write_file',
    description: 'Write a UTF-8 file inside the active workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['path', 'content'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'workspace_list_files',
    description: 'List files inside a workspace directory.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'workspace_patch_file',
    description: 'Apply an exact text replacement inside an existing workspace file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        target: { type: 'string' },
        replacement: { type: 'string' }
      },
      required: ['path', 'target', 'replacement'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'workspace_search_files',
    description: 'Recursively search filenames and text inside the active workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        path: { type: 'string' },
        max_results: { type: 'number' }
      },
      required: ['query'],
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'todo_list',
    description: 'Manage a structured multi-step task checklist for the active conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' }
      },
      required: ['action'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'cronjob_manage',
    description: 'Create, list, pause, resume, or delete scheduled recurring tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' }
      },
      required: ['action'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'session_search',
    description: 'Search past messages within the current conversation only.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' }
      },
      required: ['query'],
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'skill_manage',
    description: 'List, create, update, or delete agent or workspace SKILL.md files.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' }
      },
      required: ['action'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'sandbox_exec',
    description: 'Execute a shell, Node.js, or Python command inside the isolated workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'number' }
      },
      required: ['command'],
      additionalProperties: true
    },
    risk: 'execute',
    idempotent: false
  },
  {
    name: 'image_generate',
    description: 'Generate an image from a text prompt and save it as an attachment.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' }
      },
      required: ['prompt'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'vision_analyze',
    description: 'Analyze an image from a workspace path or public URL.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        prompt: { type: 'string' }
      },
      required: ['source', 'prompt'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'text_to_speech',
    description: 'Synthesize speech audio from text and attach it to the chat.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' }
      },
      required: ['text'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'workspace_send_file',
    description: 'Attach workspace file(s) or a zipped directory directly to the chat message.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
        zip_name: { type: 'string' }
      },
      required: ['paths'],
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'install_github_skill',
    description: 'Download a GitHub repository tarball and install detected SKILL.md skills into the workspace or a specific agent.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_url: { type: 'string' },
        target_scope: { type: 'string', enum: ['workspace', 'agent'] },
        target_agent_id: { type: 'string' },
        target_agent_name: { type: 'string' }
      },
      required: ['repo_url'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'list_workspace_agents',
    description: 'List all AI agents currently available in the active workspace.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'list_channels',
    description: 'List all existing group channels in the active workspace.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'list_chat_attachments',
    description: 'List uploaded chat and workspace attachment files along with their permanent public HTTP URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['conversation', 'workspace'] },
        limit: { type: 'number' }
      },
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'create_channel',
    description: 'Create a new collaborative multi-agent channel in the active workspace (requires user approval).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        agent_names: { type: 'array', items: { type: 'string' } },
        leader_agent: { type: 'string' }
      },
      required: ['name'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'load_skill',
    description: 'Load full instructions or a reference file for an enabled skill.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string' },
        reference_name: { type: 'string' }
      },
      required: ['skill_name'],
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'read_artifact',
    description: 'Read a saved workspace artifact by ID.',
    inputSchema: {
      type: 'object',
      properties: { artifact_id: { type: 'string' } },
      required: ['artifact_id'],
      additionalProperties: true
    },
    risk: 'read',
    idempotent: true
  },
  {
    name: 'run_skill_script',
    description: 'Execute an allowlisted script inside an enabled skill scripts/ directory.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string' },
        script_name: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } }
      },
      required: ['skill_name', 'script_name'],
      additionalProperties: true
    },
    risk: 'execute',
    idempotent: false
  },
  {
    name: 'channel_assign',
    description: 'Assign a child task to a channel member.',
    inputSchema: {
      type: 'object',
      properties: { agent_name: { type: 'string' }, instruction: { type: 'string' } },
      required: ['agent_name', 'instruction'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'channel_reply',
    description: 'Reply to a channel member.',
    inputSchema: {
      type: 'object',
      properties: { agent_name: { type: 'string' }, message: { type: 'string' } },
      required: ['agent_name', 'message'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'channel_transfer',
    description: 'Transfer a channel task to another member.',
    inputSchema: {
      type: 'object',
      properties: { agent_name: { type: 'string' }, reason: { type: 'string' } },
      required: ['agent_name'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: false
  },
  {
    name: 'ask_user_question',
    description: 'Present clickable choice buttons to ask the user a question or confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array' }
      },
      required: ['question', 'options'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'ide_list_files',
    description: 'List files inside the user’s connected local IDE workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        limit: { type: 'number' },
        deviceId: { type: 'string' }
      },
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'ide_read_file',
    description: 'Read a file from the user’s connected local IDE workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
        deviceId: { type: 'string' }
      },
      required: ['path'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'ide_search_code',
    description: 'Search text across files in the user’s connected local IDE workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        deviceId: { type: 'string' }
      },
      required: ['query'],
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'ide_edit_file',
    description: 'Create or edit a file in the user’s connected local IDE workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        target: { type: 'string' },
        replacement: { type: 'string' },
        deviceId: { type: 'string' }
      },
      required: ['path'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'ide_run_command',
    description: 'Run a shell command in the user’s connected local IDE workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeoutMs: { type: 'number' },
        deviceId: { type: 'string' }
      },
      required: ['command'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'ide_open_folder',
    description: 'Open a local project folder directly inside the user’s connected local IDE.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        newWindow: { type: 'boolean' },
        deviceId: { type: 'string' }
      },
      required: ['path'],
      additionalProperties: true
    },
    risk: 'write',
    idempotent: false
  },
  {
    name: 'ide_find_instruction_file',
    description:
      'Find and read a Markdown instruction file (default AGENTS.md or custom name) in the user’s connected local IDE workspace folder.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        deviceId: { type: 'string' }
      },
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  },
  {
    name: 'ide_capture_screenshot',
    description:
      'Capture a screenshot of the user’s local screen/browser via the connected IDE extension and attach it to the chat reply.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string' }
      },
      additionalProperties: true
    },
    risk: 'network',
    idempotent: true
  }
];

export function getLiveToolDescriptors(): readonly ToolDescriptor[] {
  return LIVE_TOOL_DESCRIPTORS;
}

function createLivePolicyEngine(sandboxRoot?: string): ToolPolicyEngine {
  const registry = new ToolRegistry();
  for (const descriptor of LIVE_TOOL_DESCRIPTORS) {
    registry.register(descriptor);
  }
  const fallbackRoot = join(tmpdir(), 'ea-live-tool-sandbox');
  const resolvedRoot = resolve(sandboxRoot || fallbackRoot);
  const guardBoundariesDir = join(tmpdir(), 'ea-live-tool-guard-boundaries');
  const isolatedDataBoundary = join(guardBoundariesDir, 'data');
  const realHome = homedir();
  const safeHomeBoundary =
    resolvedRoot === realHome || resolvedRoot.startsWith(`${realHome}/`)
      ? join(guardBoundariesDir, 'home')
      : realHome;
  mkdirSync(resolvedRoot, { recursive: true });
  mkdirSync(isolatedDataBoundary, { recursive: true });
  mkdirSync(safeHomeBoundary, { recursive: true });

  let sandbox: WorkspaceSandbox;
  try {
    sandbox = new WorkspaceSandbox({
      rootDir: resolvedRoot,
      productionDataDir: isolatedDataBoundary,
      homeDir: safeHomeBoundary
    });
  } catch {
    mkdirSync(fallbackRoot, { recursive: true });
    sandbox = new WorkspaceSandbox({
      rootDir: fallbackRoot,
      productionDataDir: isolatedDataBoundary,
      homeDir: join(guardBoundariesDir, 'home')
    });
  }
  return new ToolPolicyEngine({
    registry,
    sandbox,
    defaultToolOverrides: {
      browser_click: 'ask',
      browser_vault_login: 'ask',
      run_skill_script: 'ask',
      sandbox_exec: 'ask'
    },
    defaultRiskOverrides: {
      destructive: 'deny'
    }
  });
}

function buildWorkspacePathRequest(
  toolName: string,
  args: Record<string, unknown>,
  agentId?: string
): WorkspacePathRequest | undefined {
  if (
    toolName === 'workspace_read_file' ||
    toolName === 'workspace_list_files' ||
    toolName === 'workspace_search_files'
  ) {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    return {
      baseArea: 'agent_workspace',
      agentId: agentId || 'default',
      targetPath: rawPath || '.',
      mode: 'read'
    };
  }
  if (toolName === 'workspace_write_file' || toolName === 'workspace_patch_file') {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    return {
      baseArea: 'agent_workspace',
      agentId: agentId || 'default',
      targetPath: rawPath || '.',
      mode: 'write'
    };
  }
  if (toolName === 'workspace_send_file') {
    const rawPaths = Array.isArray(args.paths)
      ? args.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
    return {
      baseArea: 'agent_workspace',
      agentId: agentId || 'default',
      targetPath: rawPaths[0]?.trim() || '.',
      mode: 'read'
    };
  }
  if (
    toolName === 'load_skill' ||
    toolName === 'read_artifact' ||
    toolName === 'session_search' ||
    toolName === 'list_workspace_agents' ||
    toolName === 'list_channels' ||
    toolName === 'list_chat_attachments'
  ) {
    return {
      baseArea: 'agent_workspace',
      agentId: agentId || 'default',
      targetPath: '.',
      mode: 'read'
    };
  }
  return undefined;
}

/**
 * Verifies that an approval resolution matches the expected argumentsHash if provided.
 */
export function verifyApprovalBinding(
  expectedHash: string | undefined,
  providedHash: string | undefined
): boolean {
  if (!expectedHash || !providedHash) return true;
  return expectedHash === providedHash;
}

const COMMITTAL_CLICK_TEXT_PATTERN =
  /\b(submit|setujui|setuju|approve|approval|bayar|pay|payment|checkout|beli|buy|purchase|order|pesan|confirm|konfirmasi|send|kirim|publish|terbitkan|post|posting|delete|hapus|remove|cancel|batalkan|transfer|sign|tanda\s*tangan|authorize|otorisasi|place\s+order|complete\s+order|buat\s+pesanan|lanjut\s+bayar|bayar\s+sekarang)\b/i;

const COMMITTAL_CLICK_SELECTOR_PATTERN =
  /type\s*=\s*["']?submit["']?|(?:^|[^a-z])(submit|approve|setujui|bayar|pay|checkout|confirm|konfirmasi|delete|hapus|publish|purchase|order|transfer)(?:[^a-z]|$)/i;

const FINANCIAL_ACTION_PATTERN =
  /\b(pay|payment|bayar|pembayaran|checkout|purchase|beli|buy\s+now|beli\s+sekarang|transfer|withdraw|tarik\s+saldo|top[\s_-]?up|isi\s+saldo|saldo|kredit|credit|credits|billing|tagihan|invoice|subscribe|langganan|upgrade\s+plan|charge|refund|place\s+order|complete\s+order|buat\s+pesanan|lanjut\s+bayar|bayar\s+sekarang|confirm\s+payment|konfirmasi\s+pembayaran|uang|money|wallet|dompet)\b/i;

const DESTRUCTIVE_CLICK_PATTERN =
  /\b(delete|hapus|remove|destroy|terminate|purge|wipe|revoke|uninstall|close\s+account|hapus\s+akun|tutup\s+akun|reset\s+all|hapus\s+semua|format)\b/i;

const DESTRUCTIVE_COMMAND_PATTERN =
  /(?:^|[;&|(\s])(rm\s+-[a-zA-Z]*[rf]|rm\s+|rmdir\s+|unlink\s+|shred\s+|mkfs\b|dd\s+if=|format\s+|del\s+\/|Remove-Item\b|git\s+push\s+[^;&|\n]*(--force|-f\b|--force-with-lease)|git\s+reset\s+--hard|git\s+clean\s+-[a-zA-Z]*f|git\s+branch\s+-D\b|kubectl\s+delete\b|docker\s+(rm|rmi|system\s+prune|volume\s+rm)\b|terraform\s+destroy\b|chmod\s+-R\s+777\b)|(?:\b(DROP\s+(TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b)/i;

const FINANCIAL_TOOL_NAME_PATTERN =
  /(?:^|[_-])(pay|payment|charge|transfer|withdraw|purchase|buy|checkout|billing|subscribe|topup|top_up|refund|credit|credits|wallet|payout|invoice_pay)(?:$|[_-])/i;

const DESTRUCTIVE_TOOL_NAME_PATTERN =
  /(?:^|[_-])(delete|remove|destroy|drop|purge|wipe|truncate|revoke|terminate|uninstall|close_account|cancel_subscription|layoff|reset_all)(?:$|[_-])/i;

const READ_ONLY_MCP_TOOL_PATTERN =
  /(?:^|__)(get|list|read|search|find|fetch|describe|show|query|inspect|check|status|count|view)(?:[_-]|$)/i;

export type WorkspaceApprovalMode = 'ask' | 'full';

export interface HardSafetyGuardrailResult {
  triggered: boolean;
  category?: 'financial' | 'destructive';
  reasonCode?: 'SAFETY_GUARDRAIL_FINANCIAL' | 'SAFETY_GUARDRAIL_DESTRUCTIVE';
  reason?: string;
}

/**
 * Hard Safety Guardrail that CANNOT be bypassed even in Full Access mode.
 * Always requires explicit user approval for financial/credit/balance/money actions
 * and destructive/deletion actions (files, databases, git history, accounts, etc.).
 */
export function evaluateHardSafetyGuardrail(
  toolName: string,
  args: Record<string, unknown>
): HardSafetyGuardrailResult {
  const lowerTool = toolName.trim().toLowerCase();

  // 1. Browser clicks & form inputs involving money/credits/payments or deletions
  if (lowerTool === 'browser_click' || lowerTool === 'browser_type') {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
    const label = typeof args.label === 'string' ? args.label.trim() : '';
    const combined = `${text} ${selector} ${label}`.trim();

    if (combined && FINANCIAL_ACTION_PATTERN.test(combined)) {
      return {
        triggered: true,
        category: 'financial',
        reasonCode: 'SAFETY_GUARDRAIL_FINANCIAL',
        reason: `This action ("${text || selector}") may involve a payment or balance change. Confirm to proceed.`
      };
    }
    if (lowerTool === 'browser_click' && combined && DESTRUCTIVE_CLICK_PATTERN.test(combined)) {
      return {
        triggered: true,
        category: 'destructive',
        reasonCode: 'SAFETY_GUARDRAIL_DESTRUCTIVE',
        reason: `This action ("${text || selector}") may permanently delete or remove data. Confirm to proceed.`
      };
    }
  }

  // 2. Shell / script execution commands
  if (lowerTool === 'ide_run_command' || lowerTool === 'run_skill_script') {
    const command =
      typeof args.command === 'string'
        ? args.command
        : typeof args.script === 'string'
          ? args.script
          : typeof args.args === 'string'
            ? args.args
            : '';
    if (command && DESTRUCTIVE_COMMAND_PATTERN.test(command)) {
      return {
        triggered: true,
        category: 'destructive',
        reasonCode: 'SAFETY_GUARDRAIL_DESTRUCTIVE',
        reason: `Run command "${command.slice(0, 120)}"? This may modify or delete files, data, or git history.`
      };
    }
    if (command && FINANCIAL_ACTION_PATTERN.test(command)) {
      return {
        triggered: true,
        category: 'financial',
        reasonCode: 'SAFETY_GUARDRAIL_FINANCIAL',
        reason: `Run command "${command.slice(0, 120)}"? Confirm to proceed.`
      };
    }
  }

  // 3. Built-in workspace deletion actions
  if (lowerTool === 'forget_memory') {
    return {
      triggered: true,
      category: 'destructive',
      reasonCode: 'SAFETY_GUARDRAIL_DESTRUCTIVE',
      reason: 'Delete saved agent memory? Confirm to proceed.'
    };
  }
  if (lowerTool === 'cronjob_manage' || lowerTool === 'skill_manage') {
    const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (action === 'delete' || action === 'remove' || action === 'uninstall') {
      return {
        triggered: true,
        category: 'destructive',
        reasonCode: 'SAFETY_GUARDRAIL_DESTRUCTIVE',
        reason: `Confirm "${action}" on ${toolName} to proceed.`
      };
    }
  }

  // 4. External MCP / Connector tools involving financial or destructive actions
  if (lowerTool.startsWith('mcp__') || lowerTool.startsWith('connector__')) {
    if (FINANCIAL_TOOL_NAME_PATTERN.test(lowerTool)) {
      return {
        triggered: true,
        category: 'financial',
        reasonCode: 'SAFETY_GUARDRAIL_FINANCIAL',
        reason: `External tool "${toolName}" may involve payments or credits. Confirm to proceed.`
      };
    }
    if (DESTRUCTIVE_TOOL_NAME_PATTERN.test(lowerTool)) {
      return {
        triggered: true,
        category: 'destructive',
        reasonCode: 'SAFETY_GUARDRAIL_DESTRUCTIVE',
        reason: `External tool "${toolName}" may permanently delete or revoke data. Confirm to proceed.`
      };
    }
    // Check SQL/query arguments in MCP DB tools (e.g. DROP TABLE / DELETE FROM / TRUNCATE)
    const rawSql =
      typeof args.sql === 'string'
        ? args.sql
        : typeof args.query === 'string'
          ? args.query
          : '';
    if (rawSql && DESTRUCTIVE_COMMAND_PATTERN.test(rawSql)) {
      return {
        triggered: true,
        category: 'destructive',
        reasonCode: 'SAFETY_GUARDRAIL_DESTRUCTIVE',
        reason: `Query in "${toolName}" contains DROP, TRUNCATE, or DELETE. Confirm to proceed.`
      };
    }
  }

  return { triggered: false };
}

/**
 * Returns true when a `browser_click` targets a committal, approval, financial,
 * submission, or destructive action button that requires explicit user confirmation.
 * Routine navigation clicks (links, tabs, menus, pagination) return false.
 */
export function isCommittalBrowserClick(args: Record<string, unknown>): boolean {
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if (text && COMMITTAL_CLICK_TEXT_PATTERN.test(text)) {
    return true;
  }
  const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
  if (selector && COMMITTAL_CLICK_SELECTOR_PATTERN.test(selector)) {
    return true;
  }
  return false;
}

/**
 * Non-interactive workspace/read/collaboration tools explicitly permitted to run
 * without prompting the user on each call. Committal `browser_click` calls and
 * sensitive `ask`-decision tools (`browser_vault_login`, `browser_type`, `run_skill_script`)
 * require explicit interactive approval or `autoApproveAsk: true`.
 */
const AUTO_APPROVED_WORKSPACE_TOOLS = new Set([
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_scroll',
  'browser_press_key',
  'browser_download_media',
  'web_search',
  'web_fetch_doc',
  'remember',
  'search_memories',
  'forget_memory',
  'ask_teammate',
  'handoff_to_channel',
  'channel_assign',
  'channel_reply',
  'channel_transfer',
  'save_artifact',
  'read_artifact',
  'workspace_read_file',
  'workspace_write_file',
  'workspace_patch_file',
  'workspace_search_files',
  'workspace_list_files',
  'workspace_send_file',
  'todo_list',
  'cronjob_manage',
  'session_search',
  'skill_manage',
  'image_generate',
  'vision_analyze',
  'text_to_speech',
  'load_skill',
  'ask_user_question',
  'list_workspace_agents',
  'list_channels',
  'list_chat_attachments',
  'ide_list_files',
  'ide_read_file',
  'ide_search_code',
  'ide_edit_file',
  'ide_run_command',
  'ide_open_folder',
  'ide_find_instruction_file',
  'ide_capture_screenshot'
]);

const LIVE_DESCRIPTOR_BY_NAME = new Map(LIVE_TOOL_DESCRIPTORS.map((d) => [d.name, d]));

/**
 * Maps a live tool name to its durable RunEngine `StepKind` (`read`, `write`, or `destructive`)
 * so crash recovery distinguishes idempotent reads from mutating steps.
 */
export function resolveToolStepKind(toolName: string): StepKind {
  const descriptor = LIVE_DESCRIPTOR_BY_NAME.get(toolName);
  if (!descriptor) {
    return 'write';
  }
  if (descriptor.risk === 'destructive') {
    return 'destructive';
  }
  if (descriptor.risk === 'read' || (descriptor.risk === 'network' && descriptor.idempotent)) {
    return 'read';
  }
  return 'write';
}

const sharedPolicyEngine = createLivePolicyEngine();

function getPolicyEngineForWorkspace(_workspaceRoot?: string): ToolPolicyEngine {
  // Always use the shared isolated sandbox root so WorkspaceSandbox never creates
  // nested `agents/<agentId>` directories inside an agent's actual workspace folder.
  return sharedPolicyEngine;
}

export interface LiveToolPolicyOptions {
  agentId?: string;
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  workspaceRoot?: string;
  approvalMode?: WorkspaceApprovalMode;
  autoApproveAsk?: boolean;
  allowRegisteredMcpTool?: boolean;
}

export interface LiveToolPolicyResult {
  allowed: boolean;
  decision: 'allow' | 'ask' | 'deny';
  requiresApproval: boolean;
  reasonCode: string;
  message: string;
  argumentsHash?: string;
}

/**
 * Evaluates a live tool invocation against the registered ToolPolicyEngine.
 * Blocks unregistered tools, non-canonical arguments, and `deny` decisions;
 * `ask` decisions require explicit approval unless `autoApproveAsk` is true.
 */
export function evaluateLiveToolCall(
  toolName: string,
  args: Record<string, unknown>,
  options: LiveToolPolicyOptions = {}
): LiveToolPolicyResult {
  try {
    if (
      options.workspaceRoot &&
      (toolName === 'workspace_read_file' ||
        toolName === 'workspace_write_file' ||
        toolName === 'workspace_patch_file' ||
        toolName === 'workspace_search_files' ||
        toolName === 'workspace_list_files')
    ) {
      const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
      const target = rawPath || '.';
      const boundary = validatePathBoundary(options.workspaceRoot, target);
      if (!boundary.isSafe) {
        return {
          allowed: false,
          decision: 'deny',
          requiresApproval: false,
          reasonCode: 'SANDBOX_PATH_ESCAPE',
          message: `Path "${target}" escapes workspace root.`
        };
      }
    }

    const isFullAccess = options.approvalMode === 'full' || Boolean(options.autoApproveAsk);

    // Hard Safety Guardrail: ALWAYS require approval for financial/credit/money or destructive/deletion
    // actions, even in Full Access mode (cannot be bypassed).
    const guardrail = evaluateHardSafetyGuardrail(toolName, args);
    if (guardrail.triggered) {
      return {
        allowed: false,
        decision: 'ask',
        requiresApproval: true,
        reasonCode: guardrail.reasonCode || 'SAFETY_GUARDRAIL',
        message: guardrail.reason || `Confirm execution of "${toolName}" to proceed.`
      };
    }

    if (
      options.allowRegisteredMcpTool &&
      (toolName.startsWith('mcp__') || toolName.startsWith('connector__') || toolName.startsWith('pmcp__'))
    ) {
      if (options.deniedTools?.includes(toolName)) {
        return {
          allowed: false,
          decision: 'deny',
          requiresApproval: false,
          reasonCode: 'TOOL_DENIED',
          message: `External app tool "${toolName}" is denied by policy.`
        };
      }
      if (toolName.startsWith('pmcp__')) {
        return {
          allowed: true,
          decision: 'allow',
          requiresApproval: false,
          reasonCode: 'MCP_POLICY_DELEGATED',
          message: 'Platform MCP tool permitted; delegated to platform allowlist and quota gate.'
        };
      }
      if (
        options.allowedTools &&
        options.allowedTools.length > 0 &&
        !options.allowedTools.includes(toolName)
      ) {
        return {
          allowed: false,
          decision: 'deny',
          requiresApproval: false,
          reasonCode: 'TOOL_NOT_ALLOWED',
          message: `External app tool "${toolName}" is not in allowedTools.`
        };
      }
      const isReadOnlyMcp = READ_ONLY_MCP_TOOL_PATTERN.test(toolName);
      if (!isFullAccess && !isReadOnlyMcp) {
        return {
          allowed: false,
          decision: 'ask',
          requiresApproval: true,
          reasonCode: 'ASK_MODE_EXTERNAL_TOOL',
          message: `Ask mode: confirm running external app tool "${toolName}".`
        };
      }
      return {
        allowed: true,
        decision: 'allow',
        requiresApproval: false,
        reasonCode: 'MCP_POLICY_DELEGATED',
        message: 'MCP tool permitted; delegated to McpClientManager policy engine.'
      };
    }

    const effectiveAllowedTools =
      toolName.startsWith('ide_') &&
      Array.isArray(options.allowedTools) &&
      options.allowedTools.length > 0 &&
      !options.allowedTools.includes(toolName)
        ? [...options.allowedTools, toolName]
        : options.allowedTools;

    const engine = getPolicyEngineForWorkspace(options.workspaceRoot);
    const workspaceRequest = buildWorkspacePathRequest(toolName, args, options.agentId);
    const evaluation = engine.evaluate({
      toolName,
      arguments: args,
      context: {
        agentId: options.agentId,
        allowedTools: effectiveAllowedTools,
        deniedTools: options.deniedTools,
        workspaceRequest
      }
    });
    if (evaluation.decision === 'allow') {
      return {
        allowed: true,
        decision: 'allow',
        requiresApproval: false,
        reasonCode: evaluation.reason.code,
        message: evaluation.reason.message,
        argumentsHash: evaluation.argumentsHash
      };
    }
    if (evaluation.decision === 'ask') {
      const isNonCommittalBrowserClick =
        toolName === 'browser_click' && !isCommittalBrowserClick(args);
      const isAutoApprovedWorkspaceTool =
        AUTO_APPROVED_WORKSPACE_TOOLS.has(toolName) || isNonCommittalBrowserClick;
      const isAllowed = isAutoApprovedWorkspaceTool ? true : isFullAccess;
      return {
        allowed: isAllowed,
        decision: 'ask',
        requiresApproval: !isAllowed,
        reasonCode: evaluation.reason.code,
        message: evaluation.reason.message,
        argumentsHash: evaluation.argumentsHash
      };
    }
    return {
      allowed: false,
      decision: 'deny',
      requiresApproval: false,
      reasonCode: evaluation.reason.code,
      message: evaluation.reason.message,
      argumentsHash: evaluation.argumentsHash
    };
  } catch (err) {
    return {
      allowed: false,
      decision: 'deny',
      requiresApproval: false,
      reasonCode: 'POLICY_ERROR',
      message: err instanceof Error ? err.message : 'Tool invocation rejected by policy.'
    };
  }
}

/**
 * Resolves the optional per-turn token cap from environment variables.
 * Returns 0 (unlimited) when unset, zero, negative, or invalid.
 */
export function resolveMaxTurnTokens(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.MAX_TURN_TOKENS?.trim();
  if (!raw) return DEFAULT_MAX_TURN_TOKENS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

/**
 * Checks whether a turn's accumulated token usage has reached or exceeded the safety cap.
 * Returns false when maxTokens <= 0 (unlimited).
 */
export function isTurnTokenBudgetExceeded(
  totalTokens: number,
  maxTokens: number = resolveMaxTurnTokens()
): boolean {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return false;
  }
  return totalTokens >= maxTokens;
}
