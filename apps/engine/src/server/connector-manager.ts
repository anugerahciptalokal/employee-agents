import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import type { ToolDescriptor } from '@employee-agents/contracts/contracts/tool';
import type { OpenAIToolDefinition } from '../core/agents/ai-gateway-client';
import { getDataLayoutPaths } from '../core/data-root';
import type { ToolRegistry } from '../service/tools/registry';
import type { ToolPolicyEngine } from '../service/tools/policy';
import {
  BUILTIN_CONNECTORS,
  getConnectorProvider,
  type ConnectorAuthType,
  type ConnectorDefinition,
  type ConnectorToolSpec,
  type ConnectorVerifyResult
} from './connectors';
import { McpOAuthManager } from './mcp-oauth';
import { decryptSecret, encryptSecret } from './secret-cipher';

export type { ConnectorAuthType, ConnectorDefinition, ConnectorToolSpec };

export interface ConnectorToolSummary {
  name: string;
  description: string;
}

export interface ConnectorPublicStatus {
  id: string;
  name: string;
  description: string;
  authType: ConnectorAuthType;
  enabled: boolean;
  installed: boolean;
  connected: boolean;
  oauthConfigured?: boolean;
  accountLabel?: string;
  connectedAt?: string;
  tokenHelpText?: string;
  tools: string[];
  toolDetails: ConnectorToolSummary[];
}

interface StoredConnectorCredential {
  connectorId: string;
  authType: ConnectorAuthType;
  accessToken: string;
  refreshToken?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  accountLabel?: string;
  discoveredTools?: ConnectorToolSpec[];
  connectedAt: string;
}

interface PendingOAuthSession {
  connectorId: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  expiresAt: number;
}

interface RegisteredConnectorTool {
  connectorId: string;
  toolName: string;
}

export interface ConnectorManagerOptions {
  dataRoot?: string;
  globalPolicyRoot?: string;
}

/**
 * Manages external App Connectors (API token & OAuth2), encrypted credential persistence,
 * and dynamic ToolRegistry bindings for agent turns, delegating provider-specific
 * verification and API dispatch to modular provider adapters under `./connectors/`.
 */
export class ConnectorManager {
  private readonly credentials = new Map<string, StoredConnectorCredential>();
  private readonly installedIds = new Set<string>();
  private readonly pendingOAuth = new Map<string, PendingOAuthSession>();
  private readonly bindings = new Map<string, RegisteredConnectorTool>();
  private readonly mcpOAuth: McpOAuthManager;
  private readonly dataRoot?: string;
  private readonly globalPolicyRoot?: string;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly policyEngine?: ToolPolicyEngine,
    options: ConnectorManagerOptions = {}
  ) {
    this.dataRoot = options.dataRoot;
    this.globalPolicyRoot = options.globalPolicyRoot ?? options.dataRoot;
    this.mcpOAuth = new McpOAuthManager({ dataRoot: options.dataRoot });
    this.loadCredentials();
    this.syncAllToolBindings();
  }

  private getStorePath(): string {
    return resolve(getDataLayoutPaths(this.dataRoot).stateDir, 'connectors-state.json');
  }

  private getPolicyPath(): string {
    return resolve(getDataLayoutPaths(this.globalPolicyRoot).stateDir, 'connectors-policy.json');
  }

  private readDisabledConnectors(): Set<string> {
    const disabled = new Set<string>();
    const policyPath = this.getPolicyPath();
    if (existsSync(policyPath)) {
      try {
        const parsed = JSON.parse(readFileSync(policyPath, 'utf-8')) as { disabledIds?: string[] };
        for (const id of Array.isArray(parsed.disabledIds) ? parsed.disabledIds : []) {
          if (typeof id === 'string' && id.trim()) disabled.add(id.trim());
        }
        return disabled;
      } catch {
        // Ignore corrupt policy file
      }
    }
    // Backward compatibility: read legacy disabledIds stored inside connectors-state.json
    const storePath = this.getStorePath();
    if (existsSync(storePath)) {
      try {
        const parsed = JSON.parse(readFileSync(storePath, 'utf-8')) as { disabledIds?: string[] };
        for (const id of Array.isArray(parsed.disabledIds) ? parsed.disabledIds : []) {
          if (typeof id === 'string' && id.trim()) disabled.add(id.trim());
        }
      } catch {
        // Ignore
      }
    }
    return disabled;
  }

  private saveDisabledConnectors(disabled: Set<string>): void {
    const policyPath = this.getPolicyPath();
    mkdirSync(resolve(policyPath, '..'), { recursive: true });
    writeFileSync(
      policyPath,
      JSON.stringify({ disabledIds: Array.from(disabled.values()) }, null, 2),
      { encoding: 'utf-8', mode: 0o600 }
    );
  }

  private loadCredentials(): void {
    const storePath = this.getStorePath();
    if (!existsSync(storePath)) return;
    let needsMigration = false;
    try {
      const parsed = JSON.parse(readFileSync(storePath, 'utf-8')) as {
        credentials?: StoredConnectorCredential[];
        installedIds?: string[];
      };
      for (const id of Array.isArray(parsed.installedIds) ? parsed.installedIds : []) {
        if (typeof id === 'string' && id.trim()) {
          this.installedIds.add(id.trim());
        }
      }
      const list = Array.isArray(parsed.credentials) ? parsed.credentials : [];
      for (const item of list) {
        if (!item?.connectorId || !item?.accessToken) continue;
        try {
          const access = decryptSecret(item.accessToken, this.dataRoot);
          const refresh = item.refreshToken ? decryptSecret(item.refreshToken, this.dataRoot) : undefined;
          const secret = item.oauthClientSecret
            ? decryptSecret(item.oauthClientSecret, this.dataRoot)
            : undefined;
          if (access.migrated || refresh?.migrated || secret?.migrated) {
            needsMigration = true;
          }
          this.credentials.set(item.connectorId, {
            ...item,
            accessToken: access.value,
            refreshToken: refresh?.value,
            oauthClientSecret: secret?.value
          });
          // Backward compatibility: any previously connected app is automatically installed
          this.installedIds.add(item.connectorId);
        } catch {
          // Skip unreadable encrypted entry
        }
      }
      if (needsMigration) {
        this.saveCredentials();
      }
    } catch {
      // Ignore corrupt connector state file
    }
  }

  private saveCredentials(): void {
    const storePath = this.getStorePath();
    mkdirSync(resolve(storePath, '..'), { recursive: true });
    const encryptedCredentials = Array.from(this.credentials.values()).map((cred) => ({
      ...cred,
      accessToken: encryptSecret(cred.accessToken, this.dataRoot),
      ...(cred.refreshToken ? { refreshToken: encryptSecret(cred.refreshToken, this.dataRoot) } : {}),
      ...(cred.oauthClientSecret
        ? { oauthClientSecret: encryptSecret(cred.oauthClientSecret, this.dataRoot) }
        : {})
    }));
    writeFileSync(
      storePath,
      JSON.stringify(
        {
          credentials: encryptedCredentials,
          installedIds: Array.from(this.installedIds.values())
        },
        null,
        2
      ),
      { encoding: 'utf-8', mode: 0o600 }
    );
  }

  private getDefinition(id: string): ConnectorDefinition | undefined {
    return getConnectorProvider(id)?.definition;
  }

  private getActiveTools(def: ConnectorDefinition, cred?: StoredConnectorCredential): ConnectorToolSpec[] {
    if (cred) {
      const provider = getConnectorProvider(def.id);
      const tokenTools = provider?.resolveToolsForToken?.(cred.accessToken);
      if (tokenTools?.length) {
        return tokenTools;
      }
      if (cred.discoveredTools?.length) {
        return cred.discoveredTools;
      }
    }
    return def.tools;
  }

  private registerConnectorTools(def: ConnectorDefinition): void {
    this.unregisterConnectorTools(def.id);
    const cred = this.credentials.get(def.id);
    const toolsToRegister = this.getActiveTools(def, cred);
    for (const tool of toolsToRegister) {
      const namespaced = `connector__${def.id}__${tool.name}`;
      if (this.registry.get(namespaced)) {
        this.registry.unregister(namespaced);
      }
      const descriptor: ToolDescriptor = {
        name: namespaced,
        description: `[${def.name}] ${tool.description}`,
        inputSchema: tool.inputSchema as ToolDescriptor['inputSchema'],
        risk: tool.risk,
        idempotent: tool.risk === 'read'
      };
      this.registry.register(descriptor);
      this.bindings.set(namespaced, { connectorId: def.id, toolName: tool.name });
    }
  }

  private unregisterConnectorTools(connectorId: string): void {
    for (const [namespaced, binding] of Array.from(this.bindings.entries())) {
      if (binding.connectorId === connectorId) {
        this.bindings.delete(namespaced);
        this.registry.unregister(namespaced);
      }
    }
  }

  private syncAllToolBindings(): void {
    const disabled = this.readDisabledConnectors();
    for (const def of BUILTIN_CONNECTORS) {
      if (this.credentials.has(def.id) && !disabled.has(def.id)) {
        this.registerConnectorTools(def);
      } else {
        this.unregisterConnectorTools(def.id);
      }
    }
  }

  public setConnectorEnabled(connectorId: string, enabled: boolean): boolean {
    const def = this.getDefinition(connectorId);
    if (!def) return false;
    const disabled = this.readDisabledConnectors();
    if (enabled) {
      disabled.delete(def.id);
    } else {
      disabled.add(def.id);
    }
    this.saveDisabledConnectors(disabled);
    this.syncAllToolBindings();
    return true;
  }

  public isConnectorEnabled(connectorId: string): boolean {
    return !this.readDisabledConnectors().has(connectorId);
  }

  private getOAuthClientDefaults(connectorId: string): { clientId: string; clientSecret?: string } {
    const provider = getConnectorProvider(connectorId);
    if (provider?.getOAuthClientDefaults) {
      return provider.getOAuthClientDefaults();
    }
    return { clientId: '' };
  }

  public installConnector(connectorId: string): boolean {
    const def = this.getDefinition(connectorId);
    if (!def) return false;
    if (this.readDisabledConnectors().has(def.id)) return false;
    this.installedIds.add(def.id);
    this.saveCredentials();
    return true;
  }

  public uninstallConnector(connectorId: string): boolean {
    const def = this.getDefinition(connectorId);
    if (!def) return false;
    this.installedIds.delete(def.id);
    this.credentials.delete(def.id);
    this.unregisterConnectorTools(def.id);
    this.saveCredentials();
    return true;
  }

  public isConnectorInstalled(connectorId: string): boolean {
    return this.installedIds.has(connectorId) || this.credentials.has(connectorId);
  }

  private formatConnectorStatus(
    def: ConnectorDefinition,
    disabled: Set<string>
  ): ConnectorPublicStatus {
    const cred = this.credentials.get(def.id);
    const oauthDefaults =
      def.authType === 'oauth2' || def.requiresStaticOAuthClient
        ? this.getOAuthClientDefaults(def.id)
        : undefined;
    const activeTools = this.getActiveTools(def, cred);
    return {
      id: def.id,
      name: def.name,
      description: def.description,
      authType: def.authType,
      enabled: !disabled.has(def.id),
      installed: this.isConnectorInstalled(def.id),
      connected: Boolean(cred),
      oauthConfigured:
        def.authType === 'mcp_oauth'
          ? def.requiresStaticOAuthClient
            ? Boolean(oauthDefaults?.clientId)
            : true
          : def.authType === 'oauth2'
            ? Boolean(oauthDefaults?.clientId)
            : undefined,
      accountLabel: cred?.accountLabel,
      connectedAt: cred?.connectedAt,
      tokenHelpText: def.tokenHelpText,
      tools: activeTools.map((t) => `connector__${def.id}__${t.name}`),
      toolDetails: activeTools.map((t) => ({
        name: `connector__${def.id}__${t.name}`,
        description: t.description
      }))
    };
  }

  public listConnectors(
    options: { includeDisabled?: boolean; includeUninstalled?: boolean } = {}
  ): ConnectorPublicStatus[] {
    const disabled = this.readDisabledConnectors();
    return BUILTIN_CONNECTORS.filter((def) => {
      if (!options.includeDisabled && disabled.has(def.id)) return false;
      if (!options.includeUninstalled && !this.isConnectorInstalled(def.id)) return false;
      return true;
    }).map((def) => this.formatConnectorStatus(def, disabled));
  }

  public listPublicCatalog(): ConnectorPublicStatus[] {
    const disabled = this.readDisabledConnectors();
    return BUILTIN_CONNECTORS.filter((def) => !disabled.has(def.id)).map((def) =>
      this.formatConnectorStatus(def, disabled)
    );
  }

  public hasPendingOAuthState(state: string): boolean {
    return this.pendingOAuth.has(state) || this.mcpOAuth.hasPendingState(state);
  }

  public isMcpOAuthConnector(connectorId: string): boolean {
    return this.getDefinition(connectorId)?.authType === 'mcp_oauth';
  }

  private async verifyConnectorToken(
    connectorId: string,
    token: string
  ): Promise<ConnectorVerifyResult> {
    const provider = getConnectorProvider(connectorId);
    if (!provider) {
      return { ok: false, error: `Unsupported connector "${connectorId}".` };
    }
    try {
      return await provider.verify(token);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  public async connectApiToken(
    connectorId: string,
    input: { token: string; accountLabel?: string }
  ): Promise<{ ok: boolean; accountLabel?: string; error?: string }> {
    const def = this.getDefinition(connectorId);
    if (!def) {
      return { ok: false, error: `Unknown connector "${connectorId}".` };
    }
    if (!this.isConnectorEnabled(def.id)) {
      return { ok: false, error: `Connector "${def.name}" is disabled by administrator.` };
    }
    const token = (input.token || '').trim();
    if (!token) {
      return { ok: false, error: 'Access token is required.' };
    }

    const verified = await this.verifyConnectorToken(def.id, token);
    if (!verified.ok) {
      return { ok: false, error: verified.error || 'Token verification failed.' };
    }

    const accountLabel = input.accountLabel?.trim() || verified.accountLabel || undefined;
    this.installedIds.add(def.id);
    this.credentials.set(def.id, {
      connectorId: def.id,
      authType: 'api_token',
      accessToken: token,
      accountLabel,
      discoveredTools: verified.discoveredTools,
      connectedAt: new Date().toISOString()
    });
    this.saveCredentials();
    this.registerConnectorTools(def);
    return { ok: true, accountLabel };
  }

  public async testConnector(
    connectorId: string
  ): Promise<{ ok: boolean; accountLabel?: string; error?: string }> {
    const def = this.getDefinition(connectorId);
    if (!def) {
      return { ok: false, error: `Unknown connector "${connectorId}".` };
    }
    const cred = this.credentials.get(def.id);
    if (!cred) {
      return { ok: false, error: `Connector "${def.name}" is not connected.` };
    }

    let verified = await this.verifyConnectorToken(def.id, cred.accessToken);
    if (!verified.ok && verified.status === 401) {
      if (cred.authType === 'oauth2' && cred.refreshToken) {
        const refreshed = await this.refreshOAuthToken(def, cred);
        if (refreshed.ok && refreshed.accessToken) {
          verified = await this.verifyConnectorToken(def.id, refreshed.accessToken);
        }
      } else if (cred.authType === 'mcp_oauth') {
        const refreshed = await this.mcpOAuth.refreshAccessToken(def.id);
        if (refreshed.ok && refreshed.accessToken) {
          cred.accessToken = refreshed.accessToken;
          this.saveCredentials();
          verified = await this.verifyConnectorToken(def.id, refreshed.accessToken);
        }
      }
    }

    if (!verified.ok) {
      return { ok: false, error: verified.error || 'Connection test failed.' };
    }

    let changed = false;
    if (verified.accountLabel && verified.accountLabel !== cred.accountLabel) {
      cred.accountLabel = verified.accountLabel;
      changed = true;
    }
    if (verified.discoveredTools?.length) {
      cred.discoveredTools = verified.discoveredTools;
      changed = true;
      this.registerConnectorTools(def);
    }
    if (changed) {
      this.saveCredentials();
    }
    return { ok: true, accountLabel: cred.accountLabel || verified.accountLabel };
  }

  public async startMcpOAuthFlow(
    connectorId: string,
    input: { redirectUri: string; clientId?: string; clientSecret?: string; scopes?: string[] }
  ): Promise<{ ok: boolean; authorizeUrl?: string; state?: string; error?: string }> {
    const def = this.getDefinition(connectorId);
    if (!def || def.authType !== 'mcp_oauth' || !def.mcpServerUrl) {
      return { ok: false, error: `Connector "${connectorId}" does not support OAuth 2.1 discovery.` };
    }
    if (!this.isConnectorEnabled(def.id)) {
      return { ok: false, error: `Connector "${def.name}" is disabled by administrator.` };
    }
    const defaults = this.getOAuthClientDefaults(def.id);
    const clientId = (input.clientId || defaults.clientId || '').trim() || undefined;
    const clientSecret = (input.clientSecret || defaults.clientSecret || '').trim() || undefined;
    const scopes = input.scopes?.length ? input.scopes : def.defaultScopes;
    return this.mcpOAuth.startOAuthFlow({
      serverId: def.id,
      serverUrl: def.mcpServerUrl,
      redirectUri: input.redirectUri,
      clientId,
      clientSecret,
      scopes
    });
  }

  public startOAuthFlow(
    connectorId: string,
    input: { clientId?: string; clientSecret?: string; redirectUri: string; scopes?: string[] }
  ): { ok: boolean; authorizeUrl?: string; state?: string; error?: string } {
    const def = this.getDefinition(connectorId);
    if (!def || def.authType !== 'oauth2' || !def.oauthAuthorizeUrl) {
      return { ok: false, error: `Connector "${connectorId}" does not support OAuth2.` };
    }
    if (!this.isConnectorEnabled(def.id)) {
      return { ok: false, error: `Connector "${def.name}" is disabled by administrator.` };
    }
    const defaults = this.getOAuthClientDefaults(def.id);
    const clientId = (input.clientId || defaults.clientId || '').trim();
    const clientSecret = (input.clientSecret || defaults.clientSecret || '').trim() || undefined;
    const redirectUri = (input.redirectUri || '').trim();
    if (!clientId || !redirectUri) {
      return { ok: false, error: 'clientId and redirectUri are required.' };
    }

    const state = randomBytes(24).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    this.pendingOAuth.set(state, {
      connectorId: def.id,
      clientId,
      clientSecret,
      redirectUri,
      codeVerifier,
      expiresAt: Date.now() + 10 * 60_000
    });

    const scopes = input.scopes?.length ? input.scopes : def.defaultScopes ?? [];
    const url = new URL(def.oauthAuthorizeUrl);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('access_type', 'offline');
    if (scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }

    return { ok: true, authorizeUrl: url.toString(), state };
  }

  public async completeOAuthCallback(input: {
    state: string;
    code: string;
  }): Promise<{ ok: boolean; connectorId?: string; error?: string }> {
    const session = this.pendingOAuth.get(input.state);
    if (!session) {
      const mcpCompleted = await this.mcpOAuth.completeOAuthCallback(input);
      if (!mcpCompleted.ok || !mcpCompleted.serverId) {
        return { ok: false, error: mcpCompleted.error || 'Invalid or expired OAuth state.' };
      }
      const def = this.getDefinition(mcpCompleted.serverId);
      const accessToken = this.mcpOAuth.getAccessToken(mcpCompleted.serverId);
      if (!def || !accessToken) {
        return { ok: false, error: 'OAuth provider did not return an access token.' };
      }
      const verified = await this.verifyConnectorToken(def.id, accessToken);
      this.installedIds.add(def.id);
      this.credentials.set(def.id, {
        connectorId: def.id,
        authType: 'mcp_oauth',
        accessToken,
        accountLabel: verified.ok ? verified.accountLabel : undefined,
        discoveredTools: verified.ok ? verified.discoveredTools : undefined,
        connectedAt: new Date().toISOString()
      });
      this.saveCredentials();
      this.registerConnectorTools(def);
      return { ok: true, connectorId: def.id };
    }
    if (session.expiresAt < Date.now()) {
      this.pendingOAuth.delete(input.state);
      return { ok: false, error: 'Invalid or expired OAuth state.' };
    }
    this.pendingOAuth.delete(input.state);

    const def = this.getDefinition(session.connectorId);
    if (!def || !def.oauthTokenUrl) {
      return { ok: false, error: 'Connector OAuth token endpoint is not configured.' };
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      client_id: session.clientId,
      redirect_uri: session.redirectUri,
      code_verifier: session.codeVerifier
    });
    if (session.clientSecret) {
      body.set('client_secret', session.clientSecret);
    }

    const res = await fetch(def.oauthTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    if (!res.ok) {
      return { ok: false, error: `OAuth token exchange failed (${res.status}).` };
    }
    const tokens = (await res.json()) as { access_token?: string; refresh_token?: string };
    if (!tokens.access_token) {
      return { ok: false, error: 'OAuth provider did not return an access_token.' };
    }

    const verified = await this.verifyConnectorToken(def.id, tokens.access_token);
    this.installedIds.add(def.id);
    this.credentials.set(def.id, {
      connectorId: def.id,
      authType: 'oauth2',
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      oauthClientId: session.clientId,
      oauthClientSecret: session.clientSecret,
      accountLabel: verified.ok ? verified.accountLabel : undefined,
      connectedAt: new Date().toISOString()
    });
    this.saveCredentials();
    this.registerConnectorTools(def);
    return { ok: true, connectorId: def.id };
  }

  private async refreshOAuthToken(
    def: ConnectorDefinition,
    cred: StoredConnectorCredential
  ): Promise<{ ok: boolean; accessToken?: string; error?: string }> {
    if (!def.oauthTokenUrl || !cred.refreshToken) {
      return { ok: false, error: 'OAuth refresh token is unavailable.' };
    }
    const defaults = this.getOAuthClientDefaults(def.id);
    const clientId = cred.oauthClientId || defaults.clientId;
    const clientSecret = cred.oauthClientSecret || defaults.clientSecret;
    if (!clientId) {
      return { ok: false, error: 'OAuth clientId is unavailable for token refresh.' };
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cred.refreshToken,
      client_id: clientId
    });
    if (clientSecret) {
      body.set('client_secret', clientSecret);
    }

    const res = await fetch(def.oauthTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    if (!res.ok) {
      return { ok: false, error: `OAuth token refresh failed (${res.status}).` };
    }
    const tokens = (await res.json()) as { access_token?: string; refresh_token?: string };
    if (!tokens.access_token) {
      return { ok: false, error: 'OAuth refresh did not return an access_token.' };
    }

    cred.accessToken = tokens.access_token;
    if (tokens.refresh_token) {
      cred.refreshToken = tokens.refresh_token;
    }
    this.saveCredentials();
    return { ok: true, accessToken: cred.accessToken };
  }

  public async disconnectConnector(connectorId: string): Promise<{ ok: boolean; error?: string }> {
    const def = this.getDefinition(connectorId);
    if (!def) {
      return { ok: false, error: `Unknown connector "${connectorId}".` };
    }
    this.credentials.delete(connectorId);
    this.mcpOAuth.clearToken(connectorId);
    this.saveCredentials();
    this.unregisterConnectorTools(connectorId);
    return { ok: true };
  }

  public hasTool(namespacedName: string): boolean {
    return this.bindings.has(namespacedName);
  }

  public getOpenAIToolDefinitions(): OpenAIToolDefinition[] {
    const definitions: OpenAIToolDefinition[] = [];
    for (const namespacedName of this.bindings.keys()) {
      const descriptor = this.registry.get(namespacedName);
      if (!descriptor) continue;
      definitions.push({
        type: 'function',
        function: {
          name: descriptor.name,
          description: descriptor.description,
          parameters: (descriptor.inputSchema as unknown as Record<string, unknown>) || { type: 'object' }
        }
      });
    }
    return definitions;
  }

  public async callTool(
    namespacedName: string,
    args: Record<string, unknown>
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const binding = this.bindings.get(namespacedName);
    if (!binding) {
      return { ok: false, error: `Connector tool "${namespacedName}" is not registered.` };
    }

    if (this.policyEngine) {
      const evalRes = this.policyEngine.evaluate({
        toolName: namespacedName,
        arguments: args,
        context: {}
      });
      if (evalRes.decision === 'deny') {
        return { ok: false, error: evalRes.reason.message };
      }
    }

    const cred = this.credentials.get(binding.connectorId);
    if (!cred) {
      return { ok: false, error: `Connector "${binding.connectorId}" is not connected.` };
    }

    const provider = getConnectorProvider(binding.connectorId);
    if (!provider) {
      return { ok: false, error: `Unsupported connector "${binding.connectorId}".` };
    }

    try {
      const result = await provider.dispatch(binding.toolName, cred.accessToken, args);
      return { ok: true, result };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 401 && cred.authType === 'oauth2' && cred.refreshToken) {
        const refreshed = await this.refreshOAuthToken(provider.definition, cred);
        if (refreshed.ok && refreshed.accessToken) {
          try {
            const retried = await provider.dispatch(binding.toolName, refreshed.accessToken, args);
            return { ok: true, result: retried };
          } catch (retryErr) {
            return { ok: false, error: retryErr instanceof Error ? retryErr.message : String(retryErr) };
          }
        }
      }
      if (status === 401 && cred.authType === 'mcp_oauth') {
        const refreshed = await this.mcpOAuth.refreshAccessToken(provider.definition.id);
        if (refreshed.ok && refreshed.accessToken) {
          cred.accessToken = refreshed.accessToken;
          this.saveCredentials();
          try {
            const retried = await provider.dispatch(binding.toolName, refreshed.accessToken, args);
            return { ok: true, result: retried };
          } catch (retryErr) {
            return { ok: false, error: retryErr instanceof Error ? retryErr.message : String(retryErr) };
          }
        }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
