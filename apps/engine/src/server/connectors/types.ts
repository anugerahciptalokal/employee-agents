import type { ToolRisk } from '@employee-agents/contracts/contracts/tool';

export type ConnectorAuthType = 'api_token' | 'oauth2' | 'mcp_oauth';

export interface ConnectorToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: ToolRisk;
}

export interface ConnectorDefinition {
  id: string;
  name: string;
  description: string;
  authType: ConnectorAuthType;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  mcpServerUrl?: string;
  requiresStaticOAuthClient?: boolean;
  defaultScopes?: string[];
  tokenHelpText?: string;
  tools: ConnectorToolSpec[];
}

export interface ConnectorVerifyResult {
  ok: boolean;
  status?: number;
  accountLabel?: string;
  error?: string;
  discoveredTools?: ConnectorToolSpec[];
}

export interface ConnectorOAuthDefaults {
  clientId: string;
  clientSecret?: string;
}

export interface ConnectorProvider {
  definition: ConnectorDefinition;
  getOAuthClientDefaults?: () => ConnectorOAuthDefaults;
  resolveToolsForToken?: (token: string) => ConnectorToolSpec[] | undefined;
  verify: (token: string) => Promise<ConnectorVerifyResult>;
  dispatch: (toolName: string, token: string, args: Record<string, unknown>) => Promise<unknown>;
}

export function createBearerHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...extra
  };
}

export async function parseConnectorResponse(res: Response, provider: string): Promise<unknown> {
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string | { message?: string };
    message?: string;
  };
  if (!res.ok) {
    const detail =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || data.message || res.statusText || 'Request failed';
    const err = new Error(`${provider} API error (${res.status}): ${detail}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  if (provider === 'Slack' && data.ok === false) {
    throw new Error(`Slack API error: ${typeof data.error === 'string' ? data.error : 'unknown_error'}`);
  }
  return data;
}
