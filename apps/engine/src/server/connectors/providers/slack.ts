import {
  createBearerHeaders,
  parseConnectorResponse,
  type ConnectorProvider
} from '../types';

export const slackConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'slack',
    name: 'Slack',
    description: 'List channels and post messages to Slack workspaces.',
    authType: 'api_token',
    tokenHelpText: 'Slack Bot User OAuth Token (xoxb-...).',
    tools: [
      {
        name: 'list_channels',
        description: 'List public Slack channels in the workspace.',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
        risk: 'network'
      },
      {
        name: 'post_message',
        description: 'Post a message to a Slack channel.',
        inputSchema: {
          type: 'object',
          properties: {
            channel: { type: 'string' },
            text: { type: 'string' }
          },
          required: ['channel', 'text']
        },
        risk: 'network'
      }
    ]
  },

  async verify(token: string) {
    const res = await fetch('https://slack.com/api/auth.test', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      team?: string;
      user?: string;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return {
        ok: false,
        status: res.status,
        error: `Slack verification failed: ${data.error || `HTTP ${res.status}`}`
      };
    }
    return { ok: true, accountLabel: data.team || data.user || undefined };
  },

  async dispatch(toolName: string, token: string, args: Record<string, unknown>) {
    const headers = createBearerHeaders(token);
    if (toolName === 'list_channels') {
      const limit = Number(args.limit || 20);
      const res = await fetch(`https://slack.com/api/conversations.list?limit=${limit}`, { headers });
      return parseConnectorResponse(res, 'Slack');
    }
    if (toolName === 'post_message') {
      const res = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: args.channel, text: args.text })
      });
      return parseConnectorResponse(res, 'Slack');
    }
    throw new Error(`Unsupported connector tool: slack.${toolName}`);
  }
};
