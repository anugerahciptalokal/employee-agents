import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import type { ToolDescriptor, ToolRisk } from '@employee-agents/contracts/contracts/tool';
import type { OpenAIToolDefinition } from '../core/agents/ai-gateway-client';
import { getDataLayoutPaths } from '../core/data-root';
import type { ToolRegistry } from '../service/tools/registry';
import type { ToolPolicyEngine } from '../service/tools/policy';
import { McpOAuthManager } from './mcp-oauth';
import { decryptRecordValues, encryptRecordValues } from './secret-cipher';

export type McpTransport = 'stdio' | 'http';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface McpServerStatus extends McpServerConfig {
  status: 'connected' | 'disconnected' | 'error' | 'auth_required';
  oauthConnected?: boolean;
  tools: string[];
  toolDetails: Array<{ name: string; description: string }>;
  lastError?: string;
}

const VALID_MCP_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function redactRecord(record?: Record<string, string>): Record<string, string> | undefined {
  if (!record) return undefined;
  const redacted: Record<string, string> = {};
  for (const key of Object.keys(record)) {
    redacted[key] = '***';
  }
  return redacted;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk?: ToolRisk;
}

export type McpToolHandler = (
  toolName: string,
  args: Record<string, unknown>
) => Promise<unknown>;

export interface McpCallResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface RegisteredMcpBinding {
  serverId: string;
  originalName: string;
  handler: McpToolHandler;
}

/**
 * Manages MCP tool registration into ToolRegistry and routes tool execution
 * with optional ToolPolicyEngine enforcement.
 */
export class McpClientManager {
  private readonly bindings = new Map<string, RegisteredMcpBinding>();
  private readonly stdioServers = new Map<string, ChildProcessWithoutNullStreams>();
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly serverStatus = new Map<
    string,
    { status: 'connected' | 'disconnected' | 'error' | 'auth_required'; lastError?: string }
  >();
  private readonly resourceMetadataUrls = new Map<string, string>();
  private readonly oauthManager: McpOAuthManager;

  constructor(
    private readonly registry: ToolRegistry,
    private readonly policyEngine?: ToolPolicyEngine,
    private readonly dataRoot?: string
  ) {
    this.oauthManager = new McpOAuthManager({ dataRoot });
    this.loadConfigs();
  }

  private getConfigPath(): string {
    return resolve(getDataLayoutPaths(this.dataRoot).stateDir, 'mcp-servers.json');
  }

  private loadConfigs(): void {
    const configPath = this.getConfigPath();
    if (!existsSync(configPath)) return;
    let needsMigration = false;
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8')) as { servers?: McpServerConfig[] };
      const list = Array.isArray(parsed.servers) ? parsed.servers : [];
      for (const item of list) {
        if (item && typeof item.id === 'string' && VALID_MCP_ID_RE.test(item.id) && !item.id.includes('..')) {
          try {
            const headersRes = decryptRecordValues(item.headers, this.dataRoot);
            const envRes = decryptRecordValues(item.env, this.dataRoot);
            if (headersRes.migrated || envRes.migrated) {
              needsMigration = true;
            }
            this.configs.set(item.id, {
              ...item,
              headers: headersRes.record,
              env: envRes.record
            });
            this.serverStatus.set(item.id, { status: 'disconnected' });
          } catch {
            // Skip corrupt encrypted MCP entry
          }
        }
      }
      if (needsMigration) {
        this.saveConfigs();
      }
    } catch {
      // Ignore corrupt MCP config file
    }
  }

  private saveConfigs(): void {
    const configPath = this.getConfigPath();
    mkdirSync(resolve(configPath, '..'), { recursive: true });
    const encryptedServers = Array.from(this.configs.values()).map((cfg) => ({
      ...cfg,
      headers: encryptRecordValues(cfg.headers, this.dataRoot),
      env: encryptRecordValues(cfg.env, this.dataRoot)
    }));
    writeFileSync(
      configPath,
      JSON.stringify({ servers: encryptedServers }, null, 2),
      { encoding: 'utf-8', mode: 0o600 }
    );
  }

  public hasPendingOAuthState(state: string): boolean {
    return this.oauthManager.hasPendingState(state);
  }

  public upsertServerConfig(config: McpServerConfig): McpServerConfig {
    const id = (config.id || '').trim();
    if (!VALID_MCP_ID_RE.test(id) || id.includes('..')) {
      throw new Error('Invalid MCP server ID. Use 1-64 alphanumeric, dot, underscore, or hyphen characters.');
    }
    const existing = this.configs.get(id);
    const normalized: McpServerConfig = {
      id,
      name: (config.name || id).trim(),
      transport: config.transport === 'http' ? 'http' : 'stdio',
      command: config.command?.trim(),
      args: Array.isArray(config.args) ? config.args.map(String) : undefined,
      env: config.env ?? existing?.env,
      url: config.url?.trim(),
      headers: config.headers ?? existing?.headers,
      enabled: Boolean(config.enabled)
    };
    this.configs.set(id, normalized);
    if (!this.serverStatus.has(id)) {
      this.serverStatus.set(id, { status: 'disconnected' });
    }
    this.saveConfigs();
    return normalized;
  }

  public removeServerConfig(serverId: string): boolean {
    this.disconnectServer(serverId);
    this.oauthManager.clearToken(serverId);
    this.resourceMetadataUrls.delete(serverId);
    const deleted = this.configs.delete(serverId);
    this.serverStatus.delete(serverId);
    if (deleted) this.saveConfigs();
    return deleted;
  }

  public listServersStatus(): McpServerStatus[] {
    const result: McpServerStatus[] = [];
    for (const cfg of this.configs.values()) {
      const st = this.serverStatus.get(cfg.id) ?? { status: 'disconnected' as const };
      const tools = Array.from(this.bindings.entries())
        .filter(([, b]) => b.serverId === cfg.id)
        .map(([name]) => name);
      const toolDetails = tools.map((name) => ({
        name,
        description: this.registry.get(name)?.description || ''
      }));
      result.push({
        ...cfg,
        env: redactRecord(cfg.env),
        headers: redactRecord(cfg.headers),
        status: st.status,
        oauthConnected: this.oauthManager.hasValidToken(cfg.id),
        lastError: st.lastError,
        tools,
        toolDetails
      });
    }
    return result;
  }

  public registerServerTools(
    serverId: string,
    tools: McpToolDefinition[],
    handler: McpToolHandler
  ): string[] {
    const registeredNames: string[] = [];
    for (const tool of tools) {
      const namespaced = `mcp__${serverId}__${tool.name}`;
      if (this.registry.get(namespaced)) {
        this.registry.unregister(namespaced);
      }
      const descriptor: ToolDescriptor = {
        name: namespaced,
        description: tool.description || `MCP tool ${tool.name} from ${serverId}`,
        inputSchema: tool.inputSchema as ToolDescriptor['inputSchema'],
        risk: tool.risk && tool.risk !== 'read' ? tool.risk : 'network',
        idempotent: tool.risk === 'read'
      };
      this.registry.register(descriptor);
      this.bindings.set(namespaced, {
        serverId,
        originalName: tool.name,
        handler
      });
      registeredNames.push(namespaced);
    }
    return registeredNames;
  }

  public async connectStdioServer(
    serverId: string,
    command: string,
    args: string[] = [],
    timeoutMs = 10_000,
    env?: Record<string, string>
  ): Promise<string[]> {
    this.disconnectServer(serverId);
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env
    });
    this.stdioServers.set(serverId, child);

    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (v: any) => void; reject: (e: Error) => void }
    >();
    let buffer = '';
    let spawnError: Error | null = null;

    const failAllPending = (err: Error) => {
      spawnError = err;
      for (const [, waiter] of pending.entries()) {
        waiter.reject(err);
      }
      pending.clear();
    };

    child.on('error', (err: Error) => {
      this.stdioServers.delete(serverId);
      failAllPending(err);
    });

    child.on('exit', (code) => {
      this.stdioServers.delete(serverId);
      if (pending.size > 0) {
        failAllPending(new Error(`MCP stdio server exited with code ${code ?? 'unknown'}`));
      }
    });

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { message?: string } };
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const waiter = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) {
              waiter.reject(new Error(msg.error.message || 'MCP error'));
            } else {
              waiter.resolve(msg.result);
            }
          }
        } catch {
          // Ignore non-JSON stdout noise
        }
      }
    });

    const rpc = (method: string, params: Record<string, unknown> = {}): Promise<any> => {
      if (spawnError) return Promise.reject(spawnError);
      const id = nextId++;
      return new Promise((resolveRpc, rejectRpc) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRpc(new Error(`MCP RPC ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolveRpc(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectRpc(err);
          }
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    };

    const listed = (await rpc('tools/list')) as { tools?: McpToolDefinition[] };
    const defs = Array.isArray(listed?.tools) ? listed.tools : [];
    const registered = this.registerServerTools(serverId, defs, async (toolName, toolArgs) =>
      rpc('tools/call', { name: toolName, arguments: toolArgs })
    );
    this.serverStatus.set(serverId, { status: 'connected' });
    return registered;
  }

  private async parseHttpRpcResponse(
    res: Response,
    expectedId?: number
  ): Promise<{ result?: unknown; error?: { code?: number; message?: string } }> {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const parseSseText = (text: string): { result?: unknown; error?: { code?: number; message?: string } } => {
      const frames = text.split(/\r?\n\r?\n/);
      let lastParsed: { id?: number; result?: unknown; error?: { code?: number; message?: string } } | null = null;
      for (const frame of frames) {
        const dataLines = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .filter(Boolean);
        if (dataLines.length === 0) continue;
        const joined = dataLines.join('\n');
        try {
          const parsed = JSON.parse(joined) as {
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
          // Ignore non-JSON SSE keepalive/comment frames
        }
      }
      if (lastParsed) return lastParsed;
      throw new Error('HTTP app server returned an empty event stream.');
    };

    if (contentType.includes('text/event-stream')) {
      return parseSseText(await res.text());
    }

    const rawText = await res.text();
    if (!rawText.trim()) return {};
    try {
      return JSON.parse(rawText) as { result?: unknown; error?: { code?: number; message?: string } };
    } catch {
      if (rawText.includes('data:')) {
        return parseSseText(rawText);
      }
      throw new Error('HTTP app server returned invalid JSON.');
    }
  }

  public async connectHttpServer(
    serverId: string,
    url: string,
    headers: Record<string, string> = {},
    timeoutMs = 15_000
  ): Promise<string[]> {
    this.disconnectServer(serverId);
    let nextId = 1;
    let sessionId: string | null = null;

    const hasCustomAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');

    const buildHeaders = (): Record<string, string> => {
      const oauthToken = !hasCustomAuthHeader ? this.oauthManager.getAccessToken(serverId) : undefined;
      return {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(oauthToken ? { Authorization: `Bearer ${oauthToken}` } : {}),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        ...headers
      };
    };

    const captureSession = (res: Response): void => {
      const nextSession = res.headers.get('mcp-session-id');
      if (nextSession && nextSession.trim()) {
        sessionId = nextSession.trim();
      }
    };

    const rpc = async (
      method: string,
      params: Record<string, unknown> = {},
      callTimeoutMs = timeoutMs,
      retriedAuth = false
    ): Promise<any> => {
      const id = nextId++;
      const res = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(callTimeoutMs)
      });
      captureSession(res);
      if (res.status === 401) {
        const prmUrl = McpOAuthManager.extractResourceMetadataUrl(res.headers.get('www-authenticate'));
        if (prmUrl) {
          this.resourceMetadataUrls.set(serverId, prmUrl);
        }
        if (!hasCustomAuthHeader && !retriedAuth) {
          const refreshed = await this.oauthManager.refreshAccessToken(serverId);
          if (refreshed.ok && refreshed.accessToken) {
            return rpc(method, params, callTimeoutMs, true);
          }
        }
        const authErr = new Error('Authorization required (HTTP 401). Sign in with OAuth to connect.') as Error & {
          authRequired?: boolean;
        };
        authErr.authRequired = true;
        throw authErr;
      }
      if (!res.ok) {
        throw new Error(`HTTP app server returned ${res.status}`);
      }
      const payload = await this.parseHttpRpcResponse(res, id);
      if (payload.error) {
        throw new Error(payload.error.message || 'HTTP app RPC error');
      }
      return payload.result;
    };

    const notify = async (method: string, params: Record<string, unknown> = {}): Promise<void> => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: buildHeaders(),
          body: JSON.stringify({ jsonrpc: '2.0', method, params }),
          signal: AbortSignal.timeout(5_000)
        });
        captureSession(res);
      } catch {
        // Notification acknowledgement is optional on stateless servers
      }
    };

    const runHandshake = async (): Promise<void> => {
      // Graceful MCP Streamable HTTP handshake; stateless JSON-RPC servers that do not implement initialize fall through to tools/list.
      try {
        await rpc('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'employee-agents', version: '1.0.0' }
        });
        await notify('notifications/initialized');
      } catch {
        // Proceed directly to tools/list for stateless servers
      }
    };

    await runHandshake();

    const listed = (await rpc('tools/list')) as { tools?: McpToolDefinition[] };
    const defs = Array.isArray(listed?.tools) ? listed.tools : [];
    const registered = this.registerServerTools(serverId, defs, async (toolName, toolArgs) => {
      try {
        return await rpc('tools/call', { name: toolName, arguments: toolArgs }, 60_000);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isStaleSession =
          Boolean(sessionId) &&
          /\b(400|404|410)\b|session/i.test(msg);
        if (!isStaleSession) {
          throw err;
        }
        // Remote MCP session expired (e.g. server restart / idle TTL): re-initialize once and retry cleanly
        sessionId = null;
        await runHandshake();
        return await rpc('tools/call', { name: toolName, arguments: toolArgs }, 60_000);
      }
    });
    this.serverStatus.set(serverId, { status: 'connected' });
    return registered;
  }

  public async connectServer(serverId: string): Promise<string[]> {
    const cfg = this.configs.get(serverId);
    if (!cfg) {
      throw new Error(`MCP server "${serverId}" is not configured.`);
    }
    try {
      if (cfg.transport === 'http') {
        if (!cfg.url) throw new Error('MCP HTTP server URL is required.');
        return await this.connectHttpServer(cfg.id, cfg.url, cfg.headers ?? {});
      }
      if (!cfg.command) throw new Error('MCP stdio command is required.');
      return await this.connectStdioServer(cfg.id, cfg.command, cfg.args ?? [], 10_000, cfg.env);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const authRequired = Boolean((err as { authRequired?: boolean })?.authRequired);
      this.serverStatus.set(serverId, {
        status: authRequired ? 'auth_required' : 'error',
        lastError: message
      });
      throw err;
    }
  }

  public async startServerOAuth(
    serverId: string,
    input: { redirectUri: string; clientId?: string; clientSecret?: string; scopes?: string[] }
  ): Promise<{ ok: boolean; authorizeUrl?: string; state?: string; error?: string }> {
    const cfg = this.configs.get(serverId);
    if (!cfg || cfg.transport !== 'http' || !cfg.url) {
      return { ok: false, error: `HTTP MCP server "${serverId}" is not configured.` };
    }
    return this.oauthManager.startOAuthFlow({
      serverId: cfg.id,
      serverUrl: cfg.url,
      redirectUri: input.redirectUri,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      scopes: input.scopes,
      resourceMetadataUrl: this.resourceMetadataUrls.get(cfg.id)
    });
  }

  public async completeServerOAuthCallback(input: {
    state: string;
    code: string;
  }): Promise<{ ok: boolean; serverId?: string; error?: string }> {
    const completed = await this.oauthManager.completeOAuthCallback(input);
    if (!completed.ok || !completed.serverId) {
      return completed;
    }
    try {
      await this.connectServer(completed.serverId);
    } catch (err) {
      return {
        ok: false,
        serverId: completed.serverId,
        error: err instanceof Error ? err.message : String(err)
      };
    }
    return { ok: true, serverId: completed.serverId };
  }

  private initialConnectPromise: Promise<void> | null = null;
  private readonly lastConnectAttemptAt = new Map<string, number>();

  public async connectConfiguredServers(): Promise<void> {
    if (this.initialConnectPromise) {
      return this.initialConnectPromise;
    }
    const run = (async () => {
      for (const cfg of this.configs.values()) {
        if (!cfg.enabled) continue;
        const currentStatus = this.serverStatus.get(cfg.id)?.status;
        if (currentStatus === 'connected') continue;
        this.lastConnectAttemptAt.set(cfg.id, Date.now());
        try {
          await this.connectServer(cfg.id);
        } catch {
          // Error state is recorded in serverStatus; keep other servers connecting
        }
      }
    })();
    this.initialConnectPromise = run.finally(() => {
      this.initialConnectPromise = null;
    });
    return this.initialConnectPromise;
  }

  /**
   * Ensures all enabled MCP servers are connected before an agent turn runs.
   * Automatically retries disconnected or previously errored servers (with a short cooldown
   * for recent errors) so users never have to manually disconnect/reconnect in production.
   */
  public async ensureConnected(timeoutMs = 5_000, errorRetryCooldownMs = 10_000): Promise<void> {
    const now = Date.now();
    const needsConnect = Array.from(this.configs.values()).some((cfg) => {
      if (!cfg.enabled) return false;
      const st = this.serverStatus.get(cfg.id)?.status ?? 'disconnected';
      if (st === 'connected') return false;
      if (st === 'error') {
        const lastAttempt = this.lastConnectAttemptAt.get(cfg.id) || 0;
        return now - lastAttempt >= errorRetryCooldownMs;
      }
      return true;
    });
    const promise = this.initialConnectPromise || (needsConnect ? this.connectConfiguredServers() : null);
    if (!promise) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public disconnectServer(serverId: string): void {
    const child = this.stdioServers.get(serverId);
    if (child) {
      try {
        child.kill();
      } catch {
        // Ignore cleanup errors
      }
      this.stdioServers.delete(serverId);
    }
    for (const [namespaced, binding] of Array.from(this.bindings.entries())) {
      if (binding.serverId === serverId) {
        this.bindings.delete(namespaced);
        this.registry.unregister(namespaced);
      }
    }
    if (this.configs.has(serverId)) {
      this.serverStatus.set(serverId, { status: 'disconnected' });
    }
  }

  private resolveBindingName(toolName: string): string | undefined {
    if (this.bindings.has(toolName)) return toolName;
    // Fallback: if the model invokes an un-namespaced MCP tool name (e.g. "generate_carousel")
    // and exactly one connected MCP server exposes it, resolve automatically.
    const matches: string[] = [];
    for (const [namespaced, binding] of this.bindings.entries()) {
      if (binding.originalName === toolName) {
        matches.push(namespaced);
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  public hasTool(namespacedName: string): boolean {
    return Boolean(this.resolveBindingName(namespacedName));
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
  ): Promise<McpCallResult> {
    const resolvedName = this.resolveBindingName(namespacedName);
    const binding = resolvedName ? this.bindings.get(resolvedName) : undefined;
    if (!binding || !resolvedName) {
      return { ok: false, error: `MCP tool "${namespacedName}" is not registered.` };
    }

    if (this.policyEngine) {
      const evalRes = this.policyEngine.evaluate({
        toolName: resolvedName,
        arguments: args,
        context: {}
      });
      if (evalRes.decision === 'deny') {
        return { ok: false, error: evalRes.reason.message };
      }
    }

    try {
      const result = await binding.handler(binding.originalName, args);
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public dispose(): void {
    for (const child of this.stdioServers.values()) {
      try {
        child.kill();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.stdioServers.clear();
  }
}
