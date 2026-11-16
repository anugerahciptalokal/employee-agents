import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'crypto';
import { Pool } from 'pg';
import { decryptSecret, encryptSecret } from './secret-cipher';

export const OSS_ADMIN_COOKIE_NAME = 'ea_oss_admin_session';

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

export const ROLE_LABELS: Record<OssRoleCode, string> = {
  [ROLE_CODE.OWNER]: 'owner',
  [ROLE_CODE.COADMIN]: 'coadmin',
  [ROLE_CODE.MEMBER]: 'member'
};

export const STATUS_LABELS: Record<OssUserStatusCode, string> = {
  [USER_STATUS.SUSPENDED]: 'suspended',
  [USER_STATUS.ACTIVE]: 'active'
};

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function buildOssUserAdminDdl(schema?: string): string {
  const prefix = schema ? `"${schema}".` : '';
  const createSchemaStmt = schema ? `CREATE SCHEMA IF NOT EXISTS "${schema}";\n` : '';
  return `${createSchemaStmt}
CREATE TABLE IF NOT EXISTS ${prefix}users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role SMALLINT NOT NULL DEFAULT 3 CHECK (role IN (1, 2, 3)),
  status SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (0, 1)),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_login_at BIGINT
);

CREATE TABLE IF NOT EXISTS ${prefix}sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ${prefix}users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  ip_address TEXT,
  user_agent TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON ${prefix}sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON ${prefix}sessions(token_hash);

CREATE TABLE IF NOT EXISTS ${prefix}audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES ${prefix}users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_user_id TEXT REFERENCES ${prefix}users(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON ${prefix}audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS ${prefix}gateways (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  source_type SMALLINT NOT NULL DEFAULT 1 CHECK (source_type IN (1, 2)),
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  api_key_enc TEXT,
  api_key_masked TEXT,
  status SMALLINT NOT NULL DEFAULT 1 CHECK (status IN (0, 1)),
  is_default SMALLINT NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  max_tokens_per_user BIGINT NOT NULL DEFAULT 0,
  window_5h_max_tokens BIGINT NOT NULL DEFAULT 0,
  weekly_max_tokens BIGINT NOT NULL DEFAULT 0,
  reset_period TEXT NOT NULL DEFAULT 'rolling',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

ALTER TABLE ${prefix}gateways ADD COLUMN IF NOT EXISTS max_tokens_per_user BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${prefix}gateways ADD COLUMN IF NOT EXISTS window_5h_max_tokens BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${prefix}gateways ADD COLUMN IF NOT EXISTS weekly_max_tokens BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ${prefix}gateways ADD COLUMN IF NOT EXISTS reset_period TEXT NOT NULL DEFAULT 'rolling';

CREATE INDEX IF NOT EXISTS idx_gateways_status ON ${prefix}gateways(status);
`;
}

export const OSS_USER_ADMIN_DDL = buildOssUserAdminDdl();

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface PgQueryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<T>>;
  end?: () => Promise<void>;
}

export interface OssUserRecord {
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

export interface OssSessionRecord {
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

export interface OssAuditLogRecord {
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

export type OssGatewayResetPeriod = 'rolling' | 'monthly' | 'daily' | 'manual';

export interface OssGatewayRecord {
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

export class OssAdminError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, message: string, code = 'OSS_ADMIN_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isValidRoleCode(value: unknown): value is OssRoleCode {
  return value === ROLE_CODE.OWNER || value === ROLE_CODE.COADMIN || value === ROLE_CODE.MEMBER;
}

export function isValidStatusCode(value: unknown): value is OssUserStatusCode {
  return value === USER_STATUS.SUSPENDED || value === USER_STATUS.ACTIVE;
}

export function parseRoleInput(input: unknown): OssRoleCode | null {
  if (typeof input === 'number' && isValidRoleCode(input)) return input;
  if (typeof input === 'string') {
    const trimmed = input.trim().toLowerCase();
    if (trimmed === '1' || trimmed === 'owner') return ROLE_CODE.OWNER;
    if (trimmed === '2' || trimmed === 'coadmin' || trimmed === 'co-admin') return ROLE_CODE.COADMIN;
    if (trimmed === '3' || trimmed === 'member') return ROLE_CODE.MEMBER;
  }
  return null;
}

export function parseStatusInput(input: unknown): OssUserStatusCode | null {
  if (typeof input === 'number' && isValidStatusCode(input)) return input;
  if (typeof input === 'string') {
    const trimmed = input.trim().toLowerCase();
    if (trimmed === '0' || trimmed === 'suspended') return USER_STATUS.SUSPENDED;
    if (trimmed === '1' || trimmed === 'active') return USER_STATUS.ACTIVE;
  }
  return null;
}

function toNumber(val: unknown): number {
  if (typeof val === 'number') return val;
  return Number(val ?? 0);
}

function toNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  return Number(val);
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function validateEmail(email: string): string {
  const normalized = normalizeEmail(email);
  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new OssAdminError(400, 'Please enter a valid email address.', 'INVALID_EMAIL');
  }
  return normalized;
}

function validateName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 100) {
    throw new OssAdminError(400, 'Name must be between 2 and 100 characters.', 'INVALID_NAME');
  }
  return trimmed;
}

function validatePassword(password: string): void {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new OssAdminError(400, 'Password must be between 8 and 128 characters.', 'INVALID_PASSWORD');
  }
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  if (!salt || !hex) return false;
  try {
    const derived = scryptSync(password, salt, 64);
    const expected = Buffer.from(hex, 'hex');
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function maskApiKey(rawKey: string | null | undefined): string | null {
  const trimmed = (rawKey || '').trim();
  if (!trimmed) return null;
  if (trimmed.length <= 10) return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

function normalizeResetPeriod(val: unknown): OssGatewayResetPeriod {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'monthly' || s === 'daily' || s === 'manual' || s === 'rolling') return s;
  return 'rolling';
}

function normalizeNonNegativeInt(val: unknown): number {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function mapGatewayRow(row: Record<string, unknown>): OssGatewayRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    provider: String(row.provider),
    source_type: Number(row.source_type) as OssGatewaySourceCode,
    base_url: String(row.base_url),
    model: String(row.model),
    api_key_masked: row.api_key_masked ? String(row.api_key_masked) : null,
    status: Number(row.status) as OssGatewayStatusCode,
    is_default: (Number(row.is_default) === 1 ? 1 : 0) as 0 | 1,
    max_tokens_per_user: normalizeNonNegativeInt(row.max_tokens_per_user),
    window_5h_max_tokens: normalizeNonNegativeInt(row.window_5h_max_tokens),
    weekly_max_tokens: normalizeNonNegativeInt(row.weekly_max_tokens),
    reset_period: normalizeResetPeriod(row.reset_period),
    created_at: toNumber(row.created_at),
    updated_at: toNumber(row.updated_at)
  };
}

function mapUserRow(row: Record<string, unknown>): OssUserRecord {
  const role = Number(row.role) as OssRoleCode;
  const status = Number(row.status) as OssUserStatusCode;
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    role,
    role_label: ROLE_LABELS[role] || 'member',
    status,
    status_label: STATUS_LABELS[status] || 'suspended',
    created_at: toNumber(row.created_at),
    updated_at: toNumber(row.updated_at),
    last_login_at: toNullableNumber(row.last_login_at)
  };
}

export function createOssPgPoolFromEnv(): Pool | null {
  const url = process.env.OSS_ADMIN_DATABASE_URL?.trim();
  if (url) {
    return new Pool({ connectionString: url, max: 10 });
  }
  const host = process.env.OSS_PG_HOST?.trim();
  const database = process.env.OSS_PG_DATABASE?.trim();
  const user = process.env.OSS_PG_USER?.trim();
  if (!host || !database || !user) {
    return null;
  }
  const port = Number.parseInt(process.env.OSS_PG_PORT || '5432', 10);
  return new Pool({
    host,
    port: Number.isFinite(port) ? port : 5432,
    user,
    password: process.env.OSS_PG_PASSWORD || '',
    database,
    max: 10
  });
}

export class OssUserStore {
  private readonly db: PgQueryable;
  private readonly schema: string | undefined;
  private readonly tUsers: string;
  private readonly tSessions: string;
  private readonly tAudit: string;
  private readonly tGateways: string;
  private schemaReady = false;

  constructor(db: PgQueryable, options?: { schema?: string }) {
    this.db = db;
    const rawSchema = options?.schema?.trim();
    if (rawSchema) {
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(rawSchema)) {
        throw new Error(`Invalid PostgreSQL schema name: ${rawSchema}`);
      }
      this.schema = rawSchema;
      this.tUsers = `"${rawSchema}".users`;
      this.tSessions = `"${rawSchema}".sessions`;
      this.tAudit = `"${rawSchema}".audit_logs`;
      this.tGateways = `"${rawSchema}".gateways`;
    } else {
      this.schema = undefined;
      this.tUsers = 'users';
      this.tSessions = 'sessions';
      this.tAudit = 'audit_logs';
      this.tGateways = 'gateways';
    }
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    const ddl = buildOssUserAdminDdl(this.schema);
    const statements = ddl
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await this.db.query(stmt);
    }
    this.schemaReady = true;
  }

  async close(): Promise<void> {
    if (typeof this.db.end === 'function') {
      await this.db.end();
    }
  }

  async isInitialized(): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${this.tUsers} WHERE role = $1`,
      [ROLE_CODE.OWNER]
    );
    return Number(res.rows[0]?.count ?? 0) > 0;
  }

  async setupOwner(input: {
    name: string;
    email: string;
    password: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ user: OssUserRecord; sessionToken: string; expiresAt: number }> {
    await this.ensureSchema();
    if (await this.isInitialized()) {
      throw new OssAdminError(409, 'Owner account is already initialized.', 'ALREADY_INITIALIZED');
    }

    const name = validateName(input.name);
    const email = validateEmail(input.email);
    validatePassword(input.password);

    const now = Date.now();
    const id = randomUUID();
    const passwordHash = hashPassword(input.password);

    const inserted = await this.db.query<Record<string, unknown>>(
      `INSERT INTO ${this.tUsers} (id, email, name, password_hash, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [id, email, name, passwordHash, ROLE_CODE.OWNER, USER_STATUS.ACTIVE, now, now]
    );

    const user = mapUserRow(inserted.rows[0]);
    const session = await this.createSession(user.id, input.ipAddress ?? null, input.userAgent ?? null);
    await this.recordAudit(user.id, 'setup_owner', user.id, { email: user.email, role: user.role });

    return { user, sessionToken: session.rawToken, expiresAt: session.expiresAt };
  }

  async login(input: {
    email: string;
    password: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ user: OssUserRecord; sessionToken: string; expiresAt: number }> {
    await this.ensureSchema();
    const email = validateEmail(input.email);
    if (!input.password) {
      throw new OssAdminError(400, 'Password is required.', 'INVALID_PASSWORD');
    }

    const found = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tUsers} WHERE email = $1`,
      [email]
    );
    const row = found.rows[0];
    if (!row || !verifyPassword(input.password, String(row.password_hash))) {
      throw new OssAdminError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS');
    }

    const user = mapUserRow(row);
    if (user.status !== USER_STATUS.ACTIVE) {
      throw new OssAdminError(403, 'This account is suspended.', 'ACCOUNT_SUSPENDED');
    }
    if (user.role !== ROLE_CODE.OWNER && user.role !== ROLE_CODE.COADMIN) {
      throw new OssAdminError(
        403,
        'Only owner and coadmin accounts can sign in to the Admin Console.',
        'FORBIDDEN_ROLE'
      );
    }

    const now = Date.now();
    await this.db.query(`UPDATE ${this.tUsers} SET last_login_at = $1, updated_at = $2 WHERE id = $3`, [
      now,
      now,
      user.id
    ]);
    user.last_login_at = now;
    user.updated_at = now;

    const session = await this.createSession(user.id, input.ipAddress ?? null, input.userAgent ?? null);
    await this.recordAudit(user.id, 'admin_login', user.id, { role: user.role });

    return { user, sessionToken: session.rawToken, expiresAt: session.expiresAt };
  }

  private async createSession(
    userId: string,
    ipAddress: string | null,
    userAgent: string | null
  ): Promise<{ id: string; rawToken: string; expiresAt: number }> {
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    const id = randomUUID();
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = hashSessionToken(rawToken);

    await this.db.query(
      `INSERT INTO ${this.tSessions} (id, user_id, token_hash, ip_address, user_agent, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, userId, tokenHash, ipAddress, userAgent, now, expiresAt]
    );

    return { id, rawToken, expiresAt };
  }

  async authenticateSession(rawToken: string | null): Promise<{
    user: OssUserRecord;
    sessionId: string;
  } | null> {
    if (!rawToken) return null;
    await this.ensureSchema();
    const tokenHash = hashSessionToken(rawToken);
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT
         s.id AS session_id,
         s.created_at AS session_created_at,
         s.expires_at AS session_expires_at,
         s.revoked_at AS session_revoked_at,
         u.id, u.email, u.name, u.role, u.status, u.created_at, u.updated_at, u.last_login_at
       FROM ${this.tSessions} s
       JOIN ${this.tUsers} u ON u.id = s.user_id
       WHERE s.token_hash = $1`,
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.session_revoked_at !== null && row.session_revoked_at !== undefined) return null;
    if (toNumber(row.session_expires_at) <= Date.now()) return null;

    const user = mapUserRow(row);
    if (user.status !== USER_STATUS.ACTIVE) return null;
    if (user.role !== ROLE_CODE.OWNER && user.role !== ROLE_CODE.COADMIN) return null;

    return { user, sessionId: String(row.session_id) };
  }

  async syncExternalAdmin(identity: {
    externalId: string;
    email: string;
    name: string;
    role: OssRoleCode;
  }): Promise<OssUserRecord> {
    await this.ensureSchema();
    if (identity.role !== ROLE_CODE.OWNER && identity.role !== ROLE_CODE.COADMIN) {
      throw new OssAdminError(
        403,
        'Only owner and coadmin accounts can access the User Admin Console.',
        'FORBIDDEN_ROLE'
      );
    }

    const email = validateEmail(identity.email);
    const safeName =
      identity.name.trim().length >= 2
        ? identity.name.trim().slice(0, 100)
        : email.split('@')[0] || 'Workspace Admin';
    const now = Date.now();

    const existingRes = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tUsers} WHERE email = $1`,
      [email]
    );
    const existingRow = existingRes.rows[0];

    if (existingRow) {
      const existingUser = mapUserRow(existingRow);
      if (existingUser.status !== USER_STATUS.ACTIVE) {
        throw new OssAdminError(403, 'This account is suspended.', 'ACCOUNT_SUSPENDED');
      }
      if (existingUser.name !== safeName || existingUser.role !== identity.role) {
        const updated = await this.db.query<Record<string, unknown>>(
          `UPDATE ${this.tUsers} SET name = $1, role = $2, status = $3, updated_at = $4 WHERE id = $5 RETURNING *`,
          [safeName, identity.role, existingUser.status, now, existingUser.id]
        );
        return mapUserRow(updated.rows[0]);
      }
      return existingUser;
    }

    const id = identity.externalId || randomUUID();
    const randomPasswordHash = hashPassword(randomBytes(24).toString('hex'));
    const inserted = await this.db.query<Record<string, unknown>>(
      `INSERT INTO ${this.tUsers} (id, email, name, password_hash, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [id, email, safeName, randomPasswordHash, identity.role, USER_STATUS.ACTIVE, now, now]
    );
    const created = mapUserRow(inserted.rows[0]);
    await this.recordAudit(created.id, 'sso_admin_synced', created.id, {
      email: created.email,
      role: created.role
    });
    return created;
  }

  async logout(rawToken: string | null): Promise<void> {
    if (!rawToken) return;
    await this.ensureSchema();
    const tokenHash = hashSessionToken(rawToken);
    await this.db.query(
      `UPDATE ${this.tSessions} SET revoked_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL`,
      [Date.now(), tokenHash]
    );
  }

  async listUsers(): Promise<OssUserRecord[]> {
    await this.ensureSchema();
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tUsers} ORDER BY role ASC, created_at DESC`
    );
    return res.rows.map(mapUserRow);
  }

  async getUserById(userId: string): Promise<OssUserRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tUsers} WHERE id = $1`,
      [userId]
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  private assertCanCreateRole(actor: OssUserRecord, targetRole: OssRoleCode): void {
    if (targetRole === ROLE_CODE.OWNER) {
      throw new OssAdminError(
        403,
        'Cannot assign owner role. Users under owner can only be coadmin or member.',
        'OWNER_ROLE_LOCKED'
      );
    }
    if (actor.role === ROLE_CODE.COADMIN && targetRole !== ROLE_CODE.MEMBER) {
      throw new OssAdminError(
        403,
        'Co-admin can only create member accounts.',
        'COADMIN_ROLE_RESTRICTED'
      );
    }
    if (actor.role !== ROLE_CODE.OWNER && actor.role !== ROLE_CODE.COADMIN) {
      throw new OssAdminError(403, 'Insufficient permissions.', 'FORBIDDEN');
    }
  }

  private assertCanManageTarget(
    actor: OssUserRecord,
    target: OssUserRecord,
    nextRole?: OssRoleCode
  ): void {
    if (target.role === ROLE_CODE.OWNER && actor.id !== target.id) {
      throw new OssAdminError(403, 'Owner account cannot be modified by other users.', 'OWNER_PROTECTED');
    }
    if (nextRole !== undefined && nextRole === ROLE_CODE.OWNER && target.role !== ROLE_CODE.OWNER) {
      throw new OssAdminError(
        403,
        'Cannot promote any user to owner. Maximum assignable role is coadmin.',
        'OWNER_ROLE_LOCKED'
      );
    }
    if (actor.role === ROLE_CODE.COADMIN) {
      if (target.role !== ROLE_CODE.MEMBER) {
        throw new OssAdminError(
          403,
          'Co-admin can only manage member accounts.',
          'COADMIN_TARGET_RESTRICTED'
        );
      }
      if (nextRole !== undefined && nextRole !== ROLE_CODE.MEMBER) {
        throw new OssAdminError(
          403,
          'Co-admin cannot promote members to coadmin or owner.',
          'COADMIN_ROLE_RESTRICTED'
        );
      }
    }
  }

  async createUser(
    actor: OssUserRecord,
    input: { name: string; email: string; password: string; role: OssRoleCode }
  ): Promise<OssUserRecord> {
    await this.ensureSchema();
    this.assertCanCreateRole(actor, input.role);

    const name = validateName(input.name);
    const email = validateEmail(input.email);
    validatePassword(input.password);

    const now = Date.now();
    const id = randomUUID();
    const passwordHash = hashPassword(input.password);

    try {
      const inserted = await this.db.query<Record<string, unknown>>(
        `INSERT INTO ${this.tUsers} (id, email, name, password_hash, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [id, email, name, passwordHash, input.role, USER_STATUS.ACTIVE, now, now]
      );
      const user = mapUserRow(inserted.rows[0]);
      await this.recordAudit(actor.id, 'user_created', user.id, {
        email: user.email,
        role: user.role,
        status: user.status
      });
      return user;
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === '23505') {
        throw new OssAdminError(409, 'A user with that email already exists.', 'EMAIL_EXISTS');
      }
      throw err;
    }
  }

  async updateUser(
    actor: OssUserRecord,
    targetId: string,
    patch: { name?: string; role?: OssRoleCode; status?: OssUserStatusCode }
  ): Promise<OssUserRecord> {
    await this.ensureSchema();
    const target = await this.getUserById(targetId);
    if (!target) {
      throw new OssAdminError(404, 'User not found.', 'NOT_FOUND');
    }

    if (actor.id === target.id && patch.status === USER_STATUS.SUSPENDED) {
      throw new OssAdminError(400, 'You cannot suspend your own account.', 'CANNOT_SUSPEND_SELF');
    }
    if (actor.id === target.id && patch.role !== undefined && patch.role !== target.role) {
      throw new OssAdminError(400, 'You cannot change your own role.', 'CANNOT_CHANGE_OWN_ROLE');
    }

    this.assertCanManageTarget(actor, target, patch.role);

    const nextName = patch.name !== undefined ? validateName(patch.name) : target.name;
    const nextRole = patch.role !== undefined ? patch.role : target.role;
    const nextStatus = patch.status !== undefined ? patch.status : target.status;
    const now = Date.now();

    const updated = await this.db.query<Record<string, unknown>>(
      `UPDATE ${this.tUsers} SET name = $1, role = $2, status = $3, updated_at = $4 WHERE id = $5 RETURNING *`,
      [nextName, nextRole, nextStatus, now, target.id]
    );
    const user = mapUserRow(updated.rows[0]);

    if (nextStatus === USER_STATUS.SUSPENDED && target.status !== USER_STATUS.SUSPENDED) {
      await this.db.query(
        `UPDATE ${this.tSessions} SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`,
        [now, target.id]
      );
      await this.recordAudit(actor.id, 'user_suspended', target.id, {
        previous_status: target.status,
        status: nextStatus
      });
    } else if (nextStatus === USER_STATUS.ACTIVE && target.status !== USER_STATUS.ACTIVE) {
      await this.recordAudit(actor.id, 'user_activated', target.id, {
        previous_status: target.status,
        status: nextStatus
      });
    }

    if (nextRole !== target.role) {
      await this.recordAudit(actor.id, 'user_role_changed', target.id, {
        previous_role: target.role,
        role: nextRole
      });
    } else if (nextName !== target.name) {
      await this.recordAudit(actor.id, 'user_updated', target.id, { name: nextName });
    }

    return user;
  }

  async resetPassword(actor: OssUserRecord, targetId: string, newPassword: string): Promise<void> {
    await this.ensureSchema();
    const target = await this.getUserById(targetId);
    if (!target) {
      throw new OssAdminError(404, 'User not found.', 'NOT_FOUND');
    }
    this.assertCanManageTarget(actor, target);
    validatePassword(newPassword);

    const now = Date.now();
    const hash = hashPassword(newPassword);
    await this.db.query(`UPDATE ${this.tUsers} SET password_hash = $1, updated_at = $2 WHERE id = $3`, [
      hash,
      now,
      target.id
    ]);
    await this.db.query(
      `UPDATE ${this.tSessions} SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`,
      [now, target.id]
    );
    await this.recordAudit(actor.id, 'password_reset', target.id, { email: target.email });
  }

  async deleteUser(actor: OssUserRecord, targetId: string): Promise<void> {
    await this.ensureSchema();
    const target = await this.getUserById(targetId);
    if (!target) {
      throw new OssAdminError(404, 'User not found.', 'NOT_FOUND');
    }
    if (actor.id === target.id) {
      throw new OssAdminError(400, 'You cannot delete your own account.', 'CANNOT_DELETE_SELF');
    }
    this.assertCanManageTarget(actor, target);

    await this.recordAudit(actor.id, 'user_deleted', null, {
      deleted_user_id: target.id,
      email: target.email,
      role: target.role
    });
    await this.db.query(`DELETE FROM ${this.tUsers} WHERE id = $1`, [target.id]);
  }

  async listActiveSessions(userId?: string): Promise<OssSessionRecord[]> {
    await this.ensureSchema();
    const now = Date.now();
    const sql = userId
      ? `SELECT s.id, s.user_id, u.email AS user_email, u.name AS user_name, u.role AS user_role,
                s.ip_address, s.user_agent, s.created_at, s.expires_at, s.revoked_at
         FROM ${this.tSessions} s
         JOIN ${this.tUsers} u ON u.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > $1 AND s.user_id = $2
         ORDER BY s.created_at DESC`
      : `SELECT s.id, s.user_id, u.email AS user_email, u.name AS user_name, u.role AS user_role,
                s.ip_address, s.user_agent, s.created_at, s.expires_at, s.revoked_at
         FROM ${this.tSessions} s
         JOIN ${this.tUsers} u ON u.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > $1
         ORDER BY s.created_at DESC`;
    const res = await this.db.query<Record<string, unknown>>(sql, userId ? [now, userId] : [now]);
    return res.rows.map((r) => {
      const role = Number(r.user_role) as OssRoleCode;
      return {
        id: String(r.id),
        user_id: String(r.user_id),
        user_email: String(r.user_email),
        user_name: String(r.user_name),
        user_role: role,
        user_role_label: ROLE_LABELS[role] || 'member',
        ip_address: r.ip_address ? String(r.ip_address) : null,
        user_agent: r.user_agent ? String(r.user_agent) : null,
        created_at: toNumber(r.created_at),
        expires_at: toNumber(r.expires_at),
        revoked_at: toNullableNumber(r.revoked_at)
      };
    });
  }

  async revokeSession(actor: OssUserRecord, sessionId: string): Promise<void> {
    await this.ensureSchema();
    const found = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tSessions} WHERE id = $1`,
      [sessionId]
    );
    const session = found.rows[0];
    if (!session) {
      throw new OssAdminError(404, 'Session not found.', 'NOT_FOUND');
    }
    const targetUser = await this.getUserById(String(session.user_id));
    if (targetUser && actor.id !== targetUser.id) {
      this.assertCanManageTarget(actor, targetUser);
    }

    await this.db.query(
      `UPDATE ${this.tSessions} SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL`,
      [Date.now(), sessionId]
    );
    await this.recordAudit(actor.id, 'session_revoked', targetUser?.id ?? null, {
      session_id: sessionId
    });
  }

  async listAuditLogs(limit = 50): Promise<OssAuditLogRecord[]> {
    await this.ensureSchema();
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 200);
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT
         a.id, a.actor_user_id, a.action, a.target_user_id, a.metadata, a.created_at,
         actor.email AS actor_email, actor.name AS actor_name,
         target.email AS target_email, target.name AS target_name
       FROM ${this.tAudit} a
       LEFT JOIN ${this.tUsers} actor ON actor.id = a.actor_user_id
       LEFT JOIN ${this.tUsers} target ON target.id = a.target_user_id
       ORDER BY a.created_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      actor_user_id: r.actor_user_id ? String(r.actor_user_id) : null,
      actor_email: r.actor_email ? String(r.actor_email) : null,
      actor_name: r.actor_name ? String(r.actor_name) : null,
      action: String(r.action),
      target_user_id: r.target_user_id ? String(r.target_user_id) : null,
      target_email: r.target_email ? String(r.target_email) : null,
      target_name: r.target_name ? String(r.target_name) : null,
      metadata: (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<
        string,
        unknown
      >,
      created_at: toNumber(r.created_at)
    }));
  }

  async getOverview(): Promise<{
    total_users: number;
    active_users: number;
    suspended_users: number;
    owners: number;
    coadmins: number;
    members: number;
    active_sessions: number;
    recent_logs: OssAuditLogRecord[];
  }> {
    const [users, sessions, recentLogs] = await Promise.all([
      this.listUsers(),
      this.listActiveSessions(),
      this.listAuditLogs(8)
    ]);

    let activeUsers = 0;
    let suspendedUsers = 0;
    let owners = 0;
    let coadmins = 0;
    let members = 0;

    for (const u of users) {
      if (u.status === USER_STATUS.ACTIVE) activeUsers += 1;
      else suspendedUsers += 1;
      if (u.role === ROLE_CODE.OWNER) owners += 1;
      else if (u.role === ROLE_CODE.COADMIN) coadmins += 1;
      else members += 1;
    }

    return {
      total_users: users.length,
      active_users: activeUsers,
      suspended_users: suspendedUsers,
      owners,
      coadmins,
      members,
      active_sessions: sessions.length,
      recent_logs: recentLogs
    };
  }

  async listGateways(): Promise<OssGatewayRecord[]> {
    await this.ensureSchema();
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tGateways} ORDER BY is_default DESC, created_at DESC`
    );
    return res.rows.map(mapGatewayRow);
  }

  async getGatewayWithSecret(
    gatewayId: string
  ): Promise<{ gateway: OssGatewayRecord; rawApiKey: string | null } | null> {
    await this.ensureSchema();
    const res = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tGateways} WHERE id = $1`,
      [gatewayId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const gateway = mapGatewayRow(row);
    let rawApiKey: string | null = null;
    if (row.api_key_enc) {
      try {
        rawApiKey = decryptSecret(String(row.api_key_enc)).value;
      } catch {
        rawApiKey = null;
      }
    }
    return { gateway, rawApiKey };
  }

  async createGateway(
    actor: OssUserRecord,
    input: {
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
    }
  ): Promise<{ gateway: OssGatewayRecord; rawApiKey: string | null }> {
    await this.ensureSchema();
    if (actor.role !== ROLE_CODE.OWNER) {
      throw new OssAdminError(403, 'Only Owner can manage gateways.', 'OWNER_ONLY');
    }

    const name = input.name.trim();
    const provider = input.provider.trim().toLowerCase();
    const baseUrl = input.base_url.trim();
    const model = input.model.trim();
    if (!name || !provider || !baseUrl || !model) {
      throw new OssAdminError(400, 'Name, provider, base URL, and model are required.', 'INVALID_GATEWAY');
    }
    if (input.source_type !== GATEWAY_SOURCE.CUSTOM && input.source_type !== GATEWAY_SOURCE.PLATFORM) {
      throw new OssAdminError(400, 'Invalid gateway source_type.', 'INVALID_GATEWAY');
    }

    const rawApiKey = input.source_type === GATEWAY_SOURCE.CUSTOM ? (input.api_key || '').trim() : '';
    const apiKeyEnc = rawApiKey ? encryptSecret(rawApiKey) : null;
    const apiKeyMasked = rawApiKey ? maskApiKey(rawApiKey) : null;
    const isDefault: 0 | 1 = input.is_default === 1 ? 1 : 0;
    const resetPeriod = normalizeResetPeriod(input.reset_period);
    const maxTokensPerUser = normalizeNonNegativeInt(input.max_tokens_per_user);
    const window5hMaxTokens =
      resetPeriod === 'rolling' ? normalizeNonNegativeInt(input.window_5h_max_tokens) : 0;
    const weeklyMaxTokens =
      resetPeriod === 'rolling' ? normalizeNonNegativeInt(input.weekly_max_tokens) : 0;

    if (isDefault === 1) {
      await this.db.query(`UPDATE ${this.tGateways} SET is_default = 0`);
    }

    const now = Date.now();
    const id = (input.id || '').trim() || `gw_${randomUUID().slice(0, 12)}`;
    const inserted = await this.db.query<Record<string, unknown>>(
      `INSERT INTO ${this.tGateways}
         (id, name, provider, source_type, base_url, model, api_key_enc, api_key_masked, status, is_default, max_tokens_per_user, window_5h_max_tokens, weekly_max_tokens, reset_period, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       RETURNING *`,
      [
        id,
        name,
        provider,
        input.source_type,
        baseUrl,
        model,
        apiKeyEnc,
        apiKeyMasked,
        GATEWAY_STATUS.ACTIVE,
        isDefault,
        maxTokensPerUser,
        window5hMaxTokens,
        weeklyMaxTokens,
        resetPeriod,
        now,
        now
      ]
    );
    const gateway = mapGatewayRow(inserted.rows[0]);
    await this.recordAudit(actor.id, 'gateway_created', null, {
      gateway_id: gateway.id,
      name: gateway.name,
      provider: gateway.provider,
      source_type: gateway.source_type
    });
    return { gateway, rawApiKey: rawApiKey || null };
  }

  async updateGateway(
    actor: OssUserRecord,
    gatewayId: string,
    patch: {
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
  ): Promise<{ gateway: OssGatewayRecord; rawApiKey: string | null }> {
    await this.ensureSchema();
    if (actor.role !== ROLE_CODE.OWNER) {
      throw new OssAdminError(403, 'Only Owner can manage gateways.', 'OWNER_ONLY');
    }

    const found = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tGateways} WHERE id = $1`,
      [gatewayId]
    );
    const existing = found.rows[0];
    if (!existing) {
      throw new OssAdminError(404, 'Gateway not found.', 'NOT_FOUND');
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : String(existing.name);
    const nextBaseUrl = patch.base_url !== undefined ? patch.base_url.trim() : String(existing.base_url);
    const nextModel = patch.model !== undefined ? patch.model.trim() : String(existing.model);
    if (!nextName || !nextBaseUrl || !nextModel) {
      throw new OssAdminError(400, 'Name, base URL, and model cannot be empty.', 'INVALID_GATEWAY');
    }

    const nextStatus: OssGatewayStatusCode =
      patch.status !== undefined ? patch.status : (Number(existing.status) as OssGatewayStatusCode);
    const nextDefault: 0 | 1 =
      patch.is_default !== undefined
        ? patch.is_default === 1
          ? 1
          : 0
        : Number(existing.is_default) === 1
          ? 1
          : 0;

    if (nextDefault === 1) {
      await this.db.query(`UPDATE ${this.tGateways} SET is_default = 0`);
    }

    let nextApiKeyEnc = existing.api_key_enc ? String(existing.api_key_enc) : null;
    let nextApiKeyMasked = existing.api_key_masked ? String(existing.api_key_masked) : null;
    let resolvedRawKey: string | null = null;

    if (patch.api_key !== undefined && patch.api_key.trim()) {
      resolvedRawKey = patch.api_key.trim();
      nextApiKeyEnc = encryptSecret(resolvedRawKey);
      nextApiKeyMasked = maskApiKey(resolvedRawKey);
    } else if (nextApiKeyEnc) {
      try {
        resolvedRawKey = decryptSecret(nextApiKeyEnc).value;
      } catch {
        resolvedRawKey = null;
      }
    }

    const nextResetPeriod =
      patch.reset_period !== undefined
        ? normalizeResetPeriod(patch.reset_period)
        : normalizeResetPeriod(existing.reset_period);
    const nextMaxTokens =
      patch.max_tokens_per_user !== undefined
        ? normalizeNonNegativeInt(patch.max_tokens_per_user)
        : normalizeNonNegativeInt(existing.max_tokens_per_user);
    const next5hMax =
      nextResetPeriod === 'rolling'
        ? patch.window_5h_max_tokens !== undefined
          ? normalizeNonNegativeInt(patch.window_5h_max_tokens)
          : normalizeNonNegativeInt(existing.window_5h_max_tokens)
        : 0;
    const next7dMax =
      nextResetPeriod === 'rolling'
        ? patch.weekly_max_tokens !== undefined
          ? normalizeNonNegativeInt(patch.weekly_max_tokens)
          : normalizeNonNegativeInt(existing.weekly_max_tokens)
        : 0;

    const now = Date.now();
    const updated = await this.db.query<Record<string, unknown>>(
      `UPDATE ${this.tGateways}
       SET name = $1, base_url = $2, model = $3, api_key_enc = $4, api_key_masked = $5,
           status = $6, is_default = $7, max_tokens_per_user = $8, window_5h_max_tokens = $9,
           weekly_max_tokens = $10, reset_period = $11, updated_at = $12
       WHERE id = $13
       RETURNING *`,
      [
        nextName,
        nextBaseUrl,
        nextModel,
        nextApiKeyEnc,
        nextApiKeyMasked,
        nextStatus,
        nextDefault,
        nextMaxTokens,
        next5hMax,
        next7dMax,
        nextResetPeriod,
        now,
        gatewayId
      ]
    );
    const gateway = mapGatewayRow(updated.rows[0]);
    await this.recordAudit(actor.id, 'gateway_updated', null, {
      gateway_id: gateway.id,
      status: gateway.status,
      is_default: gateway.is_default
    });
    return { gateway, rawApiKey: resolvedRawKey };
  }

  async deleteGateway(actor: OssUserRecord, gatewayId: string): Promise<OssGatewayRecord> {
    await this.ensureSchema();
    if (actor.role !== ROLE_CODE.OWNER) {
      throw new OssAdminError(403, 'Only Owner can manage gateways.', 'OWNER_ONLY');
    }

    const found = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tGateways} WHERE id = $1`,
      [gatewayId]
    );
    const existing = found.rows[0];
    if (!existing) {
      throw new OssAdminError(404, 'Gateway not found.', 'NOT_FOUND');
    }

    const gateway = mapGatewayRow(existing);
    await this.db.query(`DELETE FROM ${this.tGateways} WHERE id = $1`, [gatewayId]);
    await this.recordAudit(actor.id, 'gateway_deleted', null, {
      gateway_id: gateway.id,
      name: gateway.name
    });
    return gateway;
  }

  async syncGatewayFromVault(event: {
    op: 'upsert' | 'delete';
    id: string;
    name?: string;
    provider?: string;
    source_type?: OssGatewaySourceCode;
    base_url?: string;
    model?: string;
    raw_api_key?: string;
    status?: OssGatewayStatusCode;
    is_default?: 0 | 1;
  }): Promise<void> {
    await this.ensureSchema();
    const id = event.id.trim();
    if (!id) return;

    if (event.op === 'delete') {
      await this.db.query(`DELETE FROM ${this.tGateways} WHERE id = $1`, [id]);
      return;
    }

    const found = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM ${this.tGateways} WHERE id = $1`,
      [id]
    );
    const existing = found.rows[0];
    const now = Date.now();

    if (event.is_default === 1) {
      await this.db.query(`UPDATE ${this.tGateways} SET is_default = 0`);
    }

    if (existing) {
      const nextName = event.name !== undefined ? event.name.trim() || String(existing.name) : String(existing.name);
      const nextBaseUrl = event.base_url !== undefined ? event.base_url.trim() || String(existing.base_url) : String(existing.base_url);
      const nextModel = event.model !== undefined ? event.model.trim() || String(existing.model) : String(existing.model);
      const nextStatus = event.status !== undefined ? event.status : (Number(existing.status) as OssGatewayStatusCode);
      const nextDefault = event.is_default !== undefined ? event.is_default : (Number(existing.is_default) === 1 ? 1 : 0);
      let nextEnc = existing.api_key_enc ? String(existing.api_key_enc) : null;
      let nextMasked = existing.api_key_masked ? String(existing.api_key_masked) : null;
      if (event.raw_api_key && event.raw_api_key.trim()) {
        nextEnc = encryptSecret(event.raw_api_key.trim());
        nextMasked = maskApiKey(event.raw_api_key.trim());
      }
      await this.db.query(
        `UPDATE ${this.tGateways}
         SET name = $1, base_url = $2, model = $3, api_key_enc = $4, api_key_masked = $5,
             status = $6, is_default = $7, updated_at = $8
         WHERE id = $9`,
        [nextName, nextBaseUrl, nextModel, nextEnc, nextMasked, nextStatus, nextDefault, now, id]
      );
      return;
    }

    const name = (event.name || event.model || id).trim();
    const provider = (event.provider || 'custom').trim().toLowerCase();
    const baseUrl = (event.base_url || '').trim();
    const model = (event.model || '').trim();
    if (!baseUrl || !model) return;
    const sourceType: OssGatewaySourceCode =
      event.source_type ?? (provider === 'employee-agents' ? GATEWAY_SOURCE.PLATFORM : GATEWAY_SOURCE.CUSTOM);
    const rawKey = sourceType === GATEWAY_SOURCE.CUSTOM ? (event.raw_api_key || '').trim() : '';
    const enc = rawKey ? encryptSecret(rawKey) : null;
    const masked = rawKey ? maskApiKey(rawKey) : null;
    await this.db.query(
      `INSERT INTO ${this.tGateways}
         (id, name, provider, source_type, base_url, model, api_key_enc, api_key_masked, status, is_default, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        name,
        provider,
        sourceType,
        baseUrl,
        model,
        enc,
        masked,
        event.status ?? GATEWAY_STATUS.ACTIVE,
        event.is_default ?? 0,
        now,
        now
      ]
    );
  }

  async logAuditEvent(
    actorUserId: string | null,
    action: string,
    targetUserId: string | null,
    metadata: Record<string, unknown>
  ): Promise<void> {
    await this.ensureSchema();
    await this.recordAudit(actorUserId, action, targetUserId, metadata);
  }

  private async recordAudit(
    actorUserId: string | null,
    action: string,
    targetUserId: string | null,
    metadata: Record<string, unknown>
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.tAudit} (id, actor_user_id, action, target_user_id, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), actorUserId, action, targetUserId, JSON.stringify(metadata), Date.now()]
    );
  }
}
