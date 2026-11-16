import {
  createBearerHeaders,
  parseConnectorResponse,
  type ConnectorProvider
} from '../types';

export const googleWorkspaceConnectorProvider: ConnectorProvider = {
  definition: {
    id: 'google-workspace',
    name: 'Google Workspace',
    description: 'Connect Gmail, Drive, and Calendar via OAuth2.',
    authType: 'oauth2',
    oauthAuthorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    oauthTokenUrl: 'https://oauth2.googleapis.com/token',
    defaultScopes: [
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/gmail.readonly'
    ],
    tools: [
      {
        name: 'list_drive_files',
        description: 'List recent files from Google Drive.',
        inputSchema: {
          type: 'object',
          properties: { page_size: { type: 'number' } }
        },
        risk: 'network'
      }
    ]
  },

  getOAuthClientDefaults() {
    return {
      clientId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim(),
      clientSecret: (process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim() || undefined
    };
  },

  async verify(token: string) {
    const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    });
    const data = (await res.json().catch(() => ({}))) as {
      email?: string;
      name?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Google Workspace verification failed (${res.status}): ${data.error?.message || res.statusText || 'Unauthorized'}`
      };
    }
    return { ok: true, accountLabel: data.email || data.name || undefined };
  },

  async dispatch(toolName: string, token: string, args: Record<string, unknown>) {
    if (toolName === 'list_drive_files') {
      const headers = createBearerHeaders(token);
      const pageSize = Number(args.page_size || 20);
      const res = await fetch(`https://www.googleapis.com/drive/v3/files?pageSize=${pageSize}`, { headers });
      return parseConnectorResponse(res, 'Google Workspace');
    }
    throw new Error(`Unsupported connector tool: google-workspace.${toolName}`);
  }
};
