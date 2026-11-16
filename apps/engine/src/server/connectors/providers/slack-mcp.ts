import type { ConnectorToolSpec } from '../types';

export const SLACK_REMOTE_MCP_URL = 'https://mcp.slack.com/mcp';

function buildBearerHeader(token: string): string {
  const trimmed = token.trim();
  if (/^Bearer\s+/i.test(trimmed)) {
    return trimmed;
  }
  return `Bearer ${trimmed}`;
}

export async function parseSlackMcpResponse(
  res: Response,
  expectedId?: number
): Promise<{ jsonrpc?: string; id?: number; result?: unknown; error?: { code?: number; message?: string } }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const parseSse = (
    text: string
  ): { jsonrpc?: string; id?: number; result?: unknown; error?: { code?: number; message?: string } } => {
    const frames = text.split(/\r?\n\r?\n/);
    let lastParsed: { jsonrpc?: string; id?: number; result?: unknown; error?: { code?: number; message?: string } } | null =
      null;
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      if (dataLines.length === 0) continue;
      try {
        const parsed = JSON.parse(dataLines.join('\n')) as {
          jsonrpc?: string;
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
    return JSON.parse(rawText) as {
      jsonrpc?: string;
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
  } catch {
    if (rawText.includes('data:')) {
      return parseSse(rawText);
    }
    throw new Error('Slack MCP server returned invalid JSON.');
  }
}

export async function callSlackMcpRpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string
): Promise<{ result: unknown; sessionId?: string }> {
  const headers: Record<string, string> = {
    Authorization: buildBearerHeader(token),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
  };
  const id = 1;
  const res = await fetch(SLACK_REMOTE_MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });

  if (!res.ok) {
    const err = new Error(
      `Slack MCP error (${res.status}): ${res.statusText || 'Unauthorized'}`
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  const nextSession = res.headers.get('mcp-session-id')?.trim() || sessionId;
  const payload = await parseSlackMcpResponse(res, id);
  if (payload.error) {
    throw new Error(payload.error.message || 'Slack MCP RPC error');
  }
  return { result: payload.result, sessionId: nextSession };
}

export async function initializeSlackMcpSession(token: string): Promise<string | undefined> {
  const init = await callSlackMcpRpc(token, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'employee-agents', version: '1.0.0' }
  });

  try {
    const headers: Record<string, string> = {
      Authorization: buildBearerHeader(token),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(init.sessionId ? { 'Mcp-Session-Id': init.sessionId } : {})
    };
    await fetch(SLACK_REMOTE_MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    });
  } catch {
    // Non-fatal notification failure
  }

  return init.sessionId;
}

export async function discoverSlackMcpTools(
  token: string,
  sessionId?: string
): Promise<ConnectorToolSpec[]> {
  const activeSession = sessionId ?? (await initializeSlackMcpSession(token));
  const listRes = await callSlackMcpRpc(token, 'tools/list', {}, activeSession);
  const rawTools = Array.isArray((listRes.result as { tools?: unknown[] } | undefined)?.tools)
    ? ((listRes.result as { tools: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }> }).tools)
    : [];

  return rawTools
    .filter((tool): tool is { name: string; description?: string; inputSchema?: Record<string, unknown> } =>
      Boolean(tool?.name && typeof tool.name === 'string')
    )
    .map((tool) => ({
      name: tool.name,
      description: tool.description || `Slack MCP tool (${tool.name})`,
      inputSchema:
        tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} },
      risk: 'network'
    }));
}

export async function callSlackMcpTool(
  token: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const sessionId = await initializeSlackMcpSession(token);
  const callRes = await callSlackMcpRpc(
    token,
    'tools/call',
    {
      name: toolName,
      arguments: args
    },
    sessionId
  );
  return callRes.result;
}
