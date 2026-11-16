import type { ConnectorProvider, ConnectorToolSpec } from '../types';
import {
  ATLASSIAN_REMOTE_MCP_URL,
  buildBasicHeader,
  buildBearerOrBasicHeader,
  discoverAtlassianMcpTools,
  invokeAtlassianMcpTool
} from './atlassian-mcp';

const BITBUCKET_API_BASE = 'https://api.bitbucket.org/2.0';

const BITBUCKET_REST_TOOLS: ConnectorToolSpec[] = [
  {
    name: 'list_workspaces',
    description: 'List Bitbucket Cloud workspaces accessible to the connected account.',
    inputSchema: {
      type: 'object',
      properties: {
        pagelen: { type: 'number', description: 'Max workspaces to return (default 20).' }
      }
    },
    risk: 'network'
  },
  {
    name: 'list_repositories',
    description: 'List repositories in a Bitbucket Cloud workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        query: { type: 'string', description: 'Optional Bitbucket query filter (e.g. name ~ "api").' },
        pagelen: { type: 'number', description: 'Max repositories to return (default 20).' }
      }
    },
    risk: 'network'
  },
  {
    name: 'get_repository',
    description: 'Fetch metadata and default branch details for a Bitbucket repository.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' }
      },
      required: ['repoSlug']
    },
    risk: 'network'
  },
  {
    name: 'list_pull_requests',
    description: 'List pull requests in a Bitbucket repository.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        state: {
          type: 'string',
          description: 'Filter by state: OPEN, MERGED, DECLINED, or SUPERSEDED (default OPEN).'
        },
        pagelen: { type: 'number', description: 'Max pull requests to return (default 20).' }
      },
      required: ['repoSlug']
    },
    risk: 'network'
  },
  {
    name: 'get_pull_request',
    description: 'Fetch full details of a Bitbucket pull request by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pullRequestId: { type: 'number', description: 'Pull request numeric ID.' }
      },
      required: ['repoSlug', 'pullRequestId']
    },
    risk: 'network'
  },
  {
    name: 'create_pull_request',
    description: 'Create a new pull request in a Bitbucket repository.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        title: { type: 'string', description: 'Pull request title.' },
        sourceBranch: { type: 'string', description: 'Source branch name.' },
        destinationBranch: { type: 'string', description: 'Destination branch name (optional; defaults to repo main branch).' },
        description: { type: 'string', description: 'Pull request description (Markdown).' },
        closeSourceBranch: { type: 'boolean', description: 'Close source branch after merge.' }
      },
      required: ['repoSlug', 'title', 'sourceBranch']
    },
    risk: 'network'
  },
  {
    name: 'list_pull_request_comments',
    description: 'List comments on a Bitbucket pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pullRequestId: { type: 'number', description: 'Pull request numeric ID.' },
        pagelen: { type: 'number', description: 'Max comments to return (default 30).' }
      },
      required: ['repoSlug', 'pullRequestId']
    },
    risk: 'network'
  },
  {
    name: 'add_pull_request_comment',
    description: 'Add a comment to a Bitbucket pull request (optionally anchored to a file and line).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pullRequestId: { type: 'number', description: 'Pull request numeric ID.' },
        body: { type: 'string', description: 'Comment text in Markdown.' },
        filePath: { type: 'string', description: 'Optional file path for an inline comment.' },
        line: { type: 'number', description: 'Optional destination line number for an inline comment.' }
      },
      required: ['repoSlug', 'pullRequestId', 'body']
    },
    risk: 'network'
  },
  {
    name: 'list_pull_request_tasks',
    description: 'List tasks on a Bitbucket pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pullRequestId: { type: 'number', description: 'Pull request numeric ID.' }
      },
      required: ['repoSlug', 'pullRequestId']
    },
    risk: 'network'
  },
  {
    name: 'create_pull_request_task',
    description: 'Add a task to a Bitbucket pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pullRequestId: { type: 'number', description: 'Pull request numeric ID.' },
        content: { type: 'string', description: 'Task description.' }
      },
      required: ['repoSlug', 'pullRequestId', 'content']
    },
    risk: 'network'
  },
  {
    name: 'list_pipelines',
    description: 'List recent Bitbucket Pipelines runs for a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pagelen: { type: 'number', description: 'Max pipeline runs to return (default 15).' }
      },
      required: ['repoSlug']
    },
    risk: 'network'
  },
  {
    name: 'get_pipeline',
    description: 'Fetch details and steps of a specific Bitbucket Pipeline run.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pipelineUuid: { type: 'string', description: 'Pipeline UUID (with or without braces).' }
      },
      required: ['repoSlug', 'pipelineUuid']
    },
    risk: 'network'
  },
  {
    name: 'get_pipeline_step_log',
    description: 'Fetch log output for a Bitbucket Pipeline step to diagnose failures.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Bitbucket workspace slug (optional if default workspace is set).' },
        repoSlug: { type: 'string', description: 'Repository slug.' },
        pipelineUuid: { type: 'string', description: 'Pipeline UUID.' },
        stepUuid: { type: 'string', description: 'Pipeline step UUID.' }
      },
      required: ['repoSlug', 'pipelineUuid', 'stepUuid']
    },
    risk: 'network'
  }
];

export interface BitbucketTokenPayload {
  mode: 'bitbucket_rest';
  apiToken: string;
  email?: string;
  workspace?: string;
}

export function normalizeBitbucketWorkspace(raw?: string): string | undefined {
  const trimmed = (raw || '').trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(/^https?:\/\/(?:www\.)?bitbucket\.org\/([^/?#]+)/i);
  if (match?.[1]) {
    return match[1].trim();
  }
  return trimmed.replace(/^\/+|\/+$/g, '').split('/')[0] || undefined;
}

export function encodeBitbucketTokenPayload(input: {
  apiToken: string;
  email?: string;
  workspace?: string;
}): string {
  const email = input.email?.trim() || undefined;
  const workspace = normalizeBitbucketWorkspace(input.workspace);
  const payload: BitbucketTokenPayload = {
    mode: 'bitbucket_rest',
    apiToken: input.apiToken.trim(),
    ...(email ? { email } : {}),
    ...(workspace ? { workspace } : {})
  };
  return JSON.stringify(payload);
}

function parseBitbucketTokenPayload(token: string): BitbucketTokenPayload | null {
  const trimmed = token.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<BitbucketTokenPayload>;
    if (parsed.mode === 'bitbucket_rest' && typeof parsed.apiToken === 'string' && parsed.apiToken.trim()) {
      return {
        mode: 'bitbucket_rest',
        apiToken: parsed.apiToken.trim(),
        email: typeof parsed.email === 'string' && parsed.email.trim() ? parsed.email.trim() : undefined,
        workspace: normalizeBitbucketWorkspace(parsed.workspace)
      };
    }
  } catch {
    // Not a JSON token payload
  }
  return null;
}

function buildBitbucketRestAuthHeader(cred: BitbucketTokenPayload): string {
  if (cred.email) {
    return buildBasicHeader(cred.email, cred.apiToken);
  }
  return buildBearerOrBasicHeader(cred.apiToken);
}

function resolveWorkspace(cred: BitbucketTokenPayload, args: Record<string, unknown>): string {
  const fromArgs = typeof args.workspace === 'string' ? normalizeBitbucketWorkspace(args.workspace) : undefined;
  const workspace = fromArgs || cred.workspace;
  if (!workspace) {
    throw new Error('Bitbucket workspace is required. Pass "workspace" or configure a default workspace.');
  }
  return encodeURIComponent(workspace);
}

function formatUuid(raw: unknown): string {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (val.startsWith('{') && val.endsWith('}')) return encodeURIComponent(val);
  return encodeURIComponent(`{${val}}`);
}

async function callBitbucketRestApi(
  cred: BitbucketTokenPayload,
  path: string,
  init: RequestInit = {},
  responseMode: 'json' | 'text' = 'json'
): Promise<unknown> {
  const res = await fetch(`${BITBUCKET_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: buildBitbucketRestAuthHeader(cred),
      Accept: responseMode === 'text' ? 'text/plain, */*' : 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {})
    }
  });
  if (res.status === 204) {
    return {};
  }
  if (responseMode === 'text') {
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Bitbucket API error (${res.status}): ${text.slice(0, 200) || res.statusText}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    return { log: text.slice(-20_000), truncated: text.length > 20_000 };
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; detail?: string };
    message?: string;
  };
  if (!res.ok) {
    const detail = data.error?.message || data.error?.detail || data.message || res.statusText || 'Request failed';
    const err = new Error(`Bitbucket API error (${res.status}): ${detail}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data;
}

function isBitbucketMcpTool(tool: { name: string; description?: string }): boolean {
  const name = tool.name.toLowerCase();
  const desc = (tool.description || '').toLowerCase();
  return (
    name.includes('bitbucket') ||
    name.includes('pullrequest') ||
    name.includes('pull_request') ||
    name.includes('pipeline') ||
    desc.includes('bitbucket')
  );
}

export const bitbucketConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'bitbucket',
    name: 'Bitbucket',
    description:
      'Inspect repositories, review and create pull requests, and diagnose Bitbucket Cloud pipelines via Atlassian MCP OAuth 2.1 or API token.',
    authType: 'mcp_oauth',
    mcpServerUrl: ATLASSIAN_REMOTE_MCP_URL,
    tokenHelpText: 'Atlassian API Token (ATATT...) or Bitbucket Access Token',
    // Tools are dynamically discovered from Atlassian Remote MCP (or Bitbucket REST API v2) upon connection.
    tools: []
  },

  resolveToolsForToken(token: string) {
    const structured = parseBitbucketTokenPayload(token);
    if (structured?.mode === 'bitbucket_rest') {
      return BITBUCKET_REST_TOOLS;
    }
    return undefined;
  },

  async verify(token: string) {
    const trimmed = token.trim();
    if (/^ATATT/i.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'Atlassian Personal API Tokens (ATATT...) require your Atlassian email address.'
      };
    }

    const structured = parseBitbucketTokenPayload(trimmed);
    if (structured?.mode === 'bitbucket_rest') {
      try {
        const userRes = await fetch(`${BITBUCKET_API_BASE}/user`, {
          headers: {
            Authorization: buildBitbucketRestAuthHeader(structured),
            Accept: 'application/json'
          }
        });
        if (userRes.ok) {
          const user = (await userRes.json().catch(() => ({}))) as {
            display_name?: string;
            username?: string;
            nickname?: string;
          };
          const labelBase = user.display_name || user.nickname || user.username || structured.email || 'Bitbucket Cloud';
          return {
            ok: true,
            accountLabel: structured.workspace ? `${labelBase} (${structured.workspace})` : labelBase,
            discoveredTools: BITBUCKET_REST_TOOLS
          };
        }

        // Scoped Atlassian API Tokens or Workspace/Repository Access Tokens may not have /user scope;
        // fall back to verifying workspace access.
        if (userRes.status === 401 || userRes.status === 403) {
          if (structured.workspace) {
            const wsRes = await fetch(
              `${BITBUCKET_API_BASE}/workspaces/${encodeURIComponent(structured.workspace)}`,
              {
                headers: {
                  Authorization: buildBitbucketRestAuthHeader(structured),
                  Accept: 'application/json'
                }
              }
            );
            if (wsRes.ok) {
              const ws = (await wsRes.json().catch(() => ({}))) as { name?: string; slug?: string };
              return {
                ok: true,
                accountLabel: ws.name ? `${ws.name} (${ws.slug || structured.workspace})` : structured.workspace,
                discoveredTools: BITBUCKET_REST_TOOLS
              };
            }
          } else {
            const listWsRes = await fetch(`${BITBUCKET_API_BASE}/workspaces?pagelen=1`, {
              headers: {
                Authorization: buildBitbucketRestAuthHeader(structured),
                Accept: 'application/json'
              }
            });
            if (listWsRes.ok) {
              const wsList = (await listWsRes.json().catch(() => ({}))) as {
                values?: Array<{ name?: string; slug?: string }>;
              };
              const first = wsList.values?.[0];
              return {
                ok: true,
                accountLabel:
                  first?.name || first?.slug || structured.email || 'Bitbucket Cloud',
                discoveredTools: BITBUCKET_REST_TOOLS
              };
            }
          }
        }

        const errBody = (await userRes.json().catch(() => ({}))) as { error?: { message?: string } };
        const detail = errBody.error?.message || userRes.statusText || 'Unauthorized';
        const hint = /no bitbucket scopes/i.test(detail)
          ? ' Create the token using "Create API token with scopes" (not the generic "Create API token"), select Bitbucket, and enable repository/pullrequest/pipeline scopes.'
          : '';
        return {
          ok: false,
          status: userRes.status,
          error: `Bitbucket verification failed (${userRes.status}): ${detail}${hint}`
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    try {
      const discoveredTools = await discoverAtlassianMcpTools(buildBearerOrBasicHeader(token), {
        providerLabel: 'Bitbucket (Atlassian MCP)',
        toolFilter: isBitbucketMcpTool
      });

      return {
        ok: true,
        accountLabel: 'Bitbucket Cloud (Atlassian MCP)',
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
    const structured = parseBitbucketTokenPayload(token);
    if (structured?.mode === 'bitbucket_rest') {
      if (toolName === 'list_workspaces') {
        const pagelen = Math.min(Math.max(Number(args.pagelen || 20), 1), 100);
        return callBitbucketRestApi(structured, `/workspaces?pagelen=${pagelen}`);
      }
      if (toolName === 'list_repositories') {
        const ws = resolveWorkspace(structured, args);
        const pagelen = Math.min(Math.max(Number(args.pagelen || 20), 1), 100);
        const q = typeof args.query === 'string' && args.query.trim() ? `&q=${encodeURIComponent(args.query.trim())}` : '';
        return callBitbucketRestApi(structured, `/repositories/${ws}?pagelen=${pagelen}${q}`);
      }
      if (toolName === 'get_repository') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        return callBitbucketRestApi(structured, `/repositories/${ws}/${repo}`);
      }
      if (toolName === 'list_pull_requests') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const state = encodeURIComponent(String(args.state || 'OPEN').toUpperCase());
        const pagelen = Math.min(Math.max(Number(args.pagelen || 20), 1), 50);
        return callBitbucketRestApi(
          structured,
          `/repositories/${ws}/${repo}/pullrequests?state=${state}&pagelen=${pagelen}`
        );
      }
      if (toolName === 'get_pull_request') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const prId = encodeURIComponent(String(args.pullRequestId || ''));
        return callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pullrequests/${prId}`);
      }
      if (toolName === 'create_pull_request') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const payload: Record<string, unknown> = {
          title: String(args.title || ''),
          source: { branch: { name: String(args.sourceBranch || '') } }
        };
        if (typeof args.destinationBranch === 'string' && args.destinationBranch.trim()) {
          payload.destination = { branch: { name: args.destinationBranch.trim() } };
        }
        if (typeof args.description === 'string' && args.description.trim()) {
          payload.description = args.description;
        }
        if (typeof args.closeSourceBranch === 'boolean') {
          payload.close_source_branch = args.closeSourceBranch;
        }
        return callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pullrequests`, {
          method: 'POST',
          body: JSON.stringify(payload)
        });
      }
      if (toolName === 'list_pull_request_comments') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const prId = encodeURIComponent(String(args.pullRequestId || ''));
        const pagelen = Math.min(Math.max(Number(args.pagelen || 30), 1), 100);
        return callBitbucketRestApi(
          structured,
          `/repositories/${ws}/${repo}/pullrequests/${prId}/comments?pagelen=${pagelen}`
        );
      }
      if (toolName === 'add_pull_request_comment') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const prId = encodeURIComponent(String(args.pullRequestId || ''));
        const payload: Record<string, unknown> = {
          content: { raw: String(args.body || '') }
        };
        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const inline: Record<string, unknown> = { path: args.filePath.trim() };
          if (typeof args.line === 'number' && Number.isFinite(args.line)) {
            inline.to = args.line;
          }
          payload.inline = inline;
        }
        return callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pullrequests/${prId}/comments`, {
          method: 'POST',
          body: JSON.stringify(payload)
        });
      }
      if (toolName === 'list_pull_request_tasks') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const prId = encodeURIComponent(String(args.pullRequestId || ''));
        return callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pullrequests/${prId}/tasks`);
      }
      if (toolName === 'create_pull_request_task') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const prId = encodeURIComponent(String(args.pullRequestId || ''));
        return callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pullrequests/${prId}/tasks`, {
          method: 'POST',
          body: JSON.stringify({ content: { raw: String(args.content || '') } })
        });
      }
      if (toolName === 'list_pipelines') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const pagelen = Math.min(Math.max(Number(args.pagelen || 15), 1), 50);
        return callBitbucketRestApi(
          structured,
          `/repositories/${ws}/${repo}/pipelines/?sort=-created_on&pagelen=${pagelen}`
        );
      }
      if (toolName === 'get_pipeline') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const pipelineUuid = formatUuid(args.pipelineUuid);
        const [pipeline, steps] = await Promise.all([
          callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pipelines/${pipelineUuid}`),
          callBitbucketRestApi(structured, `/repositories/${ws}/${repo}/pipelines/${pipelineUuid}/steps/`).catch(
            () => ({ values: [] })
          )
        ]);
        return { pipeline, steps };
      }
      if (toolName === 'get_pipeline_step_log') {
        const ws = resolveWorkspace(structured, args);
        const repo = encodeURIComponent(String(args.repoSlug || ''));
        const pipelineUuid = formatUuid(args.pipelineUuid);
        const stepUuid = formatUuid(args.stepUuid);
        return callBitbucketRestApi(
          structured,
          `/repositories/${ws}/${repo}/pipelines/${pipelineUuid}/steps/${stepUuid}/log`,
          {},
          'text'
        );
      }
      throw new Error(`Unsupported Bitbucket REST tool: ${toolName}`);
    }

    return invokeAtlassianMcpTool(buildBearerOrBasicHeader(token), toolName, args, 'Bitbucket (Atlassian MCP)');
  }
};
