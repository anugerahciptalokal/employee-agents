/**
 * Formats a concise human-readable progress label for live tool execution steps.
 */
export function formatToolStepLabel(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case 'browser_open':
    case 'browser_navigate':
      return typeof args.url === 'string' && args.url
        ? `Opening ${args.url}`
        : 'Opening browser page';
    case 'browser_snapshot':
      return 'Reading page snapshot';
    case 'browser_click':
      return 'Clicking page element';
    case 'browser_type':
      return 'Typing into page element';
    case 'browser_scroll':
      return 'Scrolling page';
    case 'browser_download_media':
      return 'Downloading media attachment';
    case 'browser_vault_login':
      return 'Signing in with vault credentials';
    case 'web_search':
      return typeof args.query === 'string' && args.query
        ? `Searching web: ${args.query}`
        : 'Searching the web';
    case 'web_fetch_doc':
      return typeof args.url === 'string' && args.url
        ? `Fetching document: ${args.url}`
        : 'Fetching web document';
    case 'remember':
      return 'Saving to long-term memory';
    case 'search_memories':
      return 'Searching long-term memory';
    case 'forget_memory':
      return 'Updating long-term memory';
    case 'ask_teammate':
      return typeof args.teammate_name === 'string' && args.teammate_name
        ? `Asking @${args.teammate_name}...`
        : 'Asking teammate...';
    case 'handoff_to_channel':
      return typeof args.channel_name === 'string' && args.channel_name
        ? `Handing off to #${args.channel_name}...`
        : 'Handing off to channel...';
    case 'save_artifact':
      return typeof args.title === 'string' && args.title
        ? `Saving artifact: ${args.title}`
        : 'Saving workspace artifact';
    case 'workspace_write_file':
      return typeof args.path === 'string' && args.path
        ? `Saving file: ${args.path}`
        : 'Saving file to workspace';
    case 'workspace_patch_file':
      return typeof args.path === 'string' && args.path
        ? `Updating file: ${args.path}`
        : 'Updating workspace file';
    case 'workspace_search_files':
      return typeof args.query === 'string' && args.query
        ? `Searching workspace: ${args.query}`
        : 'Searching workspace files';
    case 'workspace_read_file':
      return typeof args.path === 'string' && args.path
        ? `Reading file: ${args.path}`
        : 'Reading workspace file';
    case 'workspace_list_files':
      return 'Listing workspace files';
    case 'list_chat_attachments':
      return 'Listing uploaded chat files';
    case 'workspace_send_file':
      return 'Attaching file to chat';
    case 'todo_list':
      return 'Updating task checklist';
    case 'cronjob_manage':
      return 'Managing scheduled tasks';
    case 'session_search':
      return typeof args.query === 'string' && args.query
        ? `Searching past conversations: ${args.query}`
        : 'Searching conversation history';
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
    case 'install_github_skill':
      return typeof args.repo_url === 'string' && args.repo_url
        ? `Installing skill from ${args.repo_url}`
        : 'Installing skill from GitHub';
    case 'list_workspace_agents':
      return 'Checking workspace agents';
    case 'list_channels':
      return 'Checking existing channels';
    case 'create_channel':
      return typeof args.name === 'string' && args.name.trim()
        ? `Creating channel: ${args.name.trim()}`
        : 'Creating channel';
    default:
      return `Running tool: ${toolName}`;
  }
}
