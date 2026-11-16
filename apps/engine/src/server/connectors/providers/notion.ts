import {
  createBearerHeaders,
  parseConnectorResponse,
  type ConnectorProvider
} from '../types';

export const notionConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'notion',
    name: 'Notion',
    description: 'Search pages and databases in Notion.',
    authType: 'api_token',
    tokenHelpText: 'Notion Internal Integration Secret (ntn_... or secret_...).',
    tools: [
      {
        name: 'search',
        description: 'Search Notion pages and databases by query.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } }
        },
        risk: 'network'
      }
    ]
  },

  async verify(token: string) {
    const res = await fetch('https://api.notion.com/v1/users/me', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Notion-Version': '2022-06-28'
      }
    });
    const data = (await res.json().catch(() => ({}))) as {
      name?: string;
      message?: string;
      bot?: { owner?: { user?: { name?: string } } };
    };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Notion verification failed (${res.status}): ${data.message || res.statusText || 'Unauthorized'}`
      };
    }
    return { ok: true, accountLabel: data.name || data.bot?.owner?.user?.name || undefined };
  },

  async dispatch(toolName: string, token: string, args: Record<string, unknown>) {
    if (toolName === 'search') {
      const headers = createBearerHeaders(token, { 'Notion-Version': '2022-06-28' });
      const res = await fetch('https://api.notion.com/v1/search', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: String(args.query || '') })
      });
      return parseConnectorResponse(res, 'Notion');
    }
    throw new Error(`Unsupported connector tool: notion.${toolName}`);
  }
};
