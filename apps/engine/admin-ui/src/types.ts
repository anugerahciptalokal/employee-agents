export const ROLE_CODE = {
  OWNER: 1,
  COADMIN: 2,
  MEMBER: 3
} as const;

export type OssRoleCode = (typeof ROLE_CODE)[keyof typeof ROLE_CODE];

export const USER_STATUS = {
  SUSPENDED: 0,
  ACTIVE: 1
} as const;

export type OssUserStatusCode = (typeof USER_STATUS)[keyof typeof USER_STATUS];

export const GATEWAY_SOURCE = {
  CUSTOM: 1,
  PLATFORM: 2
} as const;

export type OssGatewaySourceCode = (typeof GATEWAY_SOURCE)[keyof typeof GATEWAY_SOURCE];

export const GATEWAY_STATUS = {
  DISABLED: 0,
  ACTIVE: 1
} as const;

export type OssGatewayStatusCode = (typeof GATEWAY_STATUS)[keyof typeof GATEWAY_STATUS];

export type OssGatewayResetPeriod = 'rolling' | 'monthly' | 'daily' | 'manual';

export interface OssGateway {
  id: string;
  name: string;
  provider: string;
  source_type: OssGatewaySourceCode;
  base_url: string;
  model: string;
  api_key_masked: string | null;
  status: OssGatewayStatusCode;
  is_default: 0 | 1;
  max_tokens_per_user: number;
  window_5h_max_tokens: number;
  weekly_max_tokens: number;
  reset_period: OssGatewayResetPeriod;
  created_at: number;
  updated_at: number;
}

export interface PlatformGatewayOption {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  model: string;
  description?: string;
}

export interface OssUser {
  id: string;
  email: string;
  name: string;
  role: OssRoleCode;
  role_label: string;
  status: OssUserStatusCode;
  status_label: string;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

export interface OssSession {
  id: string;
  user_id: string;
  user_email: string;
  user_name: string;
  user_role: OssRoleCode;
  user_role_label: string;
  ip_address: string | null;
  user_agent: string | null;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

export interface OssAuditLog {
  id: string;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
  action: string;
  target_user_id: string | null;
  target_email: string | null;
  target_name: string | null;
  metadata: Record<string, unknown>;
  created_at: number;
}

export interface OssOverview {
  total_users: number;
  active_users: number;
  suspended_users: number;
  owners: number;
  coadmins: number;
  members: number;
  active_sessions: number;
  recent_logs: OssAuditLog[];
}
