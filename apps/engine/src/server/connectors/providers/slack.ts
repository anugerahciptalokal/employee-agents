import type { ConnectorProvider } from '../types';
import {
  SLACK_REMOTE_MCP_URL,
  callSlackMcpTool,
  discoverSlackMcpTools,
  initializeSlackMcpSession
} from './slack-mcp';

export const SLACK_MCP_DEFAULT_SCOPES = [
  'search:read.public',
  'search:read.private',
  'channels:history',
  'groups:history',
  'mpim:history',
  'im:history',
  'chat:write',
  'canvases:read',
  'canvases:write',
  'users:read',
  'users:read.email'
];

export const slackConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'slack',
    name: 'Slack',
    description: 'Search messages, read channels and threads, manage canvases, and send messages via Slack Remote MCP.',
    authType: 'mcp_oauth',
    mcpServerUrl: SLACK_REMOTE_MCP_URL,
    requiresStaticOAuthClient: true,
    defaultScopes: SLACK_MCP_DEFAULT_SCOPES,
    tools: []
  },

  getOAuthClientDefaults() {
    return {
      clientId: (process.env.SLACK_MCP_CLIENT_ID || '').trim(),
      clientSecret: (process.env.SLACK_MCP_CLIENT_SECRET || '').trim() || undefined
    };
  },

  async verify(token: string) {
    try {
      const sessionId = await initializeSlackMcpSession(token);
      const discoveredTools = await discoverSlackMcpTools(token, sessionId);
      return {
        ok: true,
        accountLabel: 'Slack (Remote MCP)',
        discoveredTools
      };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      return {
        ok: false,
        status,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  },

  async dispatch(toolName: string, token: string, args: Record<string, unknown>) {
    return callSlackMcpTool(token, toolName, args);
  }
};
