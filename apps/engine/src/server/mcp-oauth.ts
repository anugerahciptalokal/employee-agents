import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { getDataLayoutPaths } from '../core/data-root';
import { decryptSecret, encryptSecret } from './secret-cipher';

export interface McpOAuthMetadata {
  resource?: string;
  issuer?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
}

export interface StoredMcpOAuthCredential {
  serverId: string;
  serverUrl: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  connectedAt: string;
}

interface PendingMcpOAuthSession {
  serverId: string;
  serverUrl: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  tokenEndpoint: string;
  codeVerifier: string;
  resource?: string;
  expiresAt: number;
}

export interface McpOAuthManagerOptions {
  dataRoot?: string;
}

/**
 * Generic MCP OAuth 2.1 client manager supporting RFC 9728 protected-resource discovery,
 * RFC 8414 authorization-server metadata, Dynamic Client Registration (DCR), PKCE S256,
 * and automatic refresh token rotation.
 */
export class McpOAuthManager {
  private readonly credentials = new Map<string, StoredMcpOAuthCredential>();
  private readonly pendingSessions = new Map<string, PendingMcpOAuthSession>();
  private readonly dataRoot?: string;

  constructor(options: McpOAuthManagerOptions = {}) {
    this.dataRoot = options.dataRoot;
    this.loadCredentials();
  }

  private getStorePath(): string {
    return resolve(getDataLayoutPaths(this.dataRoot).stateDir, 'mcp-oauth-state.json');
  }

  private loadCredentials(): void {
    const storePath = this.getStorePath();
    if (!existsSync(storePath)) return;
    let needsMigration = false;
    try {
      const parsed = JSON.parse(readFileSync(storePath, 'utf-8')) as {
        credentials?: StoredMcpOAuthCredential[];
      };
      const list = Array.isArray(parsed.credentials) ? parsed.credentials : [];
      for (const item of list) {
        if (!item?.serverId || !item?.accessToken || !item?.tokenEndpoint || !item?.clientId) continue;
        try {
          const access = decryptSecret(item.accessToken, this.dataRoot);
          const refresh = item.refreshToken ? decryptSecret(item.refreshToken, this.dataRoot) : undefined;
          const secret = item.clientSecret ? decryptSecret(item.clientSecret, this.dataRoot) : undefined;
          if (access.migrated || refresh?.migrated || secret?.migrated) {
            needsMigration = true;
          }
          this.credentials.set(item.serverId, {
            ...item,
            accessToken: access.value,
            refreshToken: refresh?.value,
            clientSecret: secret?.value
          });
        } catch {
          // Skip unreadable encrypted entry
        }
      }
      if (needsMigration) {
        this.saveCredentials();
      }
    } catch {
      // Ignore corrupt MCP OAuth state file
    }
  }

  private saveCredentials(): void {
    const storePath = this.getStorePath();
    mkdirSync(resolve(storePath, '..'), { recursive: true });
    const encryptedCredentials = Array.from(this.credentials.values()).map((cred) => ({
      ...cred,
      accessToken: encryptSecret(cred.accessToken, this.dataRoot),
      ...(cred.refreshToken ? { refreshToken: encryptSecret(cred.refreshToken, this.dataRoot) } : {}),
      ...(cred.clientSecret ? { clientSecret: encryptSecret(cred.clientSecret, this.dataRoot) } : {})
    }));
    writeFileSync(
      storePath,
      JSON.stringify({ credentials: encryptedCredentials }, null, 2),
      { encoding: 'utf-8', mode: 0o600 }
    );
  }

  public hasPendingState(state: string): boolean {
    return this.pendingSessions.has(state);
  }

  public getAccessToken(serverId: string): string | undefined {
    return this.credentials.get(serverId)?.accessToken;
  }

  public hasValidToken(serverId: string): boolean {
    const cred = this.credentials.get(serverId);
    if (!cred?.accessToken) return false;
    if (cred.expiresAt && cred.expiresAt <= Date.now()) {
      return Boolean(cred.refreshToken);
    }
    return true;
  }

  public clearToken(serverId: string): void {
    if (this.credentials.delete(serverId)) {
      this.saveCredentials();
    }
  }

  public static extractResourceMetadataUrl(wwwAuthenticateHeader: string | null): string | undefined {
    if (!wwwAuthenticateHeader) return undefined;
    const match = /resource_metadata="([^"]+)"/i.exec(wwwAuthenticateHeader);
    return match?.[1]?.trim() || undefined;
  }

  public async discoverMetadata(
    serverUrl: string,
    resourceMetadataUrl?: string
  ): Promise<{ ok: boolean; metadata?: McpOAuthMetadata; error?: string }> {
    try {
      const parsedServer = new URL(serverUrl);
      const serverPath = parsedServer.pathname.replace(/\/+$/, '');
      const prmCandidates = Array.from(
        new Set(
          [
            resourceMetadataUrl,
            serverPath && serverPath !== '/'
              ? `${parsedServer.origin}/.well-known/oauth-protected-resource${serverPath}`
              : undefined,
            `${parsedServer.origin}/.well-known/oauth-protected-resource`
          ].filter((u): u is string => Boolean(u))
        )
      );

      let authServerUrl = parsedServer.origin;
      let resource: string | undefined = serverUrl;
      let prmScopes: string[] | undefined;

      for (const prmUrl of prmCandidates) {
        const prmRes = await fetch(prmUrl, { headers: { Accept: 'application/json' } }).catch(() => null);
        if (prmRes && prmRes.ok) {
          const prm = (await prmRes.json().catch(() => ({}))) as {
            resource?: string;
            authorization_servers?: string[];
            scopes_supported?: string[];
          };
          if (typeof prm.resource === 'string' && prm.resource.trim()) {
            resource = prm.resource.trim();
          }
          if (Array.isArray(prm.authorization_servers) && prm.authorization_servers[0]) {
            authServerUrl = prm.authorization_servers[0].replace(/\/+$/, '');
          }
          if (Array.isArray(prm.scopes_supported) && prm.scopes_supported.length > 0) {
            prmScopes = prm.scopes_supported;
          }
          break;
        }
      }

      const parsedAuth = new URL(authServerUrl);
      const authPath = parsedAuth.pathname.replace(/\/+$/, '');
      const authCandidates = Array.from(
        new Set(
          authPath && authPath !== '/'
            ? [
                `${parsedAuth.origin}/.well-known/oauth-authorization-server${authPath}`,
                `${authServerUrl}/.well-known/oauth-authorization-server`,
                `${parsedAuth.origin}/.well-known/openid-configuration${authPath}`,
                `${authServerUrl}/.well-known/openid-configuration`
              ]
            : [
                `${parsedAuth.origin}/.well-known/oauth-authorization-server`,
                `${parsedAuth.origin}/.well-known/openid-configuration`
              ]
        )
      );

      interface OAuthAuthServerDiscovery {
        issuer?: string;
        authorization_endpoint?: string;
        token_endpoint?: string;
        registration_endpoint?: string;
        scopes_supported?: string[];
      }

      let asMeta: OAuthAuthServerDiscovery | null = null;

      for (const candidate of authCandidates) {
        const res = await fetch(candidate, { headers: { Accept: 'application/json' } }).catch(() => null);
        if (res && res.ok) {
          const json = (await res.json().catch(() => null)) as OAuthAuthServerDiscovery | null;
          if (json?.authorization_endpoint && json?.token_endpoint) {
            asMeta = json;
            break;
          }
        }
      }

      if (!asMeta?.authorization_endpoint || !asMeta?.token_endpoint) {
        return {
          ok: false,
          error: `OAuth 2.1 metadata discovery failed for ${parsedServer.origin}.`
        };
      }

      return {
        ok: true,
        metadata: {
          resource,
          issuer: asMeta.issuer,
          authorizationEndpoint: asMeta.authorization_endpoint,
          tokenEndpoint: asMeta.token_endpoint,
          registrationEndpoint: asMeta.registration_endpoint,
          scopesSupported:
            prmScopes ?? (Array.isArray(asMeta.scopes_supported) ? asMeta.scopes_supported : undefined)
        }
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  private async registerDynamicClient(
    registrationEndpoint: string,
    redirectUri: string
  ): Promise<{ ok: boolean; clientId?: string; clientSecret?: string; error?: string }> {
    try {
      const res = await fetch(registrationEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'Open Employee',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none'
        })
      });
      const data = (await res.json().catch(() => ({}))) as {
        client_id?: string;
        client_secret?: string;
        error_description?: string;
        error?: string;
      };
      if (!res.ok || !data.client_id) {
        return {
          ok: false,
          error: `Dynamic client registration failed (${res.status}): ${data.error_description || data.error || res.statusText}`
        };
      }
      return {
        ok: true,
        clientId: data.client_id,
        clientSecret: data.client_secret
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public async startOAuthFlow(input: {
    serverId: string;
    serverUrl: string;
    redirectUri: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
    resourceMetadataUrl?: string;
  }): Promise<{ ok: boolean; authorizeUrl?: string; state?: string; error?: string }> {
    const serverUrl = (input.serverUrl || '').trim();
    const redirectUri = (input.redirectUri || '').trim();
    if (!serverUrl || !redirectUri) {
      return { ok: false, error: 'serverUrl and redirectUri are required.' };
    }

    const discovered = await this.discoverMetadata(serverUrl, input.resourceMetadataUrl);
    if (!discovered.ok || !discovered.metadata) {
      return { ok: false, error: discovered.error || 'OAuth discovery failed.' };
    }
    const meta = discovered.metadata;

    const existing = this.credentials.get(input.serverId);
    let clientId = (input.clientId || existing?.clientId || '').trim();
    let clientSecret = (input.clientSecret || existing?.clientSecret || '').trim() || undefined;

    if (!clientId) {
      if (!meta.registrationEndpoint) {
        return {
          ok: false,
          error: 'OAuth server does not advertise dynamic client registration; clientId is required.'
        };
      }
      const dcr = await this.registerDynamicClient(meta.registrationEndpoint, redirectUri);
      if (!dcr.ok || !dcr.clientId) {
        return { ok: false, error: dcr.error || 'Dynamic client registration failed.' };
      }
      clientId = dcr.clientId;
      clientSecret = dcr.clientSecret;
    }

    const state = randomBytes(24).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    this.pendingSessions.set(state, {
      serverId: input.serverId,
      serverUrl,
      clientId,
      clientSecret,
      redirectUri,
      tokenEndpoint: meta.tokenEndpoint,
      codeVerifier,
      resource: meta.resource,
      expiresAt: Date.now() + 10 * 60_000
    });

    const url = new URL(meta.authorizationEndpoint);
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (meta.resource) {
      url.searchParams.set('resource', meta.resource);
    }
    const scopes = input.scopes?.length ? input.scopes : meta.scopesSupported;
    if (scopes && scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }

    return { ok: true, authorizeUrl: url.toString(), state };
  }

  public async completeOAuthCallback(input: {
    state: string;
    code: string;
  }): Promise<{ ok: boolean; serverId?: string; error?: string }> {
    const session = this.pendingSessions.get(input.state);
    if (!session || session.expiresAt < Date.now()) {
      this.pendingSessions.delete(input.state);
      return { ok: false, error: 'Invalid or expired OAuth state.' };
    }
    this.pendingSessions.delete(input.state);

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
    if (session.resource) {
      body.set('resource', session.resource);
    }

    try {
      const res = await fetch(session.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString()
      });
      const tokens = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        error_description?: string;
        error?: string;
      };
      if (!res.ok || !tokens.access_token) {
        return {
          ok: false,
          error: `OAuth token exchange failed (${res.status}): ${tokens.error_description || tokens.error || 'Missing access_token'}`
        };
      }

      this.credentials.set(session.serverId, {
        serverId: session.serverId,
        serverUrl: session.serverUrl,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: typeof tokens.expires_in === 'number' ? Date.now() + tokens.expires_in * 1000 : undefined,
        tokenEndpoint: session.tokenEndpoint,
        clientId: session.clientId,
        clientSecret: session.clientSecret,
        scope: tokens.scope,
        connectedAt: new Date().toISOString()
      });
      this.saveCredentials();
      return { ok: true, serverId: session.serverId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public async refreshAccessToken(
    serverId: string
  ): Promise<{ ok: boolean; accessToken?: string; error?: string }> {
    const cred = this.credentials.get(serverId);
    if (!cred?.refreshToken || !cred.tokenEndpoint || !cred.clientId) {
      return { ok: false, error: 'OAuth refresh token is unavailable.' };
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cred.refreshToken,
      client_id: cred.clientId
    });
    if (cred.clientSecret) {
      body.set('client_secret', cred.clientSecret);
    }

    try {
      const res = await fetch(cred.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString()
      });
      const tokens = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error_description?: string;
        error?: string;
      };
      if (!res.ok || !tokens.access_token) {
        return {
          ok: false,
          error: `OAuth token refresh failed (${res.status}): ${tokens.error_description || tokens.error || 'Refresh rejected'}`
        };
      }

      cred.accessToken = tokens.access_token;
      if (tokens.refresh_token) {
        cred.refreshToken = tokens.refresh_token;
      }
      if (typeof tokens.expires_in === 'number') {
        cred.expiresAt = Date.now() + tokens.expires_in * 1000;
      }
      this.saveCredentials();
      return { ok: true, accessToken: cred.accessToken };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
