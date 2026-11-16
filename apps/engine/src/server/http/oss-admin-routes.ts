import type http from 'http';
import type { ExternalAdminIdentity, ExternalUserDirectory } from '../engine-hooks';
import {
  GATEWAY_SOURCE,
  GATEWAY_STATUS,
  OSS_ADMIN_COOKIE_NAME,
  OssAdminError,
  OssUserStore,
  ROLE_CODE,
  USER_STATUS,
  parseRoleInput,
  parseStatusInput,
  type OssGatewayRecord,
  type OssGatewayResetPeriod,
  type OssGatewaySourceCode,
  type OssGatewayStatusCode,
  type PlatformGatewayOption
} from '../oss-user-store';
import { extractClientIp, PayloadTooLargeError, readJsonWithLimit } from '../http-security';
import { sendOssMemberInviteEmail } from '../oss-mail-helper';

export interface GatewayWorkspaceSyncEvent {
  op: 'upsert' | 'delete';
  gateway: OssGatewayRecord;
  rawApiKey?: string | null;
}

export interface OssAdminRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  getStore: (req: http.IncomingMessage) => Promise<OssUserStore | null>;
  resolveExternalAdminIdentity?: (
    req: http.IncomingMessage
  ) => ExternalAdminIdentity | null | Promise<ExternalAdminIdentity | null>;
  resolvePlatformGateways?: (req: http.IncomingMessage) => Promise<PlatformGatewayOption[]>;
  externalUserDirectory?: ExternalUserDirectory;
  syncGatewayToWorkspace?: (
    event: GatewayWorkspaceSyncEvent,
    req: http.IncomingMessage
  ) => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

function buildSessionCookie(token: string, maxAgeSeconds: number, isSecure: boolean): string {
  const parts = [
    `${OSS_ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

function isSecureRequest(req: http.IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto === 'https' || process.env.OSS_ADMIN_SECURE_COOKIE === '1';
}

export async function handleOssAdminApiRequest(ctx: OssAdminRouteContext): Promise<boolean> {
  const { req, res, parsedUrl } = ctx;
  const pathname = parsedUrl.pathname;

  if (!pathname.startsWith('/api/oss-admin')) {
    return false;
  }

  try {
    const method = (req.method || 'GET').toUpperCase();
    const cookies = parseCookies(req.headers.cookie);
    const sessionToken = cookies[OSS_ADMIN_COOKIE_NAME] || null;
    const ssoEnabled = Boolean(ctx.resolveExternalAdminIdentity);

    // 4. Logout (always succeeds even if store or session is unavailable)
    if (pathname === '/api/oss-admin/auth/logout' && method === 'POST') {
      const storeForLogout = await ctx.getStore(req).catch(() => null);
      if (storeForLogout && sessionToken) {
        await storeForLogout.logout(sessionToken).catch(() => {});
      }
      const secure = isSecureRequest(req);
      const expiredCookies = [buildSessionCookie('', 0, secure)];
      if (ssoEnabled) {
        expiredCookies.push(
          `ea_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`,
          `ea_has_session=; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`
        );
      }
      res.setHeader('Set-Cookie', expiredCookies);
      sendJson(res, 200, { success: true });
      return true;
    }

    // In workspace SSO mode, verify external identity and role BEFORE resolving the per-workspace PG store.
    // This prevents unauthenticated users from seeing a misleading 503 PG error and prevents members from
    // hijacking /setup before the workspace owner initializes the schema.
    let externalIdentity: ExternalAdminIdentity | null = null;
    if (ssoEnabled) {
      externalIdentity = await ctx.resolveExternalAdminIdentity!(req);
      if (!externalIdentity) {
        sendJson(res, 401, {
          error: 'Authentication required. Please sign in to your workspace.',
          code: 'UNAUTHORIZED',
          sso_enabled: true
        });
        return true;
      }
      if (
        externalIdentity.role !== ROLE_CODE.OWNER &&
        externalIdentity.role !== ROLE_CODE.COADMIN
      ) {
        sendJson(res, 403, {
          error: 'Only Owner and Co-Admin accounts can access User Admin.',
          code: 'FORBIDDEN_ROLE'
        });
        return true;
      }
      if (
        (pathname === '/api/oss-admin/setup' || pathname === '/api/oss-admin/auth/login') &&
        method === 'POST'
      ) {
        sendJson(res, 403, {
          error: 'Direct setup and password login are disabled in workspace SSO mode.',
          code: 'SSO_MANAGED'
        });
        return true;
      }
    }

    const store = await ctx.getStore(req);
    if (!store) {
      sendJson(res, 503, {
        error:
          'PostgreSQL is not configured for OSS User Admin. Set OSS_ADMIN_DATABASE_URL (or OSS_PG_HOST, OSS_PG_USER, OSS_PG_DATABASE).',
        code: 'POSTGRES_NOT_CONFIGURED'
      });
      return true;
    }

    // 1. Setup status (public in OSS mode; SSO-verified in workspace mode)
    if (pathname === '/api/oss-admin/setup/status' && method === 'GET') {
      const initialized = ssoEnabled ? true : await store.isInitialized();
      sendJson(res, 200, { initialized, sso_enabled: ssoEnabled });
      return true;
    }

    // 2. First-run owner setup (public until owner exists, OSS mode only)
    if (pathname === '/api/oss-admin/setup' && method === 'POST') {
      const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
      const result = await store.setupOwner({
        name: String(body.name || ''),
        email: String(body.email || ''),
        password: String(body.password || ''),
        ipAddress: extractClientIp(req),
        userAgent: String(req.headers['user-agent'] || '') || null
      });
      res.setHeader(
        'Set-Cookie',
        buildSessionCookie(result.sessionToken, 7 * 24 * 60 * 60, isSecureRequest(req))
      );
      sendJson(res, 201, { user: result.user });
      return true;
    }

    // 3. Login (owner & coadmin only, OSS mode only)
    if (pathname === '/api/oss-admin/auth/login' && method === 'POST') {
      const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
      const result = await store.login({
        email: String(body.email || ''),
        password: String(body.password || ''),
        ipAddress: extractClientIp(req),
        userAgent: String(req.headers['user-agent'] || '') || null
      });
      res.setHeader(
        'Set-Cookie',
        buildSessionCookie(result.sessionToken, 7 * 24 * 60 * 60, isSecureRequest(req))
      );
      sendJson(res, 200, { user: result.user });
      return true;
    }

    // All remaining routes require an authenticated owner or coadmin session.
    // In SSO mode, always trust the live external identity (never accept stale local session cookies).
    let auth: { user: Awaited<ReturnType<OssUserStore['syncExternalAdmin']>>; sessionId: string } | null = null;
    if (ssoEnabled && externalIdentity) {
      const syncedUser = await store.syncExternalAdmin(externalIdentity);
      auth = { user: syncedUser, sessionId: 'external-sso' };
    } else {
      auth = await store.authenticateSession(sessionToken);
    }
    if (!auth) {
      sendJson(res, 401, { error: 'Authentication required.', code: 'UNAUTHORIZED' });
      return true;
    }

    // 5. Current authenticated admin
    if (pathname === '/api/oss-admin/auth/me' && method === 'GET') {
      sendJson(res, 200, {
        user: auth.user,
        session_id: auth.sessionId,
        user_mode: ctx.externalUserDirectory ? 'workspace' : 'oss'
      });
      return true;
    }

    // 6. Overview metrics
    if (pathname === '/api/oss-admin/overview' && method === 'GET') {
      if (ctx.externalUserDirectory) {
        const [users, sessions, recentLogs] = await Promise.all([
          ctx.externalUserDirectory.listUsers(req),
          store.listActiveSessions(),
          store.listAuditLogs(8)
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
        sendJson(res, 200, {
          total_users: users.length,
          active_users: activeUsers,
          suspended_users: suspendedUsers,
          owners,
          coadmins,
          members,
          active_sessions: sessions.length,
          recent_logs: recentLogs
        });
        return true;
      }
      const overview = await store.getOverview();
      sendJson(res, 200, overview);
      return true;
    }

    // 7. Users collection
    if (pathname === '/api/oss-admin/users' && method === 'GET') {
      const users = ctx.externalUserDirectory
        ? await ctx.externalUserDirectory.listUsers(req)
        : await store.listUsers();
      sendJson(res, 200, { users });
      return true;
    }

    if (pathname === '/api/oss-admin/users' && method === 'POST') {
      const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
      const role = parseRoleInput(body.role);
      if (role === null) {
        sendJson(res, 400, {
          error: 'Invalid role. Use 2 (coadmin) or 3 (member).',
          code: 'INVALID_ROLE'
        });
        return true;
      }
      if (ctx.externalUserDirectory) {
        if (role === ROLE_CODE.OWNER) {
          sendJson(res, 403, {
            error: 'Cannot assign owner role. Maximum assignable role is coadmin.',
            code: 'OWNER_ROLE_LOCKED'
          });
          return true;
        }
        if (auth.user.role === ROLE_CODE.COADMIN && role !== ROLE_CODE.MEMBER) {
          sendJson(res, 403, {
            error: 'Co-admin can only invite member accounts.',
            code: 'COADMIN_ROLE_RESTRICTED'
          });
          return true;
        }
        const email = String(body.email || '').trim().toLowerCase();
        const invited = await ctx.externalUserDirectory.inviteOrCreateUser(req, { email, role });
        await store
          .logAuditEvent(auth.user.id, 'user_created', null, {
            email,
            role,
            already_member: Boolean(invited.alreadyMember)
          })
          .catch(() => {});
        sendJson(res, 201, {
          user: invited.user,
          invite_url: invited.inviteUrl,
          invited_email: invited.invitedEmail || email,
          already_member: Boolean(invited.alreadyMember),
          email_sent: Boolean(invited.emailSent),
          email_error: invited.emailError
        });
        return true;
      }

      const user = await store.createUser(auth.user, {
        name: String(body.name || ''),
        email: String(body.email || ''),
        password: String(body.password || ''),
        role
      });
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:4100')
        .split(',')[0]
        .trim();
      const accessUrl =
        (process.env.PUBLIC_URL || process.env.APP_URL || '').trim().replace(/\/+$/, '') ||
        `${proto}://${host}`;
      const mailRes = await sendOssMemberInviteEmail({
        to: user.email,
        roleLabel: user.role === ROLE_CODE.COADMIN ? 'Co-Admin' : 'Member',
        invitedByEmail: auth.user.email,
        accessUrl: user.role === ROLE_CODE.COADMIN ? `${accessUrl}/admin/login` : accessUrl
      });
      sendJson(res, 201, {
        user,
        email_sent: mailRes.success,
        email_error: mailRes.error
      });
      return true;
    }

    // 8. User password reset: POST /api/oss-admin/users/:id/password
    const passwordMatch = /^\/api\/oss-admin\/users\/([^/]+)\/password$/.exec(pathname);
    if (passwordMatch && method === 'POST') {
      if (ctx.externalUserDirectory) {
        sendJson(res, 403, {
          error:
            'Password reset is disabled in workspace member mode. Users manage their own global account password.',
          code: 'PASSWORD_RESET_DISABLED'
        });
        return true;
      }
      const targetId = decodeURIComponent(passwordMatch[1]);
      const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
      await store.resetPassword(auth.user, targetId, String(body.password || ''));
      sendJson(res, 200, { success: true });
      return true;
    }

    // 8b. Resend invite/welcome email: POST /api/oss-admin/users/:id/resend-invite
    const resendInviteMatch = /^\/api\/oss-admin\/users\/([^/]+)\/resend-invite$/.exec(pathname);
    if (resendInviteMatch && method === 'POST') {
      const targetId = decodeURIComponent(resendInviteMatch[1]);
      const target = ctx.externalUserDirectory
        ? await ctx.externalUserDirectory.getUser(req, targetId)
        : await store.getUserById(targetId);
      if (!target) {
        sendJson(res, 404, { error: 'User not found.', code: 'NOT_FOUND' });
        return true;
      }
      if (
        target.role === ROLE_CODE.OWNER ||
        (auth.user.role === ROLE_CODE.COADMIN && target.role !== ROLE_CODE.MEMBER)
      ) {
        sendJson(res, 403, {
          error: 'Insufficient permissions to resend invite for this account.',
          code: 'FORBIDDEN_TARGET'
        });
        return true;
      }
      if (ctx.externalUserDirectory) {
        const resendRole =
          target.role === ROLE_CODE.COADMIN ? ROLE_CODE.COADMIN : ROLE_CODE.MEMBER;
        const resent = await ctx.externalUserDirectory.inviteOrCreateUser(req, {
          email: target.email,
          role: resendRole
        });
        sendJson(res, 200, {
          email: target.email,
          invite_url: resent.inviteUrl,
          email_sent: Boolean(resent.emailSent),
          email_error: resent.emailError
        });
        return true;
      }
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:4100')
        .split(',')[0]
        .trim();
      const baseUrl =
        (process.env.PUBLIC_URL || process.env.APP_URL || '').trim().replace(/\/+$/, '') ||
        `${proto}://${host}`;
      const roleLabel = target.role === ROLE_CODE.COADMIN ? 'Co-Admin' : 'Member';
      const mailRes = await sendOssMemberInviteEmail({
        to: target.email,
        roleLabel,
        invitedByEmail: auth.user.email,
        accessUrl: target.role === ROLE_CODE.COADMIN ? `${baseUrl}/admin/login` : baseUrl
      });
      sendJson(res, 200, {
        email: target.email,
        email_sent: mailRes.success,
        email_error: mailRes.error
      });
      return true;
    }

    // 9. Single user: GET / PATCH / DELETE /api/oss-admin/users/:id
    const userMatch = /^\/api\/oss-admin\/users\/([^/]+)$/.exec(pathname);
    if (userMatch) {
      const targetId = decodeURIComponent(userMatch[1]);

      if (method === 'GET') {
        const user = ctx.externalUserDirectory
          ? await ctx.externalUserDirectory.getUser(req, targetId)
          : await store.getUserById(targetId);
        if (!user) {
          sendJson(res, 404, { error: 'User not found.', code: 'NOT_FOUND' });
          return true;
        }
        const sessions = ctx.externalUserDirectory ? [] : await store.listActiveSessions(targetId);
        sendJson(res, 200, { user, sessions });
        return true;
      }

      if (method === 'PATCH') {
        const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
        if (ctx.externalUserDirectory) {
          const parsedRole = parseRoleInput(body.role);
          if (parsedRole === null || parsedRole === ROLE_CODE.OWNER) {
            sendJson(res, 403, {
              error: 'Only coadmin or member roles can be assigned.',
              code: 'INVALID_ROLE'
            });
            return true;
          }
          if (auth.user.role !== ROLE_CODE.OWNER) {
            sendJson(res, 403, {
              error: 'Only Owner can change workspace member roles.',
              code: 'OWNER_ONLY'
            });
            return true;
          }
          const updatedUser = await ctx.externalUserDirectory.updateUserRole(
            req,
            targetId,
            parsedRole
          );
          await store
            .logAuditEvent(auth.user.id, 'user_role_changed', null, {
              email: updatedUser.email,
              role: updatedUser.role
            })
            .catch(() => {});
          sendJson(res, 200, { user: updatedUser });
          return true;
        }

        const patch: {
          name?: string;
          role?: ReturnType<typeof parseRoleInput> extends infer R ? Exclude<R, null> : never;
          status?: ReturnType<typeof parseStatusInput> extends infer S ? Exclude<S, null> : never;
        } = {};

        if (body.name !== undefined) {
          patch.name = String(body.name);
        }
        if (body.role !== undefined) {
          const parsedRole = parseRoleInput(body.role);
          if (parsedRole === null) {
            sendJson(res, 400, { error: 'Invalid role value.', code: 'INVALID_ROLE' });
            return true;
          }
          patch.role = parsedRole;
        }
        if (body.status !== undefined) {
          const parsedStatus = parseStatusInput(body.status);
          if (parsedStatus === null) {
            sendJson(res, 400, {
              error: 'Invalid status value. Use 0 (suspended) or 1 (active).',
              code: 'INVALID_STATUS'
            });
            return true;
          }
          patch.status = parsedStatus;
        }

        const user = await store.updateUser(auth.user, targetId, patch);
        sendJson(res, 200, { user });
        return true;
      }

      if (method === 'DELETE') {
        if (ctx.externalUserDirectory) {
          const target = await ctx.externalUserDirectory.getUser(req, targetId);
          await ctx.externalUserDirectory.removeUser(req, targetId);
          await store
            .logAuditEvent(auth.user.id, 'user_deleted', null, {
              email: target?.email || targetId
            })
            .catch(() => {});
          sendJson(res, 200, { success: true });
          return true;
        }
        await store.deleteUser(auth.user, targetId);
        sendJson(res, 200, { success: true });
        return true;
      }
    }

    // 10. Sessions list & revoke
    if (pathname === '/api/oss-admin/sessions' && method === 'GET') {
      const sessions = await store.listActiveSessions();
      sendJson(res, 200, { sessions });
      return true;
    }

    const revokeMatch = /^\/api\/oss-admin\/sessions\/([^/]+)\/revoke$/.exec(pathname);
    if (revokeMatch && method === 'POST') {
      const sessionId = decodeURIComponent(revokeMatch[1]);
      await store.revokeSession(auth.user, sessionId);
      sendJson(res, 200, { success: true });
      return true;
    }

    // 11. Audit logs
    if (pathname === '/api/oss-admin/audit-logs' && method === 'GET') {
      const limitRaw = parsedUrl.searchParams.get('limit');
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
      const logs = await store.listAuditLogs(Number.isFinite(limit) ? limit : 50);
      sendJson(res, 200, { logs });
      return true;
    }

    // 12. Gateways collection & platform catalog
    if (pathname === '/api/oss-admin/gateways' && method === 'GET') {
      const [gateways, platformGateways] = await Promise.all([
        store.listGateways(),
        ctx.resolvePlatformGateways ? ctx.resolvePlatformGateways(req).catch(() => []) : Promise.resolve([])
      ]);
      sendJson(res, 200, { gateways, platform_gateways: platformGateways });
      return true;
    }

    if (pathname === '/api/oss-admin/gateways' && method === 'POST') {
      const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
      const sourceTypeRaw = Number(body.source_type ?? GATEWAY_SOURCE.CUSTOM);
      const sourceType: OssGatewaySourceCode =
        sourceTypeRaw === GATEWAY_SOURCE.PLATFORM ? GATEWAY_SOURCE.PLATFORM : GATEWAY_SOURCE.CUSTOM;
      const isPlatformSource = sourceType === GATEWAY_SOURCE.PLATFORM;
      const result = await store.createGateway(auth.user, {
        id: body.id ? String(body.id) : undefined,
        name: String(body.name || ''),
        provider: String(body.provider || 'custom'),
        source_type: sourceType,
        base_url: String(body.base_url || ''),
        model: String(body.model || ''),
        api_key: body.api_key !== undefined ? String(body.api_key) : undefined,
        is_default: Number(body.is_default) === 1 ? 1 : 0,
        max_tokens_per_user:
          body.max_tokens_per_user !== undefined ? Number(body.max_tokens_per_user) : 0,
        window_5h_max_tokens:
          body.window_5h_max_tokens !== undefined ? Number(body.window_5h_max_tokens) : 0,
        weekly_max_tokens:
          body.weekly_max_tokens !== undefined ? Number(body.weekly_max_tokens) : 0,
        reset_period: body.reset_period
          ? (String(body.reset_period) as OssGatewayResetPeriod)
          : isPlatformSource
            ? 'monthly'
            : 'rolling'
      });
      if (ctx.syncGatewayToWorkspace) {
        await ctx.syncGatewayToWorkspace(
          { op: 'upsert', gateway: result.gateway, rawApiKey: result.rawApiKey },
          req
        );
      }
      sendJson(res, 201, { gateway: result.gateway });
      return true;
    }

    const gatewayMatch = /^\/api\/oss-admin\/gateways\/([^/]+)$/.exec(pathname);
    if (gatewayMatch) {
      const gatewayId = decodeURIComponent(gatewayMatch[1]);

      if (method === 'PATCH') {
        const body = (await readJsonWithLimit(req, MAX_BODY_BYTES)) as Record<string, unknown>;
        const patch: {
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
        } = {};
        if (body.name !== undefined) patch.name = String(body.name);
        if (body.base_url !== undefined) patch.base_url = String(body.base_url);
        if (body.model !== undefined) patch.model = String(body.model);
        if (body.api_key !== undefined) patch.api_key = String(body.api_key);
        if (body.max_tokens_per_user !== undefined) {
          patch.max_tokens_per_user = Number(body.max_tokens_per_user);
        }
        if (body.window_5h_max_tokens !== undefined) {
          patch.window_5h_max_tokens = Number(body.window_5h_max_tokens);
        }
        if (body.weekly_max_tokens !== undefined) {
          patch.weekly_max_tokens = Number(body.weekly_max_tokens);
        }
        if (body.reset_period !== undefined) {
          patch.reset_period = String(body.reset_period) as OssGatewayResetPeriod;
        }
        if (body.status !== undefined) {
          const st = Number(body.status);
          if (st !== GATEWAY_STATUS.DISABLED && st !== GATEWAY_STATUS.ACTIVE) {
            sendJson(res, 400, { error: 'Invalid status. Use 0 or 1.', code: 'INVALID_STATUS' });
            return true;
          }
          patch.status = st as OssGatewayStatusCode;
        }
        if (body.is_default !== undefined) {
          patch.is_default = Number(body.is_default) === 1 ? 1 : 0;
        }

        const result = await store.updateGateway(auth.user, gatewayId, patch);
        if (ctx.syncGatewayToWorkspace) {
          await ctx.syncGatewayToWorkspace(
            { op: 'upsert', gateway: result.gateway, rawApiKey: result.rawApiKey },
            req
          );
        }
        sendJson(res, 200, { gateway: result.gateway });
        return true;
      }

      if (method === 'DELETE') {
        const deleted = await store.deleteGateway(auth.user, gatewayId);
        if (ctx.syncGatewayToWorkspace) {
          await ctx.syncGatewayToWorkspace({ op: 'delete', gateway: deleted }, req);
        }
        sendJson(res, 200, { success: true });
        return true;
      }
    }

    sendJson(res, 404, { error: 'OSS Admin endpoint not found.', code: 'NOT_FOUND' });
    return true;
  } catch (err: unknown) {
    if (err instanceof OssAdminError) {
      sendJson(res, err.statusCode, { error: err.message, code: err.code });
      return true;
    }
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: 'Request payload too large.', code: 'PAYLOAD_TOO_LARGE' });
      return true;
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    sendJson(res, 500, { error: message, code: 'INTERNAL_ERROR' });
    return true;
  }
}
