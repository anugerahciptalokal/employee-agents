import type http from 'http';
import {
  attachSkillToAgent,
  deleteSkill,
  detachSkillFromAgent,
  discoverAgentSkills,
  saveSkillMarkdown,
  setAgentSkillRelationEnabled,
  setSkillEnabled
} from '../agent-skills';
import type { McpClientManager } from '../mcp-client';
import type { ConnectorManager } from '../connector-manager';
import { encodeJiraTokenPayload } from '../connectors/providers/jira';
import { encodeBitbucketTokenPayload } from '../connectors/providers/bitbucket';

export interface ExtensionsRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  dataRoot?: string;
  ownerUserId?: string;
  mcpManager?: McpClientManager | null;
  connectorManager?: ConnectorManager | null;
  resolveOAuthMcpManager?: (state: string) => McpClientManager | null | undefined;
  resolveOAuthConnectorManager?: (state: string) => ConnectorManager | null | undefined;
  canManageRestrictedAction?: () => boolean;
  enforceAdminRole?: (actionLabel: string) => boolean;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

/**
 * Shared HTTP route handler for `/api/skills*`, `/api/mcp/servers*`, and `/api/connectors*`
 * used by both StandaloneServer and Vite dev middleware.
 */
export async function handleExtensionsApiRequest(ctx: ExtensionsRouteContext): Promise<boolean> {
  const { req, res, parsedUrl } = ctx;
  const pathname = parsedUrl.pathname;

  // 1. /api/skills* (Agent-only: channels cannot attach or use skills)
  if (pathname === '/api/skills' && req.method === 'GET') {
    if (
      parsedUrl.searchParams.get('targetType') === 'channel' ||
      (parsedUrl.searchParams.has('channelId') && !parsedUrl.searchParams.has('agentId'))
    ) {
      sendJson(res, 403, { success: false, error: 'Skills can only be used by agents, not channels.' });
      return true;
    }
    const agentId = parsedUrl.searchParams.get('agentId') || '__workspace__';
    const skills = discoverAgentSkills(agentId, ctx.dataRoot, {
      ownerUserId: ctx.ownerUserId
    }).map((s) => ({
      name: s.name,
      description: s.description,
      scope: s.scope,
      enabled: s.enabled,
      attached: s.attached ?? false,
      ...(s.scope === 'agent' && s.rawMarkdown ? { rawMarkdown: s.rawMarkdown } : {}),
      scripts: s.scripts,
      references: s.references,
      requiresTools: s.requiresTools,
      validationErrors: s.validationErrors
    }));
    sendJson(res, 200, { success: true, skills });
    return true;
  }

  if (pathname === '/api/skills' && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('create or edit skills')) {
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      if (body.targetType === 'channel' || (body.channelId && !body.agentId)) {
        sendJson(res, 403, { success: false, error: 'Skills can only be used by agents, not channels.' });
        return true;
      }
      if (body.scope === 'platform' && !(ctx.canManageRestrictedAction?.() ?? true)) {
        sendJson(res, 403, { success: false, error: 'Insufficient permissions to modify this skill scope.' });
        return true;
      }
      const result = saveSkillMarkdown({
        name: String(body.name || ''),
        markdown: String(body.markdown || ''),
        scope: body.scope === 'agent' ? 'agent' : 'workspace',
        agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
        ownerUserId: ctx.ownerUserId,
        dataRoot: ctx.dataRoot
      });
      if (!result.ok) {
        sendJson(res, 400, { success: false, error: result.error });
        return true;
      }
      sendJson(res, 200, { success: true });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname === '/api/skills/attach' && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('attach skills to agents')) {
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      if (body.targetType === 'channel' || (body.channelId && !body.agentId)) {
        sendJson(res, 403, { success: false, error: 'Skills can only be attached to agents, not channels.' });
        return true;
      }
      const agentId = String(body.agentId || '').trim();
      const skillName = String(body.name || body.skillName || '').trim();
      const skillScope =
        body.scope === 'workspace' || body.scope === 'platform' ? body.scope : undefined;
      const result = attachSkillToAgent({
        agentId,
        skillName,
        scope: skillScope,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
        dataRoot: ctx.dataRoot
      });
      if (!result.ok) {
        sendJson(res, 400, { success: false, error: result.error });
        return true;
      }
      sendJson(res, 200, { success: true });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname === '/api/skills/detach' && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('detach skills from agents')) {
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      if (body.targetType === 'channel' || (body.channelId && !body.agentId)) {
        sendJson(res, 403, { success: false, error: 'Skills can only be detached from agents, not channels.' });
        return true;
      }
      const agentId = String(body.agentId || '').trim();
      const skillName = String(body.name || body.skillName || '').trim();
      const skillScope =
        body.scope === 'workspace' || body.scope === 'platform' ? body.scope : undefined;
      const result = detachSkillFromAgent({
        agentId,
        skillName,
        scope: skillScope,
        dataRoot: ctx.dataRoot
      });
      if (!result.ok) {
        sendJson(res, 400, { success: false, error: result.error });
        return true;
      }
      sendJson(res, 200, { success: true });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname === '/api/skills/toggle' && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('toggle skills')) {
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      if (body.targetType === 'channel' || (body.channelId && !body.agentId)) {
        sendJson(res, 403, { success: false, error: 'Skills can only be toggled on agents, not channels.' });
        return true;
      }
      const name = String(body.name || '').trim();
      if (!name) {
        sendJson(res, 400, { success: false, error: 'Skill name is required.' });
        return true;
      }
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
      if (agentId && (body.scope === 'platform' || body.scope === 'workspace')) {
        const result = setAgentSkillRelationEnabled({
          agentId,
          skillName: name,
          scope: body.scope,
          enabled: Boolean(body.enabled),
          dataRoot: ctx.dataRoot
        });
        if (!result.ok) {
          sendJson(res, 400, { success: false, error: result.error });
          return true;
        }
      } else {
        setSkillEnabled(name, Boolean(body.enabled), ctx.dataRoot);
      }
      sendJson(res, 200, { success: true });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname.startsWith('/api/skills/') && req.method === 'DELETE') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('delete skills')) {
      return true;
    }
    const skillName = decodeURIComponent(pathname.slice('/api/skills/'.length));
    const rawScope = parsedUrl.searchParams.get('scope');
    if (rawScope === 'platform' && !(ctx.canManageRestrictedAction?.() ?? true)) {
      sendJson(res, 403, { success: false, error: 'Insufficient permissions to delete this skill scope.' });
      return true;
    }
    const scope = rawScope === 'agent' ? 'agent' : 'workspace';
    const agentId = parsedUrl.searchParams.get('agentId') || undefined;
    const result = deleteSkill({ name: skillName, scope, agentId, dataRoot: ctx.dataRoot });
    if (!result.ok) {
      sendJson(res, 400, { success: false, error: result.error });
      return true;
    }
    sendJson(res, 200, { success: true });
    return true;
  }

  // 2. /api/mcp/servers*
  if (pathname === '/api/mcp/oauth/callback' && req.method === 'GET') {
    const state = parsedUrl.searchParams.get('state') || '';
    const code = parsedUrl.searchParams.get('code') || '';
    const targetMcp = ctx.resolveOAuthMcpManager?.(state) ?? ctx.mcpManager;
    const result = await targetMcp?.completeServerOAuthCallback({ state, code });
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/html')) {
      const ok = Boolean(result?.ok);
      const message = ok
        ? 'Connected successfully. You can close this window and return to Open Employee.'
        : result?.error || 'OAuth connection failed.';
      res.statusCode = ok ? 200 : 400;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#111b21;color:#e9edef;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="max-width:420px;padding:24px;border:1px solid #222d34;border-radius:12px;background:#202c33;text-align:center"><h2 style="margin:0 0 8px;font-size:18px">${ok ? 'App Connected' : 'Connection Failed'}</h2><p style="margin:0 0 16px;font-size:14px;color:#aebac1">${message.replace(/</g, '&lt;')}</p><button onclick="window.close()" style="padding:8px 16px;border-radius:8px;border:0;background:#00a884;color:#111b21;font-weight:600;cursor:pointer">Close Window</button></div></body></html>`
      );
      return true;
    }
    sendJson(res, result?.ok ? 200 : 400, { success: Boolean(result?.ok), ...(result || {}) });
    return true;
  }

  if (pathname === '/api/mcp/servers' && req.method === 'GET') {
    sendJson(res, 200, { success: true, servers: ctx.mcpManager?.listServersStatus() ?? [] });
    return true;
  }

  if (pathname === '/api/mcp/servers' && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('configure MCP servers')) {
      return true;
    }
    try {
      const body = await ctx.readJsonBody(req);
      if (!ctx.mcpManager) throw new Error('MCP manager not initialized.');
      const saved = ctx.mcpManager.upsertServerConfig({
        id: String(body.id || ''),
        name: String(body.name || body.id || ''),
        transport: body.transport === 'http' ? 'http' : 'stdio',
        command: typeof body.command === 'string' ? body.command : undefined,
        args: Array.isArray(body.args) ? body.args.map(String) : undefined,
        env: body.env && typeof body.env === 'object' ? (body.env as Record<string, string>) : undefined,
        url: typeof body.url === 'string' ? body.url : undefined,
        headers:
          body.headers && typeof body.headers === 'object'
            ? (body.headers as Record<string, string>)
            : undefined,
        enabled: body.enabled !== false
      });
      let authRequired = false;
      if (body.connectNow) {
        try {
          await ctx.mcpManager.connectServer(saved.id);
        } catch (connectErr) {
          if ((connectErr as { authRequired?: boolean })?.authRequired) {
            authRequired = true;
          } else {
            throw connectErr;
          }
        }
      }
      sendJson(res, 200, {
        success: true,
        authRequired,
        servers: ctx.mcpManager.listServersStatus()
      });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname.startsWith('/api/mcp/servers/') && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('manage MCP servers')) {
      return true;
    }
    const rest = pathname.slice('/api/mcp/servers/'.length);
    const parts = rest.split('/');
    const serverId = decodeURIComponent(parts[0] || '');
    const action = parts.slice(1).join('/');
    try {
      if (!ctx.mcpManager) throw new Error('MCP manager not initialized.');
      if (action === 'oauth/start') {
        const body = await ctx.readJsonBody(req);
        const oauth = await ctx.mcpManager.startServerOAuth(serverId, {
          redirectUri: String(body.redirectUri || `${parsedUrl.origin}/api/mcp/oauth/callback`),
          clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
          clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : undefined,
          scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined
        });
        if (!oauth.ok) {
          sendJson(res, 400, { success: false, error: oauth.error });
          return true;
        }
        sendJson(res, 200, { success: true, authorizeUrl: oauth.authorizeUrl, state: oauth.state });
        return true;
      }
      if (action === 'connect') {
        await ctx.mcpManager.connectServer(serverId);
      } else if (action === 'disconnect') {
        ctx.mcpManager.disconnectServer(serverId);
      } else {
        sendJson(res, 404, { success: false, error: 'Unknown MCP server action.' });
        return true;
      }
      sendJson(res, 200, { success: true, servers: ctx.mcpManager.listServersStatus() });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname.startsWith('/api/mcp/servers/') && req.method === 'DELETE') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('delete MCP servers')) {
      return true;
    }
    const serverId = decodeURIComponent(pathname.slice('/api/mcp/servers/'.length));
    ctx.mcpManager?.removeServerConfig(serverId);
    sendJson(res, 200, { success: true, servers: ctx.mcpManager?.listServersStatus() ?? [] });
    return true;
  }

  // 3. /api/connectors*
  if (pathname === '/api/connectors' && req.method === 'GET') {
    const catalogOnly = parsedUrl.searchParams.get('catalog') === '1';
    sendJson(res, 200, {
      success: true,
      connectors: catalogOnly
        ? ctx.connectorManager?.listPublicCatalog() ?? []
        : ctx.connectorManager?.listConnectors({ includeDisabled: ctx.canManageRestrictedAction?.() ?? true }) ?? []
    });
    return true;
  }

  if (pathname === '/api/connectors/oauth/callback' && req.method === 'GET') {
    const state = parsedUrl.searchParams.get('state') || '';
    const code = parsedUrl.searchParams.get('code') || '';
    const targetConnector = ctx.resolveOAuthConnectorManager?.(state) ?? ctx.connectorManager;
    const result = await targetConnector?.completeOAuthCallback({ state, code });
    const accept = String(req.headers.accept || '');
    if (accept.includes('text/html')) {
      const ok = Boolean(result?.ok);
      const message = ok
        ? 'Connected successfully. You can close this window and return to Open Employee.'
        : result?.error || 'OAuth connection failed.';
      res.statusCode = ok ? 200 : 400;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#111b21;color:#e9edef;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="max-width:420px;padding:24px;border:1px solid #222d34;border-radius:12px;background:#202c33;text-align:center"><h2 style="margin:0 0 8px;font-size:18px">${ok ? 'Connector Connected' : 'Connection Failed'}</h2><p style="margin:0 0 16px;font-size:14px;color:#aebac1">${message.replace(/</g, '&lt;')}</p><button onclick="window.close()" style="padding:8px 16px;border-radius:8px;border:0;background:#00a884;color:#111b21;font-weight:600;cursor:pointer">Close Window</button></div></body></html>`
      );
      return true;
    }
    sendJson(res, result?.ok ? 200 : 400, { success: Boolean(result?.ok), ...(result || {}) });
    return true;
  }

  if (pathname.startsWith('/api/connectors/') && req.method === 'POST') {
    if (ctx.enforceAdminRole && !ctx.enforceAdminRole('manage workspace connectors')) {
      return true;
    }
    const rest = pathname.slice('/api/connectors/'.length);
    const [rawId, action] = rest.split('/');
    const connectorId = decodeURIComponent(rawId || '');
    try {
      if (!ctx.connectorManager) throw new Error('Connector manager not initialized.');
      const body = await ctx.readJsonBody(req);
      if (action === 'connect') {
        if (typeof body.token === 'string' && body.token.trim()) {
          const email = typeof body.email === 'string' ? body.email.trim() : '';
          const siteUrl = typeof body.siteUrl === 'string' ? body.siteUrl.trim() : '';
          const workspace =
            typeof body.workspace === 'string' && body.workspace.trim()
              ? body.workspace.trim()
              : siteUrl;
          const effectiveToken =
            connectorId === 'jira' && email
              ? encodeJiraTokenPayload({
                  email,
                  apiToken: body.token.trim(),
                  siteUrl: siteUrl || undefined
                })
              : connectorId === 'bitbucket'
                ? encodeBitbucketTokenPayload({
                    apiToken: body.token.trim(),
                    email: email || undefined,
                    workspace: workspace || undefined
                  })
                : body.token;
          const conn = await ctx.connectorManager.connectApiToken(connectorId, {
            token: effectiveToken,
            accountLabel: typeof body.accountLabel === 'string' ? body.accountLabel : undefined
          });
          if (!conn.ok) {
            sendJson(res, 400, { success: false, error: conn.error });
            return true;
          }
          sendJson(res, 200, {
            success: true,
            connectors: ctx.connectorManager.listConnectors({ includeDisabled: ctx.canManageRestrictedAction?.() ?? true }),
            catalog: ctx.connectorManager.listPublicCatalog()
          });
          return true;
        }
        const redirectUri = String(body.redirectUri || `${parsedUrl.origin}/api/connectors/oauth/callback`);
        const oauth = ctx.connectorManager.isMcpOAuthConnector(connectorId)
          ? await ctx.connectorManager.startMcpOAuthFlow(connectorId, {
              clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
              clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : undefined,
              redirectUri
            })
          : ctx.connectorManager.startOAuthFlow(connectorId, {
              clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
              clientSecret: typeof body.clientSecret === 'string' ? body.clientSecret : undefined,
              redirectUri
            });
        if (!oauth.ok) {
          sendJson(res, 400, { success: false, error: oauth.error });
          return true;
        }
        sendJson(res, 200, { success: true, authorizeUrl: oauth.authorizeUrl, state: oauth.state });
        return true;
      }
      if (action === 'install') {
        const ok = ctx.connectorManager.installConnector(connectorId);
        if (!ok) {
          sendJson(res, 404, { success: false, error: `Connector "${connectorId}" is unavailable.` });
          return true;
        }
        sendJson(res, 200, {
          success: true,
          connectors: ctx.connectorManager.listConnectors({ includeDisabled: ctx.canManageRestrictedAction?.() ?? true }),
          catalog: ctx.connectorManager.listPublicCatalog()
        });
        return true;
      }
      if (action === 'uninstall') {
        const ok = ctx.connectorManager.uninstallConnector(connectorId);
        if (!ok) {
          sendJson(res, 404, { success: false, error: `Unknown connector "${connectorId}".` });
          return true;
        }
        sendJson(res, 200, {
          success: true,
          connectors: ctx.connectorManager.listConnectors({ includeDisabled: ctx.canManageRestrictedAction?.() ?? true }),
          catalog: ctx.connectorManager.listPublicCatalog()
        });
        return true;
      }
      if (action === 'test') {
        const testRes = await ctx.connectorManager.testConnector(connectorId);
        sendJson(res, testRes.ok ? 200 : 400, {
          success: testRes.ok,
          accountLabel: testRes.accountLabel,
          error: testRes.error,
          connectors: ctx.connectorManager.listConnectors({ includeDisabled: ctx.canManageRestrictedAction?.() ?? true }),
          catalog: ctx.connectorManager.listPublicCatalog()
        });
        return true;
      }
      if (action === 'disconnect') {
        await ctx.connectorManager.disconnectConnector(connectorId);
        sendJson(res, 200, {
          success: true,
          connectors: ctx.connectorManager.listConnectors({ includeDisabled: ctx.canManageRestrictedAction?.() ?? true }),
          catalog: ctx.connectorManager.listPublicCatalog()
        });
        return true;
      }
      if (action === 'enable' || action === 'disable') {
        if (!(ctx.canManageRestrictedAction?.() ?? true)) {
          sendJson(res, 403, { success: false, error: 'Insufficient permissions.' });
          return true;
        }
        const ok = ctx.connectorManager.setConnectorEnabled(connectorId, action === 'enable');
        if (!ok) {
          sendJson(res, 404, { success: false, error: `Unknown connector "${connectorId}".` });
          return true;
        }
        sendJson(res, 200, {
          success: true,
          connectors: ctx.connectorManager.listConnectors({ includeDisabled: true })
        });
        return true;
      }
      sendJson(res, 404, { success: false, error: 'Unknown connector action.' });
    } catch (err: unknown) {
      sendJson(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  return false;
}
