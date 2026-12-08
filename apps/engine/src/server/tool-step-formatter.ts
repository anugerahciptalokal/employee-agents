const BRAND_TITLE_MAP: Record<string, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  jira: 'Jira',
  slack: 'Slack',
  notion: 'Notion',
  linear: 'Linear',
  figma: 'Figma',
  whatsapp: 'WhatsApp',
  youtube: 'YouTube',
  openai: 'OpenAI',
  google: 'Google',
  gmail: 'Gmail',
  gdrive: 'Google Drive',
  gcal: 'Google Calendar',
  ide: 'IDE',
  mcp: 'MCP',
  api: 'API',
  url: 'URL',
  pdf: 'PDF',
  sql: 'SQL',
  pr: 'PR',
  ui: 'UI',
  ux: 'UX',
  ai: 'AI'
};

function humanizeIdentifier(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      if (BRAND_TITLE_MAP[lower]) return BRAND_TITLE_MAP[lower];
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function parsePrefixedExternalTool(
  toolName: string
): { appName: string; actionName: string } | null {
  for (const prefix of ['pmcp__', 'mcp__', 'connector__']) {
    if (!toolName.startsWith(prefix)) continue;
    const rest = toolName.slice(prefix.length);
    const sepIdx = rest.indexOf('__');
    if (sepIdx <= 0) {
      const appOnly = humanizeIdentifier(rest);
      return appOnly ? { appName: appOnly, actionName: '' } : null;
    }
    const appName = humanizeIdentifier(rest.slice(0, sepIdx));
    const actionName = humanizeIdentifier(rest.slice(sepIdx + 2));
    if (!appName) return null;
    return { appName, actionName };
  }
  return null;
}

function strArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const val = args[k];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

/**
 * Formats a concise human-readable English progress label for live tool execution steps.
 */
export function formatToolStepLabel(toolName: string, args: Record<string, unknown>): string {
  const external = parsePrefixedExternalTool(toolName);
  if (external) {
    if (
      external.actionName &&
      external.actionName.toLowerCase() !== external.appName.toLowerCase()
    ) {
      return `Using ${external.appName} · ${external.actionName}`;
    }
    return `Using ${external.appName}`;
  }

  switch (toolName) {
    // Browser tools
    case 'browser_open':
    case 'browser_navigate': {
      const url = strArg(args, 'url');
      return url ? `Opening ${url}` : 'Opening browser page';
    }
    case 'browser_snapshot':
      return 'Reading page snapshot';
    case 'browser_click':
      return 'Clicking page element';
    case 'browser_type':
      return 'Typing into page element';
    case 'browser_scroll':
      return 'Scrolling page';
    case 'browser_press_key':
      return 'Pressing key in browser';
    case 'browser_download_media':
      return 'Downloading media attachment';
    case 'browser_vault_login':
      return 'Signing in with vault credentials';

    // Web tools
    case 'web_search': {
      const query = strArg(args, 'query');
      return query ? `Searching web: ${query}` : 'Searching the web';
    }
    case 'web_fetch_doc': {
      const url = strArg(args, 'url');
      return url ? `Fetching document: ${url}` : 'Fetching web document';
    }

    // Memory tools
    case 'remember':
      return 'Saving to long-term memory';
    case 'search_memories':
      return 'Searching long-term memory';
    case 'forget_memory':
      return 'Updating long-term memory';

    // Orchestration & team tools
    case 'ask_teammate': {
      const mate = strArg(args, 'teammate_name');
      return mate ? `Asking @${mate}...` : 'Asking teammate...';
    }
    case 'handoff_to_channel': {
      const ch = strArg(args, 'channel_name');
      return ch ? `Handing off to #${ch}...` : 'Handing off to channel...';
    }
    case 'channel_assign': {
      const target = strArg(args, 'target_agent', 'agent_name', 'assignee');
      return target ? `Assigning task to @${target}` : 'Assigning task to teammate';
    }
    case 'channel_transfer': {
      const target = strArg(args, 'target_agent', 'agent_name');
      return target ? `Transferring task to @${target}` : 'Transferring task to teammate';
    }
    case 'channel_reply':
      return 'Replying in channel';
    case 'ask_user_question':
      return 'Preparing clarifying question';

    // Workspace & artifact tools
    case 'save_artifact': {
      const title = strArg(args, 'title');
      return title ? `Saving artifact: ${title}` : 'Saving workspace artifact';
    }
    case 'workspace_write_file': {
      const p = strArg(args, 'path');
      return p ? `Saving file: ${p}` : 'Saving file to workspace';
    }
    case 'workspace_patch_file': {
      const p = strArg(args, 'path');
      return p ? `Updating file: ${p}` : 'Updating workspace file';
    }
    case 'workspace_search_files': {
      const q = strArg(args, 'query');
      return q ? `Searching workspace: ${q}` : 'Searching workspace files';
    }
    case 'workspace_read_file': {
      const p = strArg(args, 'path');
      return p ? `Reading file: ${p}` : 'Reading workspace file';
    }
    case 'workspace_list_files':
      return 'Listing workspace files';
    case 'list_chat_attachments':
      return 'Listing uploaded chat files';
    case 'workspace_send_file':
      return 'Attaching file to chat';

    // IDE bridge tools
    case 'ide_find_instruction_file':
      return 'Checking project instructions';
    case 'ide_read_file': {
      const p = strArg(args, 'path', 'filePath');
      return p ? `Reading IDE file: ${p}` : 'Reading IDE file';
    }
    case 'ide_edit_file': {
      const p = strArg(args, 'path', 'filePath');
      return p ? `Editing IDE file: ${p}` : 'Editing IDE file';
    }
    case 'ide_list_files':
      return 'Listing IDE files';
    case 'ide_search_code': {
      const q = strArg(args, 'query', 'pattern');
      return q ? `Searching code: ${q}` : 'Searching IDE code';
    }
    case 'ide_run_command':
      return 'Running IDE command';
    case 'ide_open_folder':
      return 'Opening IDE folder';
    case 'ide_capture_screenshot':
      return 'Capturing IDE screenshot';

    // Utility, media & admin tools
    case 'todo_list':
      return 'Updating task checklist';
    case 'cronjob_manage':
      return 'Managing scheduled tasks';
    case 'session_search': {
      const q = strArg(args, 'query');
      return q ? `Searching past conversations: ${q}` : 'Searching conversation history';
    }
    case 'skill_manage':
      return 'Managing agent skills';
    case 'sandbox_exec':
      return 'Running command in workspace sandbox';
    case 'image_generate':
      return 'Generating image';
    case 'vision_analyze':
      return 'Analyzing image';
    case 'text_to_speech':
      return 'Generating audio narration';
    case 'install_github_skill': {
      const repo = strArg(args, 'repo_url');
      return repo ? `Installing skill from ${repo}` : 'Installing skill from GitHub';
    }
    case 'list_workspace_agents':
      return 'Checking workspace agents';
    case 'list_channels':
      return 'Checking existing channels';
    case 'create_channel': {
      const name = strArg(args, 'name');
      return name ? `Creating channel: ${name}` : 'Creating channel';
    }
    default: {
      const readable = humanizeIdentifier(toolName) || toolName;
      return `Using ${readable}`;
    }
  }
}
