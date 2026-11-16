import type {
  OssAuditLog,
  OssGateway,
  OssGatewayResetPeriod,
  OssGatewaySourceCode,
  OssGatewayStatusCode,
  OssOverview,
  OssRoleCode,
  OssSession,
  OssUser,
  OssUserStatusCode,
  PlatformGatewayOption
} from './types';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, message: string, code = 'API_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      ...headers,
      ...(init.headers as Record<string, string> | undefined)
    }
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ApiError(
        res.status || 500,
        `Unexpected non-JSON response from ${path} (HTTP ${res.status}).`,
        'INVALID_RESPONSE'
      );
    }
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.error || `Request failed with status ${res.status}`),
      String(data.code || 'API_ERROR')
    );
  }
  return data as T;
}

export const ossAdminApi = {
  getSetupStatus: () =>
    request<{ initialized: boolean; sso_enabled?: boolean }>('/api/oss-admin/setup/status'),

  setupOwner: (payload: { name: string; email: string; password: string }) =>
    request<{ user: OssUser }>('/api/oss-admin/setup', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  login: (payload: { email: string; password: string }) =>
    request<{ user: OssUser }>('/api/oss-admin/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  logout: () =>
    request<{ success: boolean }>('/api/oss-admin/auth/logout', {
      method: 'POST'
    }),

  getMe: () =>
    request<{ user: OssUser; session_id: string; user_mode?: 'oss' | 'workspace' }>(
      '/api/oss-admin/auth/me'
    ),

  getOverview: () => request<OssOverview>('/api/oss-admin/overview'),

  listUsers: () => request<{ users: OssUser[] }>('/api/oss-admin/users'),

  getUser: (id: string) =>
    request<{ user: OssUser; sessions: OssSession[] }>(
      `/api/oss-admin/users/${encodeURIComponent(id)}`
    ),

  createUser: (payload: {
    name?: string;
    email: string;
    password?: string;
    role: OssRoleCode;
  }) =>
    request<{
      user?: OssUser;
      invite_url?: string;
      invited_email?: string;
      already_member?: boolean;
      email_sent?: boolean;
      email_error?: string;
    }>('/api/oss-admin/users', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateUser: (
    id: string,
    payload: { name?: string; role?: OssRoleCode; status?: OssUserStatusCode }
  ) =>
    request<{ user: OssUser }>(`/api/oss-admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),

  resetPassword: (id: string, password: string) =>
    request<{ success: boolean }>(`/api/oss-admin/users/${encodeURIComponent(id)}/password`, {
      method: 'POST',
      body: JSON.stringify({ password })
    }),

  resendInvite: (id: string) =>
    request<{ email: string; email_sent: boolean; email_error?: string }>(
      `/api/oss-admin/users/${encodeURIComponent(id)}/resend-invite`,
      { method: 'POST' }
    ),

  deleteUser: (id: string) =>
    request<{ success: boolean }>(`/api/oss-admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),

  listSessions: () => request<{ sessions: OssSession[] }>('/api/oss-admin/sessions'),

  revokeSession: (id: string) =>
    request<{ success: boolean }>(`/api/oss-admin/sessions/${encodeURIComponent(id)}/revoke`, {
      method: 'POST'
    }),

  listAuditLogs: (limit = 100) =>
    request<{ logs: OssAuditLog[] }>(`/api/oss-admin/audit-logs?limit=${limit}`),

  listGateways: () =>
    request<{ gateways: OssGateway[]; platform_gateways: PlatformGatewayOption[] }>(
      '/api/oss-admin/gateways'
    ),

  createGateway: (payload: {
    id?: string;
    name: string;
    provider: string;
    source_type: OssGatewaySourceCode;
    base_url: string;
    model: string;
    api_key?: string;
    is_default?: 0 | 1;
    max_tokens_per_user?: number;
    window_5h_max_tokens?: number;
    weekly_max_tokens?: number;
    reset_period?: OssGatewayResetPeriod;
  }) =>
    request<{ gateway: OssGateway }>('/api/oss-admin/gateways', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateGateway: (
    id: string,
    payload: {
      name?: string;
      base_url?: string;
      model?: string;
      api_key?: string;
      status?: OssGatewayStatusCode;
      is_default?: 0 | 1;
      max_tokens_per_user?: number;
      window_5h_max_tokens?: number;
      weekly_max_tokens?: number;
      reset_period?: OssGatewayResetPeriod;
    }
  ) =>
    request<{ gateway: OssGateway }>(`/api/oss-admin/gateways/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),

  deleteGateway: (id: string) =>
    request<{ success: boolean }>(`/api/oss-admin/gateways/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),

  getWorkspaceAgentsAndChannels: () =>
    request<{
      agents: Array<{ id: string; name: string; model: string; systemPrompt?: string }>;
      channels: Array<{ id: string; name: string; description?: string; agentIds: string[] }>;
    }>('/api/workspace'),

  saveAgent: (payload: { id: string; name: string; model: string; systemPrompt?: string }) =>
    request<{ success: boolean; id: string }>('/api/agents', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  deleteAgent: (id: string) =>
    request<{ success: boolean; id: string }>(`/api/agents/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    }),

  deleteChannel: (id: string) =>
    request<{ success: boolean; id: string }>(`/api/channels/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    })
};
