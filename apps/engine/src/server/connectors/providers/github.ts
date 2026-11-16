import {
  createBearerHeaders,
  parseConnectorResponse,
  type ConnectorProvider
} from '../types';

export const githubConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'github',
    name: 'GitHub',
    description: 'Read repositories, issues, and pull requests via GitHub REST API.',
    authType: 'api_token',
    tokenHelpText: 'Personal Access Token (classic or fine-grained) with repo read scope.',
    tools: [
      {
        name: 'list_repos',
        description: 'List authenticated user GitHub repositories.',
        inputSchema: {
          type: 'object',
          properties: {
            per_page: { type: 'number', description: 'Max repositories to return (default 20).' }
          }
        },
        risk: 'network'
      },
      {
        name: 'get_issue',
        description: 'Fetch a GitHub issue by owner, repo, and issue number.',
        inputSchema: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            issue_number: { type: 'number' }
          },
          required: ['owner', 'repo', 'issue_number']
        },
        risk: 'network'
      }
    ]
  },

  async verify(token: string) {
    const res = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    });
    const data = (await res.json().catch(() => ({}))) as { login?: string; message?: string };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `GitHub verification failed (${res.status}): ${data.message || res.statusText || 'Unauthorized'}`
      };
    }
    return { ok: true, accountLabel: data.login ? `@${data.login}` : undefined };
  },

  async dispatch(toolName: string, token: string, args: Record<string, unknown>) {
    const headers = createBearerHeaders(token);
    if (toolName === 'list_repos') {
      const perPage = Number(args.per_page || 20);
      const res = await fetch(`https://api.github.com/user/repos?per_page=${perPage}`, { headers });
      return parseConnectorResponse(res, 'GitHub');
    }
    if (toolName === 'get_issue') {
      const res = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(String(args.owner))}/${encodeURIComponent(String(args.repo))}/issues/${Number(args.issue_number)}`,
        { headers }
      );
      return parseConnectorResponse(res, 'GitHub');
    }
    throw new Error(`Unsupported connector tool: github.${toolName}`);
  }
};
