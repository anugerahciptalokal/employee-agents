import type { ConnectorProvider, ConnectorToolSpec } from '../types';

export const ATLASSIAN_REMOTE_MCP_URL = 'https://mcp.atlassian.com/v2/mcp?tools=all';

const JIRA_REST_TOOLS: ConnectorToolSpec[] = [
  {
    name: 'search_issues',
    description: 'Search Jira issues using JQL (e.g. "project = PROJ ORDER BY updated DESC").',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'JQL query string.' },
        maxResults: { type: 'number', description: 'Max issues to return (default 20).' }
      },
      required: ['query']
    },
    risk: 'network'
  },
  {
    name: 'get_issue',
    description: 'Fetch details and status of a Jira issue by key (e.g. PROJ-123).',
    inputSchema: {
      type: 'object',
      properties: {
        issueIdOrKey: { type: 'string', description: 'Jira issue key or ID.' }
      },
      required: ['issueIdOrKey']
    },
    risk: 'network'
  },
  {
    name: 'create_issue',
    description: 'Create a new Jira work item.',
    inputSchema: {
      type: 'object',
      properties: {
        projectKey: { type: 'string' },
        summary: { type: 'string' },
        description: { type: 'string' },
        issueType: { type: 'string', description: 'Issue type name (default Task).' }
      },
      required: ['projectKey', 'summary']
    },
    risk: 'network'
  },
  {
    name: 'add_comment',
    description: 'Add a comment to a Jira issue.',
    inputSchema: {
      type: 'object',
      properties: {
        issueIdOrKey: { type: 'string' },
        body: { type: 'string' }
      },
      required: ['issueIdOrKey', 'body']
    },
    risk: 'network'
  },
  {
    name: 'get_transitions',
    description: 'List available status transitions for a Jira issue (e.g. To Do, In Progress, Done).',
    inputSchema: {
      type: 'object',
      properties: {
        issueIdOrKey: { type: 'string', description: 'Jira issue key or ID (e.g. AJ-4340).' }
      },
      required: ['issueIdOrKey']
    },
    risk: 'network'
  },
  {
    name: 'transition_issue',
    description: 'Move a Jira issue to a new status by transitionId or statusName (e.g. "In Progress", "Done").',
    inputSchema: {
      type: 'object',
      properties: {
        issueIdOrKey: { type: 'string', description: 'Jira issue key or ID (e.g. AJ-4340).' },
        statusName: { type: 'string', description: 'Target status or transition name (e.g. "In Progress").' },
        transitionId: { type: 'string', description: 'Exact Jira transition ID (optional if statusName is provided).' }
      },
      required: ['issueIdOrKey']
    },
    risk: 'network'
  },
  {
    name: 'update_issue',
    description: 'Update fields on a Jira issue such as summary, description, priority, or labels.',
    inputSchema: {
      type: 'object',
      properties: {
        issueIdOrKey: { type: 'string', description: 'Jira issue key or ID (e.g. AJ-4340).' },
        summary: { type: 'string' },
        description: { type: 'string' },
        priority: { type: 'string', description: 'Priority name (e.g. High, Medium, Low).' },
        labels: { type: 'array', items: { type: 'string' } }
      },
      required: ['issueIdOrKey']
    },
    risk: 'network'
  }
];

export interface JiraTokenPayload {
  mode: 'jira_rest' | 'mcp_basic';
  email: string;
  apiToken: string;
  siteUrl?: string;
}

export function normalizeJiraSiteUrl(raw?: string): string | undefined {
  const trimmed = (raw || '').trim();
  if (!trimmed) return undefined;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, '');
}

export function encodeJiraTokenPayload(input: {
  email: string;
  apiToken: string;
  siteUrl?: string;
}): string {
  const siteUrl = normalizeJiraSiteUrl(input.siteUrl);
  const payload: JiraTokenPayload = {
    mode: siteUrl ? 'jira_rest' : 'mcp_basic',
    email: input.email.trim(),
    apiToken: input.apiToken.trim(),
    ...(siteUrl ? { siteUrl } : {})
  };
  return JSON.stringify(payload);
}

function parseJiraTokenPayload(token: string): JiraTokenPayload | null {
  const trimmed = token.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<JiraTokenPayload>;
    if (
      (parsed.mode === 'jira_rest' || parsed.mode === 'mcp_basic') &&
      typeof parsed.email === 'string' &&
      typeof parsed.apiToken === 'string'
    ) {
      return {
        mode: parsed.mode,
        email: parsed.email,
        apiToken: parsed.apiToken,
        siteUrl: normalizeJiraSiteUrl(parsed.siteUrl)
      };
    }
  } catch {
    // Not a JSON token payload
  }
  return null;
}

function buildBasicHeader(email: string, apiToken: string): string {
  return `Basic ${Buffer.from(`${email}:${apiToken}`, 'utf-8').toString('base64')}`;
}

function buildMcpAuthHeader(token: string): string {
  const structured = parseJiraTokenPayload(token);
  if (structured) {
    return buildBasicHeader(structured.email, structured.apiToken);
  }
  const trimmed = token.trim();
  if (/^(Bearer|Basic)\s+/i.test(trimmed)) {
    return trimmed;
  }
  return `Bearer ${trimmed}`;
}

async function parseStreamableRpcResponse(
  res: Response,
  expectedId?: number
): Promise<{ result?: unknown; error?: { code?: number; message?: string } }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const parseSse = (text: string): { result?: unknown; error?: { code?: number; message?: string } } => {
    const frames = text.split(/\r?\n\r?\n/);
    let lastParsed: { id?: number; result?: unknown; error?: { code?: number; message?: string } } | null = null;
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      if (dataLines.length === 0) continue;
      try {
        const parsed = JSON.parse(dataLines.join('\n')) as {
          id?: number;
          result?: unknown;
          error?: { code?: number; message?: string };
        };
        if (expectedId !== undefined && parsed.id === expectedId) {
          return parsed;
        }
        if (parsed.result !== undefined || parsed.error !== undefined) {
          lastParsed = parsed;
        }
      } catch {
        // Ignore non-JSON SSE keepalive frames
      }
    }
    return lastParsed ?? {};
  };

  const rawText = await res.text();
  if (contentType.includes('text/event-stream')) {
    return parseSse(rawText);
  }
  if (!rawText.trim()) return {};
  try {
    return JSON.parse(rawText) as { result?: unknown; error?: { code?: number; message?: string } };
  } catch {
    if (rawText.includes('data:')) {
      return parseSse(rawText);
    }
    throw new Error('Atlassian remote server returned invalid JSON.');
  }
}

async function callAtlassianRpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string
): Promise<{ result: unknown; sessionId?: string }> {
  const headers: Record<string, string> = {
    Authorization: buildMcpAuthHeader(token),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
  };
  const id = 1;
  const res = await fetch(ATLASSIAN_REMOTE_MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });

  if (!res.ok) {
    const err = new Error(`Jira (Atlassian) API error (${res.status}): ${res.statusText || 'Unauthorized'}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const nextSession = res.headers.get('mcp-session-id')?.trim() || sessionId;
  const payload = await parseStreamableRpcResponse(res, id);
  if (payload.error) {
    throw new Error(payload.error.message || 'Jira (Atlassian) RPC error');
  }
  return { result: payload.result, sessionId: nextSession };
}

async function callJiraRestApi(
  cred: JiraTokenPayload,
  path: string,
  init: RequestInit = {}
): Promise<unknown> {
  if (!cred.siteUrl) {
    throw new Error('Jira Site URL is required for REST API requests.');
  }
  const res = await fetch(`${cred.siteUrl}${path}`, {
    ...init,
    headers: {
      Authorization: buildBasicHeader(cred.email, cred.apiToken),
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(init.headers || {})
    }
  });
  if (res.status === 204) {
    return {};
  }
  const data = (await res.json().catch(() => ({}))) as {
    errorMessages?: string[];
    errors?: Record<string, string>;
    message?: string;
  };
  if (!res.ok) {
    const detail =
      data.errorMessages?.filter(Boolean).join('; ') ||
      data.message ||
      (data.errors ? Object.values(data.errors).join('; ') : '') ||
      res.statusText ||
      'Request failed';
    const err = new Error(`Jira REST API error (${res.status}): ${detail}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data;
}

export const jiraConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'jira',
    name: 'Jira',
    description: 'Search, create, and update Jira issues and Atlassian work items via OAuth 2.1 or API token.',
    authType: 'mcp_oauth',
    mcpServerUrl: ATLASSIAN_REMOTE_MCP_URL,
    tokenHelpText: 'Atlassian Personal API Token (ATATT...)',
    // Tools are dynamically discovered from Atlassian Remote MCP (or Jira REST API) upon connection.
    tools: []
  },

  resolveToolsForToken(token: string) {
    const structured = parseJiraTokenPayload(token);
    if (structured?.mode === 'jira_rest' && structured.siteUrl) {
      return JIRA_REST_TOOLS;
    }
    return undefined;
  },

  async verify(token: string) {
    const trimmed = token.trim();
    if (/^ATATT/i.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'Atlassian Personal API Tokens (ATATT...) require your Atlassian email and Jira Site URL.'
      };
    }

    const structured = parseJiraTokenPayload(trimmed);
    if (structured?.mode === 'jira_rest' && structured.siteUrl) {
      try {
        const res = await fetch(`${structured.siteUrl}/rest/api/3/myself`, {
          headers: {
            Authorization: buildBasicHeader(structured.email, structured.apiToken),
            Accept: 'application/json'
          }
        });
        const data = (await res.json().catch(() => ({}))) as {
          displayName?: string;
          emailAddress?: string;
          message?: string;
          errorMessages?: string[];
        };
        if (!res.ok) {
          const detail = data.errorMessages?.[0] || data.message || res.statusText || 'Unauthorized';
          return {
            ok: false,
            status: res.status,
            error: `Jira verification failed (${res.status}): ${detail}`
          };
        }
        const host = new URL(structured.siteUrl).host;
        return {
          ok: true,
          accountLabel: data.displayName
            ? `${data.displayName} (${host})`
            : data.emailAddress || host,
          discoveredTools: JIRA_REST_TOOLS
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    try {
      let sessionId: string | undefined;
      try {
        const init = await callAtlassianRpc(token, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'employee-agents', version: '1.0.0' }
        });
        sessionId = init.sessionId;
      } catch (initErr) {
        const status = (initErr as { status?: number })?.status;
        if (status === 401 || status === 403) {
          return {
            ok: false,
            status,
            error: initErr instanceof Error ? initErr.message : 'Jira authorization failed.'
          };
        }
      }

      const listed = await callAtlassianRpc(token, 'tools/list', {}, sessionId);
      const rawTools = (
        listed.result as {
          tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
        }
      )?.tools;
      const discoveredTools: ConnectorToolSpec[] | undefined =
        Array.isArray(rawTools) && rawTools.length > 0
          ? rawTools.map((t) => ({
              name: t.name,
              description: t.description || `Atlassian Jira tool: ${t.name}`,
              inputSchema: t.inputSchema || { type: 'object' },
              risk: 'network'
            }))
          : undefined;

      return {
        ok: true,
        accountLabel: structured?.email ? `${structured.email} (Atlassian Cloud)` : 'Atlassian Cloud',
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
    const structured = parseJiraTokenPayload(token);
    if (structured?.mode === 'jira_rest' && structured.siteUrl) {
      if (toolName === 'search_issues') {
        const jql = String(args.query || args.jql || 'ORDER BY updated DESC');
        const maxResults = Number(args.maxResults || 20);
        return callJiraRestApi(structured, '/rest/api/3/search/jql', {
          method: 'POST',
          body: JSON.stringify({
            jql,
            maxResults,
            fields: ['summary', 'status', 'assignee', 'priority', 'issuetype', 'updated']
          })
        });
      }
      if (toolName === 'get_issue') {
        const key = encodeURIComponent(String(args.issueIdOrKey || ''));
        return callJiraRestApi(structured, `/rest/api/3/issue/${key}`);
      }
      if (toolName === 'create_issue') {
        const fields: Record<string, unknown> = {
          project: { key: String(args.projectKey || '') },
          summary: String(args.summary || ''),
          issuetype: { name: String(args.issueType || 'Task') }
        };
        if (typeof args.description === 'string' && args.description.trim()) {
          fields.description = {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: args.description }]
              }
            ]
          };
        }
        return callJiraRestApi(structured, '/rest/api/3/issue', {
          method: 'POST',
          body: JSON.stringify({ fields })
        });
      }
      if (toolName === 'add_comment') {
        const key = encodeURIComponent(String(args.issueIdOrKey || ''));
        return callJiraRestApi(structured, `/rest/api/3/issue/${key}/comment`, {
          method: 'POST',
          body: JSON.stringify({
            body: {
              type: 'doc',
              version: 1,
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: String(args.body || '') }]
                }
              ]
            }
          })
        });
      }
      if (toolName === 'get_transitions') {
        const key = encodeURIComponent(String(args.issueIdOrKey || ''));
        return callJiraRestApi(structured, `/rest/api/3/issue/${key}/transitions`);
      }
      if (toolName === 'transition_issue') {
        const key = encodeURIComponent(String(args.issueIdOrKey || ''));
        let transitionId = typeof args.transitionId === 'string' ? args.transitionId.trim() : '';
        let matchedName: string | undefined;
        if (!transitionId) {
          const targetName = String(args.statusName || args.status || '').trim().toLowerCase();
          if (!targetName) {
            throw new Error('Either transitionId or statusName is required.');
          }
          const avail = (await callJiraRestApi(structured, `/rest/api/3/issue/${key}/transitions`)) as {
            transitions?: Array<{ id: string; name: string; to?: { name?: string } }>;
          };
          const list = Array.isArray(avail.transitions) ? avail.transitions : [];
          const found =
            list.find((t) => t.name.toLowerCase() === targetName || t.to?.name?.toLowerCase() === targetName) ??
            list.find(
              (t) =>
                t.name.toLowerCase().includes(targetName) ||
                (t.to?.name?.toLowerCase().includes(targetName) ?? false)
            );
          if (!found) {
            const names = list.map((t) => t.to?.name || t.name).join(', ');
            throw new Error(`No matching transition for "${args.statusName}". Available: ${names || 'none'}`);
          }
          transitionId = found.id;
          matchedName = found.to?.name || found.name;
        }
        await callJiraRestApi(structured, `/rest/api/3/issue/${key}/transitions`, {
          method: 'POST',
          body: JSON.stringify({ transition: { id: transitionId } })
        });
        return { ok: true, issueIdOrKey: args.issueIdOrKey, transitionId, status: matchedName };
      }
      if (toolName === 'update_issue') {
        const key = encodeURIComponent(String(args.issueIdOrKey || ''));
        const fields: Record<string, unknown> = {};
        if (typeof args.summary === 'string' && args.summary.trim()) {
          fields.summary = args.summary.trim();
        }
        if (typeof args.description === 'string') {
          fields.description = {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: args.description }] }]
          };
        }
        if (typeof args.priority === 'string' && args.priority.trim()) {
          fields.priority = { name: args.priority.trim() };
        }
        if (Array.isArray(args.labels)) {
          fields.labels = args.labels.map(String);
        }
        await callJiraRestApi(structured, `/rest/api/3/issue/${key}`, {
          method: 'PUT',
          body: JSON.stringify({ fields })
        });
        return { ok: true, issueIdOrKey: args.issueIdOrKey, updatedFields: Object.keys(fields) };
      }
      throw new Error(`Unsupported Jira REST tool: ${toolName}`);
    }

    let sessionId: string | undefined;
    try {
      const init = await callAtlassianRpc(token, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'employee-agents', version: '1.0.0' }
      });
      sessionId = init.sessionId;
    } catch (initErr) {
      const status = (initErr as { status?: number })?.status;
      if (status === 401 || status === 403) {
        throw initErr;
      }
    }

    const called = await callAtlassianRpc(
      token,
      'tools/call',
      { name: toolName, arguments: args },
      sessionId
    );
    return called.result;
  }
};
