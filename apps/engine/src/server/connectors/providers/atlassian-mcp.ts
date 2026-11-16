import type { ConnectorToolSpec } from '../types';

export const ATLASSIAN_REMOTE_MCP_URL = 'https://mcp.atlassian.com/v2/mcp?tools=all';

export function buildBasicHeader(email: string, apiToken: string): string {
  return `Basic ${Buffer.from(`${email}:${apiToken}`, 'utf-8').toString('base64')}`;
}

export function buildBearerOrBasicHeader(
  token: string,
  basicCreds?: { email: string; apiToken: string } | null
): string {
  if (basicCreds) {
    return buildBasicHeader(basicCreds.email, basicCreds.apiToken);
  }
  const trimmed = token.trim();
  if (/^(Bearer|Basic)\s+/i.test(trimmed)) {
    return trimmed;
  }
  return `Bearer ${trimmed}`;
}

export async function parseStreamableRpcResponse(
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

export async function callAtlassianRpc(
  authHeader: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
  providerLabel = 'Atlassian'
): Promise<{ result: unknown; sessionId?: string }> {
  const headers: Record<string, string> = {
    Authorization: authHeader,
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
    const err = new Error(
      `${providerLabel} API error (${res.status}): ${res.statusText || 'Unauthorized'}`
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const nextSession = res.headers.get('mcp-session-id')?.trim() || sessionId;
  const payload = await parseStreamableRpcResponse(res, id);
  if (payload.error) {
    throw new Error(payload.error.message || `${providerLabel} RPC error`);
  }
  return { result: payload.result, sessionId: nextSession };
}

export async function initializeAtlassianMcpSession(
  authHeader: string,
  providerLabel: string
): Promise<string | undefined> {
  try {
    const init = await callAtlassianRpc(
      authHeader,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'employee-agents', version: '1.0.0' }
      },
      undefined,
      providerLabel
    );
    return init.sessionId;
  } catch (initErr) {
    const status = (initErr as { status?: number })?.status;
    if (status === 401 || status === 403) {
      throw initErr;
    }
    return undefined;
  }
}

export async function discoverAtlassianMcpTools(
  authHeader: string,
  options: {
    providerLabel: string;
    toolFilter?: (tool: { name: string; description?: string }) => boolean;
  }
): Promise<ConnectorToolSpec[] | undefined> {
  const sessionId = await initializeAtlassianMcpSession(authHeader, options.providerLabel);
  const listed = await callAtlassianRpc(authHeader, 'tools/list', {}, sessionId, options.providerLabel);
  const rawTools = (
    listed.result as {
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    }
  )?.tools;

  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    return undefined;
  }

  const filtered = options.toolFilter ? rawTools.filter(options.toolFilter) : rawTools;
  const selected = filtered.length > 0 ? filtered : rawTools;

  return selected.map((t) => ({
    name: t.name,
    description: t.description || `${options.providerLabel} tool: ${t.name}`,
    inputSchema: t.inputSchema || { type: 'object' },
    risk: 'network'
  }));
}

export async function invokeAtlassianMcpTool(
  authHeader: string,
  toolName: string,
  args: Record<string, unknown>,
  providerLabel: string
): Promise<unknown> {
  const sessionId = await initializeAtlassianMcpSession(authHeader, providerLabel);
  const called = await callAtlassianRpc(
    authHeader,
    'tools/call',
    { name: toolName, arguments: args },
    sessionId,
    providerLabel
  );
  return called.result;
}
