import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createHash, randomUUID } from 'crypto';
import QRCode from 'qrcode';
import { AddressInfo } from 'net';
import { AsyncLocalStorage } from 'async_hooks';
import { getDataLayoutPaths, migrateLegacyDataLayout } from '../core/data-root';
import { WorkspaceDatabase } from '../core/db';
import {
  VaultManager,
  OPENROUTER_DEFAULT_BASE_URL,
  OPENROUTER_DEFAULT_MODEL
} from '../core/vault/vault-manager';
import {
  toSidebarLastMessagePreview,
  type SidebarLastMessagePreview
} from '../core/sidebar-preview';
import { AIGatewayClient } from '../core/agents/ai-gateway-client';
import { CodexClient } from '../core/agents/codex-client';
import { verifyApprovalBinding } from './tool-policy-guard';
import { ArtifactStore } from './artifact-store';
import { validatePathBoundary } from '../core/file/security-guard';
import {
  BackgroundTurnRunner,
  filterActiveExecutionGateways,
  resolvePrimaryGatewayForModel,
  type TurnActivityHookEvent
} from './background-turn-runner';
import { handleGatewayFailure } from './gateway-error-sanitizer';
import { WorkflowScheduler } from './workflow-runner';
import {
  buildChannelRoutinePrompt,
  type RoutineScheduleType,
  type RoutineTargetType
} from './routine-schedule';
import {
  buildCustomRollingWindows,
  defaultGatewayRateLimitStore,
  fetchChatGptCodexQuota,
  fetchNineRouterQuota,
  fetchOneApiBillingQuota,
  fetchOpenRouterKeyQuota
} from './gateway-quota-tracker';
import type { WorkflowRecord } from '../core/db';
import { ExecutionDatabase } from '../service/db/database';
import { EventStore } from '../service/runtime/event-store';
import { RunEngine } from '../service/runtime/run-engine';
import { RecoveryManager, type RecoveryResult } from '../service/runtime/recovery';
import { McpClientManager } from './mcp-client';
import { ConnectorManager } from './connector-manager';
import {
  checkRoleToolPolicy,
  getManagedProvider,
  isManagedGateway,
  resolveRoutinePolicy,
  syncManagedGatewaysWithCatalog,
  type EngineExtensions,
  type ScopeBinding,
  type WorkspaceScope
} from './engine-hooks';
import { handleExtensionsApiRequest } from './http/extensions-routes';
import { handleLibraryApiRequest } from './http/library-routes';
import { handleOssAdminApiRequest } from './http/oss-admin-routes';
import { createOssPgPoolFromEnv, OssUserStore } from './oss-user-store';
import { IdeBridgeHub, type IdeToolName } from './ide-bridge';
import { sendExpoPushNotifications } from '../backend/expo-push-dispatcher';
import {
  buildPublicAttachmentUrl,
  parsePublicFileRoute,
  verifyPublicAttachmentToken
} from './public-file-tokens';
import { ToolRegistry } from '../service/tools/registry';
import { ToolPolicyEngine } from '../service/tools/policy';
import {
  deleteAgentStateDirectory,
  deleteChannelStateDirectory,
  ensureAgentInstructionsMarkdown,
  syncAgentInstructionsMarkdown,
  ensureChannelInstructionsMarkdown
} from './markdown-instructions';
import { enrichMessagesWithUrlContext } from './url-context-enrichment';
import { WorkspaceWsHub } from './workspace-ws-hub';
import {
  FixedWindowRateLimiter,
  PayloadTooLargeError,
  applySecurityHeaders,
  extractClientIp,
  isPathWithinDirectory,
  isSandboxedWorkspaceMime,
  readJsonWithLimit
} from './http-security';
import { NodeSafeStorageAdapter } from './node-safe-storage';
import { redactSecrets } from '../service/providers/redaction';
import { isValidUuid, LOCAL_USER_SENDER_UUID } from '@employee-agents/contracts/uuid';
import { HeadlessChromeRemoteManager } from '../core/browser/headless-chrome-remote';
import { detectLocalNetworkHost, createPairingPayload, generatePairingPin, createSignedPairingToken, normalizePairingPin, isValidPairingPinShape, resolvePairingRequestServerUrl } from '../utils/pairing-helper';
import { isPairingEndpoint, UNKNOWN_DEVICE_ERROR, registerPairingChallenge, consumePairingChallenge, type PairingChallengeStore } from '../utils/device-session-policy';
import {
  isApiTokenValid,
  isLanAccessEnabled,
  isLoopbackAddress,
  isProxyEnabled
} from '../utils/dev-api-policy';
import { globalVirtualScreenManager } from '../backend/virtual-screen-manager';
import { AgentMemoryStore, compactMessages } from '../backend/agent-memory-store';
import { globalLiveActivityManager } from '../backend/live-activity-manager';
import { FileManager } from '../core/file/file-manager';
import { usageRangeToSince } from '@employee-agents/contracts/usage';
import { parseWorkspaceFilePath } from '@employee-agents/contracts/attachment-url';
import type {
  AuthIdentity,
  BackendCapabilities,
  BackendEdition,
  BackendMetaResponse,
  WorkspaceRole
} from '@employee-agents/contracts/auth';
import type { AIGatewayProvider } from '@employee-agents/contracts/types';
import { extractBearerToken } from '../service/api/auth';
import {
  parseAllowedOrigins,
  resolveCorsHeaders,
  SingleOwnerAuthManager
} from './cross-origin-auth';

import { buildVisionChatMessages, MIME_TYPES } from './http/standalone-http-utils';

export { buildVisionChatMessages };

export interface StandaloneServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  staticDir?: string;
  vaultKey?: string;
  apiToken?: string;
  enableHeadlessBrowser?: boolean;
  edition?: BackendEdition;
  capabilities?: Partial<BackendCapabilities>;
  extensions?: EngineExtensions;
  resolveClientIp?: (req: http.IncomingMessage) => string;
  extraCorsHeaders?: string[];
  handleExtensionRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ) => Promise<boolean> | boolean;
}

export class StandaloneServer {
  private server: http.Server | null = null;
  private database: WorkspaceDatabase | null = null;
  private vault: VaultManager | null = null;
  private turnRunner: BackgroundTurnRunner | null = null;
  private fileManager: FileManager | null = null;
  private memoryStore: AgentMemoryStore | null = null;
  private workflowScheduler: WorkflowScheduler | null = null;
  private workflowTimer: ReturnType<typeof setInterval> | null = null;
  private executionDb: ExecutionDatabase | null = null;
  private runEngine: RunEngine | null = null;
  private recoveryManager: RecoveryManager | null = null;
  private recoveryResult: RecoveryResult | null = null;
  private mcpManager: McpClientManager | null = null;
  private connectorManager: ConnectorManager | null = null;
  private readonly tenantMcpManagers = new Map<string, McpClientManager>();
  private readonly tenantConnectorManagers = new Map<string, ConnectorManager>();
  private readonly extensions?: EngineExtensions;
  private readonly customResolveClientIp?: (req: http.IncomingMessage) => string;
  private readonly extraCorsHeaders?: string[];
  private activePairingChallenges: PairingChallengeStore = new Map();
  private aiClient: AIGatewayClient;
  private codexClient = new CodexClient();
  private workspaceWsHub = new WorkspaceWsHub();
  private authRateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxRequests: 20 });
  private readonly port: number;
  private readonly host: string;
  private readonly dataDir: string;
  private readonly staticDir: string;
  private readonly ossAdminUiDir: string;
  private ossUserStore: OssUserStore | null = null;
  private ossUserStoreInitPromise: Promise<OssUserStore | null> | null = null;
  private readonly apiToken: string | undefined;
  private readonly enableHeadlessBrowser: boolean;
  private readonly authManager: SingleOwnerAuthManager;
  private readonly edition: BackendEdition;
  private readonly extensionCapabilities: Partial<BackendCapabilities>;
  private readonly handleExtensionRequest?: StandaloneServerOptions['handleExtensionRequest'];
  private readonly tenantStorage = new AsyncLocalStorage<WorkspaceScope | null>();
  private readonly tenantTurnRunners = new Map<string, BackgroundTurnRunner>();
  private readonly pendingToolApprovals = new Map<
    string,
    {
      resolve: (approved: boolean) => void;
      argumentsHash?: string;
      conversationId: string;
      toolName: string;
    }
  >();
  private readonly sessionApprovedTools = new Map<string, Set<string>>();
  private readonly enableInteractiveToolApproval =
    process.env.EMPLOYEE_AGENTS_INTERACTIVE_APPROVAL !== '0';
  private readonly ideBridgeHub: IdeBridgeHub;
  private readonly publicFileHmacSecret: string;
  private lastPublicOrigin = '';

  constructor(options: StandaloneServerOptions = {}) {
    this.port = options.port !== undefined ? options.port : parseInt(process.env.PORT || '3050', 10);
    this.host = options.host || process.env.HOST || '0.0.0.0';
    this.dataDir = options.dataDir || process.env.EMPLOYEE_AGENTS_DATA_DIR || path.resolve(process.cwd(), '.data');
    this.publicFileHmacSecret =
      (
        process.env.PUBLIC_FILE_HMAC_SECRET ||
        process.env.CLOUD_JWT_SECRET ||
        process.env.EMPLOYEE_AGENTS_API_TOKEN ||
        ''
      ).trim() ||
      createHash('sha256').update(`${this.dataDir}::public-file-hmac-v1`).digest('hex');
    this.staticDir = options.staticDir || path.resolve(process.cwd(), 'dist');
    this.ossAdminUiDir = path.resolve(process.cwd(), 'apps/engine/dist/admin-ui');
    this.apiToken = options.apiToken || process.env.EMPLOYEE_AGENTS_API_TOKEN;
    this.enableHeadlessBrowser =
      options.enableHeadlessBrowser ?? process.env.ENABLE_HEADLESS_BROWSER === '1';
    this.ideBridgeHub = new IdeBridgeHub({
      onApprovalModeChange: (workspaceId, ideMode) => {
        const webMode: 'ask' | 'full' = ideMode === 'full' ? 'full' : 'ask';
        const activeRuntime =
          workspaceId !== 'default'
            ? this.extensions?.scopes
                ?.listActiveWorkspaceRuntimes()
                .find((rt) => rt.workspaceId === workspaceId)
            : undefined;
        const targetDb = activeRuntime?.db || this.database;
        try {
          targetDb?.setWorkspaceState('chat.approvalMode', webMode);
        } catch {
          // Ignore DB sync failure if workspace is not hydrated
        }
        this.workspaceWsHub.broadcastExtensionEvent(
          {
            type: 'preferences:approval_mode_updated',
            data: { approvalMode: webMode, ideApprovalMode: ideMode }
          },
          workspaceId
        );
      },
      broadcastWorkspaceEvent: (payload, workspaceId) => {
        this.workspaceWsHub.broadcastExtensionEvent(payload, workspaceId);
        if (payload.type === 'tool:approval_request') {
          const data = (payload.data || {}) as {
            toolName?: string;
            reason?: string;
            approvalId?: string;
            conversationId?: string;
          };
          const tokens = globalLiveActivityManager.listPushTokens().map((entry) => entry.token);
          if (tokens.length > 0) {
            void sendExpoPushNotifications({
              tokens,
              title: 'Approval Needed',
              body:
                data.reason ||
                `Agent requested "${data.toolName || 'IDE action'}" (60s window).`,
              data: {
                type: 'tool:approval_request',
                approvalId: data.approvalId,
                conversationId: data.conversationId,
                toolName: data.toolName
              }
            });
          }
        }
      }
    });
    this.edition = options.edition || 'oss';
    this.extensionCapabilities = options.capabilities || {};
    this.extensions = options.extensions;
    this.customResolveClientIp = options.resolveClientIp;
    this.extraCorsHeaders = options.extraCorsHeaders;
    this.handleExtensionRequest = options.handleExtensionRequest;
    this.authManager = new SingleOwnerAuthManager({
      secretPath: path.join(this.dataDir, 'secrets', '.auth.secret')
    });

    this.aiClient = new AIGatewayClient({
      allowLoopbackTestHost: true
    });
  }

  private initDatabaseAndVault(): void {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    migrateLegacyDataLayout(this.dataDir);
    const layout = getDataLayoutPaths(this.dataDir);

    const vaultPath = layout.vaultPath;
    const safeStorage = new NodeSafeStorageAdapter({
      keyFilePath: layout.vaultKeyPath
    });

    this.vault = new VaultManager(vaultPath, { safeStorage });

    const dbPath = layout.dbPath;
    this.database = new WorkspaceDatabase(dbPath, {
      secretRedactor: (text) => (this.vault ? this.vault.redactSecrets(text) : redactSecrets(text))
    });

    this.memoryStore = new AgentMemoryStore(this.database);

    this.fileManager = new FileManager(this.dataDir, {
      secretRedactor: (text) => (this.vault ? this.vault.redactSecrets(text) : redactSecrets(text))
    });

    this.executionDb = new ExecutionDatabase({ dataDir: this.dataDir });
    const eventStore = new EventStore(this.executionDb);
    this.runEngine = new RunEngine(this.executionDb, eventStore);
    this.recoveryManager = new RecoveryManager(this.executionDb, eventStore);
    this.recoveryResult = this.recoveryManager.recover('clean');

    const mcpRegistry = new ToolRegistry();
    const mcpPolicy = new ToolPolicyEngine({ registry: mcpRegistry });
    this.mcpManager = new McpClientManager(mcpRegistry, mcpPolicy, this.dataDir);
    this.tenantMcpManagers.set(path.resolve(this.dataDir), this.mcpManager);
    void this.mcpManager.connectConfiguredServers();

    const connectorRegistry = new ToolRegistry();
    const connectorPolicy = new ToolPolicyEngine({ registry: connectorRegistry });
    this.connectorManager = new ConnectorManager(connectorRegistry, connectorPolicy, {
      dataRoot: this.dataDir,
      globalPolicyRoot: this.dataDir
    });
    this.tenantConnectorManagers.set(path.resolve(this.dataDir), this.connectorManager);
    this.turnRunner = this.createTurnRunner(
      () => this.database!,
      () => this.vault!,
      this.dataDir,
      () => this.getFileManager()
    );

    this.workflowScheduler = new WorkflowScheduler(this.database, async (wf) => {
      await this.executeRoutineTurn(this.database!, this.turnRunner, wf);
    });
    if (this.workflowTimer) {
      clearInterval(this.workflowTimer);
    }
    this.workflowTimer = setInterval(() => {
      void this.workflowScheduler?.runDueWorkflows();
      const activeTenants = this.extensions?.scopes?.listActiveWorkspaceRuntimes() ?? [];
      if (activeTenants.length > 0 && this.workflowScheduler) {
        void this.workflowScheduler.runDueWorkflowsForTenants(
          activeTenants.map((ctx) => ({
            db: ctx.db,
            execute: async (wf) => {
              const runner =
                this.tenantTurnRunners.get(ctx.workspaceId) ||
                this.tenantTurnRunners.get(`${ctx.ownerUserId}:${ctx.workspaceId}`) ||
                null;
              await this.executeRoutineTurn(ctx.db, runner, wf);
            }
          }))
        );
      }
    }, 30_000);
    this.workflowTimer.unref?.();
  }

  private async executeRoutineTurn(
    targetDb: WorkspaceDatabase,
    runner: BackgroundTurnRunner | null,
    wf: WorkflowRecord
  ): Promise<void> {
    if (!runner) {
      throw new Error('Turn runner is unavailable for this workspace.');
    }
    const conversationType: 'agent' | 'channel' = wf.targetType === 'channel' ? 'channel' : 'agent';
    const conversationId = wf.targetId || wf.agentId;
    if (!conversationId) {
      throw new Error('Routine target conversation ID is missing.');
    }
    let content = wf.prompt;
    let routineModel: string | undefined;
    if (conversationType === 'channel' && wf.agentId) {
      const targetAgent = targetDb.getAllAgents().find((a) => a.id === wf.agentId);
      content = buildChannelRoutinePrompt(wf.prompt, targetAgent?.name);
      routineModel = targetAgent?.model || undefined;
    } else if (conversationType === 'agent') {
      const targetAgent = targetDb.getAgentById(conversationId);
      routineModel = targetAgent?.model || undefined;
    }
    await runner.executeTurn({
      conversationId,
      conversationType,
      content,
      ...(routineModel ? { model: routineModel } : {})
    });
  }

  private getMcpManagerForRoot(targetRoot?: string): McpClientManager | undefined {
    const key = path.resolve(targetRoot || this.dataDir);
    const existing = this.tenantMcpManagers.get(key);
    if (existing) return existing;
    const reg = new ToolRegistry();
    const mgr = new McpClientManager(reg, new ToolPolicyEngine({ registry: reg }), key);
    this.tenantMcpManagers.set(key, mgr);
    void mgr.connectConfiguredServers();
    return mgr;
  }

  private getConnectorManagerForRoot(targetRoot?: string): ConnectorManager | undefined {
    const key = path.resolve(targetRoot || this.dataDir);
    const existing = this.tenantConnectorManagers.get(key);
    if (existing) return existing;
    const reg = new ToolRegistry();
    const mgr = new ConnectorManager(reg, new ToolPolicyEngine({ registry: reg }), {
      dataRoot: key,
      globalPolicyRoot: this.dataDir
    });
    this.tenantConnectorManagers.set(key, mgr);
    return mgr;
  }

  private findConnectorManagerByOAuthState(state: string): ConnectorManager | undefined {
    for (const mgr of this.tenantConnectorManagers.values()) {
      if (mgr.hasPendingOAuthState(state)) return mgr;
    }
    return this.connectorManager ?? undefined;
  }

  private findMcpManagerByOAuthState(state: string): McpClientManager | undefined {
    for (const mgr of this.tenantMcpManagers.values()) {
      if (mgr.hasPendingOAuthState(state)) return mgr;
    }
    return this.mcpManager ?? undefined;
  }

  private createTurnRunner(
    getDb: () => WorkspaceDatabase,
    getVault: () => VaultManager,
    dataDir: string,
    getFileManager: () => FileManager,
    boundWorkspaceId?: string,
    boundOwnerUserId?: string
  ): BackgroundTurnRunner {
    const resolveWsId = () => boundWorkspaceId || this.getActiveWorkspaceId() || 'default';
    return new BackgroundTurnRunner(
      getDb,
      getVault,
      () => this.aiClient,
      dataDir,
      getFileManager,
      (reason) => this.workspaceWsHub.broadcastUpdate(reason, resolveWsId()),
      (browserEvent) => this.workspaceWsHub.broadcastBrowserEvent(browserEvent, resolveWsId()),
      (activityEvent: TurnActivityHookEvent) => {
        this.workspaceWsHub.broadcastExtensionEvent(
          {
            ...activityEvent,
            type:
              activityEvent.kind === 'assign'
                ? 'turn:assign'
                : activityEvent.kind === 'question'
                  ? 'tool:question_required'
                  : activityEvent.kind
          },
          resolveWsId()
        );
      },
      this.enableInteractiveToolApproval
        ? (req) => this.requestInteractiveToolApproval(req)
        : undefined,
      () => this.tenantStorage.getStore()?.runEngine || this.runEngine || undefined,
      () => this.getMcpManagerForRoot(dataDir),
      () => this.getConnectorManagerForRoot(dataDir),
      () => boundOwnerUserId || this.tenantStorage.getStore()?.ownerUserId || 'owner-local',
      () => this.ideBridgeHub,
      resolveWsId,
      (relativePath: string) => this.resolvePublicAttachmentUrl(resolveWsId(), relativePath)
    );
  }

  private getPublicOrigin(): string {
    const configured = (
      process.env.PUBLIC_BASE_URL ||
      process.env.APP_URL ||
      process.env.CLOUD_PUBLIC_URL ||
      ''
    )
      .trim()
      .replace(/\/+$/, '');
    if (configured) return configured;
    if (this.lastPublicOrigin) return this.lastPublicOrigin;
    return `http://localhost:${this.port}`;
  }

  private resolvePublicAttachmentUrl(workspaceId: string, relativePath: string): string | null {
    return buildPublicAttachmentUrl({
      baseUrl: this.getPublicOrigin(),
      workspaceId,
      relativePath,
      secret: this.publicFileHmacSecret
    });
  }

  private requestInteractiveToolApproval(req: {
    conversationId: string;
    turnId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    argumentsHash?: string;
    reason: string;
    signal?: AbortSignal;
  }): Promise<boolean> {
    if (req.signal?.aborted) {
      return Promise.resolve(false);
    }
    const convKey = req.conversationId.trim();
    const sessionSet = this.sessionApprovedTools.get(convKey);
    if (sessionSet?.has(req.toolName)) {
      return Promise.resolve(true);
    }
    const approvalId = randomUUID();
    return new Promise<boolean>((resolveApproval) => {
      const cleanup = (approved: boolean) => {
        this.pendingToolApprovals.delete(approvalId);
        clearTimeout(timeoutId);
        req.signal?.removeEventListener('abort', onAbort);
        resolveApproval(approved);
      };
      const onAbort = () => cleanup(false);
      const timeoutId = setTimeout(() => cleanup(false), 120_000);
      req.signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingToolApprovals.set(approvalId, {
        resolve: cleanup,
        argumentsHash: req.argumentsHash,
        conversationId: convKey,
        toolName: req.toolName
      });
      const safeSummary =
        req.toolName === 'create_channel' && typeof req.arguments?.name === 'string'
          ? (() => {
              const chName = req.arguments.name.trim();
              const rawAgents = Array.isArray(req.arguments.agent_names)
                ? req.arguments.agent_names
                    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                    .map((v) => v.trim())
                : [];
              const agentPart = rawAgents.length > 0 ? ` | Agents: ${rawAgents.join(', ')}` : '';
              return `Target channel: ${chName}${agentPart}`;
            })()
          : typeof req.arguments?.repo_url === 'string'
            ? `Target repo: ${req.arguments.repo_url}`
            : typeof req.arguments?.path === 'string'
              ? `Target path: ${req.arguments.path}`
              : typeof req.arguments?.domain === 'string'
                ? `Target domain: ${req.arguments.domain}`
                : typeof req.arguments?.text === 'string' && req.arguments.text.trim()
                  ? `Target button: "${req.arguments.text.trim()}"`
                  : typeof req.arguments?.selector === 'string'
                    ? `Target selector: ${req.arguments.selector}`
                    : '';
      const displayReason = safeSummary ? `${req.reason} (${safeSummary})` : req.reason;
      this.workspaceWsHub.broadcastExtensionEvent({
        type: 'tool:approval_required',
        approvalId,
        conversationId: req.conversationId,
        turnId: req.turnId,
        toolName: req.toolName,
        argumentsHash: req.argumentsHash,
        reason: displayReason
      });
    });
  }

  private getFileManager(): FileManager {
    const scoped = this.tenantStorage.getStore();
    if (scoped) return scoped.fileManager;
    if (!this.fileManager) {
      this.fileManager = new FileManager(this.dataDir, {
        secretRedactor: (text) => (this.vault ? this.vault.redactSecrets(text) : redactSecrets(text))
      });
    }
    return this.fileManager;
  }

  private getActiveDb(): WorkspaceDatabase {
    return this.tenantStorage.getStore()?.db || this.database!;
  }

  private getActiveVault(): VaultManager {
    return this.tenantStorage.getStore()?.vault || this.vault!;
  }

  private getActiveDataDir(): string {
    return this.tenantStorage.getStore()?.workspaceRoot || this.dataDir;
  }

  private getActiveTurnRunner(): BackgroundTurnRunner | null {
    const scoped = this.tenantStorage.getStore();
    if (scoped) {
      let runner = this.tenantTurnRunners.get(scoped.workspaceId);
      if (!runner) {
        runner = this.createTurnRunner(
          () => scoped.db,
          () => scoped.vault,
          scoped.workspaceRoot,
          () => scoped.fileManager,
          scoped.workspaceId,
          scoped.ownerUserId
        );
        this.tenantTurnRunners.set(scoped.workspaceId, runner);
      }
      return runner;
    }
    return this.turnRunner;
  }

  private getActiveWorkspaceId(): string | undefined {
    return this.tenantStorage.getStore()?.workspaceId;
  }

  private authenticateWsUpgrade(req: http.IncomingMessage): { workspaceId: string } | null {
    const tenantCtx = this.resolveTenantContext(req);
    if (tenantCtx) {
      return { workspaceId: tenantCtx.workspaceId };
    }
    try {
      const reqUrl = new URL(req.url || '', 'http://localhost');
      const queryDeviceId = reqUrl.searchParams.get('deviceId')?.trim();
      if (queryDeviceId) {
        const deviceWorkspaceId = this.extensions?.resolveDeviceWorkspaceId?.(queryDeviceId);
        if (deviceWorkspaceId) {
          return { workspaceId: deviceWorkspaceId };
        }
      }
      const ticket = reqUrl.searchParams.get('ticket');
      if (ticket) {
        const identity = this.authManager.consumeWsTicket(ticket);
        if (identity) {
          return { workspaceId: identity.workspaceId || 'default' };
        }
      }
    } catch {
      // Ignore malformed URL
    }
    if (this.isAuthorized(req)) {
      return { workspaceId: 'default' };
    }
    return null;
  }

  private resolveTenantContext(req: http.IncomingMessage): WorkspaceScope | null {
    return this.extensions?.resolveScope?.(req) ?? null;
  }

  private readonly pairingChallengeTenants = new Map<string, ScopeBinding>();
  private readonly ideBrowserAuthSessions = new Map<
    string,
    {
      code: string;
      deviceId: string;
      deviceName: string;
      platform: string;
      status: 'pending' | 'approved';
      createdAt: number;
      expiresAt: number;
      deviceToken?: string;
    }
  >();

  private getDeviceTenantRegistry(): NonNullable<EngineExtensions['bindings']> | null {
    return this.extensions?.bindings ?? null;
  }

  private enforceRole(
    res: http.ServerResponse,
    role: WorkspaceRole,
    allowedRoles: readonly WorkspaceRole[],
    actionLabel: string
  ): boolean {
    return this.extensions?.enforceRole
      ? this.extensions.enforceRole(res, role, allowedRoles, actionLabel)
      : true;
  }

  private resolveRequestWorkspaceRole(req: http.IncomingMessage): WorkspaceRole {
    const extensionRole = this.extensions?.resolveRole?.(req);
    if (extensionRole) {
      return extensionRole;
    }
    const bearerIdentity = this.resolveBearerIdentity(req);
    if (bearerIdentity?.role) {
      return bearerIdentity.role;
    }
    return 'owner';
  }

  private async resolveVisionImage(
    dataUrl: unknown,
    attachmentPath: unknown
  ): Promise<string | undefined> {
    if (typeof dataUrl === 'string' && dataUrl.trim()) {
      return dataUrl.trim();
    }

    if (typeof attachmentPath !== 'string' || !attachmentPath.trim()) {
      return undefined;
    }

    try {
      const cleanPath = attachmentPath.trim().replace(/^\.data\//, '');
      const read = await this.getFileManager().readAttachment(cleanPath);
      if (read?.data && read.data.startsWith('data:image/')) {
        return read.data;
      }
    } catch {
      // Attachment is unreadable; fall back to text-only context.
    }

    return undefined;
  }

  private hydrateMessageAttachments<
    T extends {
      id: string;
      attachmentPath?: string;
      attachments?: Array<{
        id: string;
        name: string;
        originalName: string;
        size: number;
        mimeType: string;
        relativePath?: string;
        createdAt: number;
      }>;
      createdAt?: number;
    }
  >(messages: T[], fileManager: ReturnType<StandaloneServer['getFileManager']>): T[] {
    return messages.map((msg) => {
      if (msg.attachments && msg.attachments.length > 0) {
        return msg;
      }
      const relPath = msg.attachmentPath?.trim();
      if (!relPath) {
        return msg;
      }
      const cleanRel = relPath.replace(/^\.data\//, '');
      const stat = fileManager.statAttachment(cleanRel);
      if (!stat) {
        return msg;
      }
      return {
        ...msg,
        attachments: [
          {
            id: `att-${msg.id}`,
            name: stat.filename,
            originalName: stat.filename,
            size: stat.size,
            mimeType: stat.mimeType,
            relativePath: cleanRel,
            createdAt: msg.createdAt || Date.now()
          }
        ]
      };
    });
  }

  public async start(): Promise<AddressInfo> {
    this.initDatabaseAndVault();

    return new Promise((resolvePromise, reject) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          res.statusCode = err instanceof PayloadTooLargeError ? 413 : 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        });
      });
      this.server.headersTimeout = 15_000;
      this.server.requestTimeout = 300_000;
      this.server.keepAliveTimeout = 10_000;

      this.workspaceWsHub.attachToServer(this.server, {
        authenticateUpgrade: (req) => this.authenticateWsUpgrade(req)
      });

      this.ideBridgeHub.attachToServer(this.server, {
        authenticateUpgrade: (req) => this.authenticateWsUpgrade(req)
      });

      if (this.enableHeadlessBrowser) {
        try {
          HeadlessChromeRemoteManager.getInstance().initWebSocketServer(this.server, {
            authenticateUpgrade: (req) => this.authenticateWsUpgrade(req) !== null
          });
        } catch (e) {
          console.warn('[server] Headless Chrome Remote streamer initialization skipped:', e);
        }
      }

      this.server.listen(this.port, this.host, () => {
        const addr = this.server?.address() as AddressInfo;
        console.log(`[server] Employee Agents production server running on http://${this.host}:${addr.port}`);
        resolvePromise(addr);
      });

      this.server.on('error', reject);
    });
  }

  public getAddress(): AddressInfo {
    if (!this.server) {
      throw new Error('Server is not running');
    }
    return this.server.address() as AddressInfo;
  }

  public async stop(): Promise<void> {
    for (const pending of this.pendingToolApprovals.values()) {
      pending.resolve(false);
    }
    this.pendingToolApprovals.clear();
    if (this.workflowTimer) {
      clearInterval(this.workflowTimer);
      this.workflowTimer = null;
    }
    this.workflowScheduler = null;
    this.ideBridgeHub.close();
    this.workspaceWsHub.close();
    if (this.ossUserStore) {
      try {
        await this.ossUserStore.close();
      } catch {
        // Ignore close errors
      }
      this.ossUserStore = null;
      this.ossUserStoreInitPromise = null;
    }
    return new Promise((resolvePromise) => {
      if (this.executionDb) {
        try {
          this.executionDb.close();
        } catch {
          // Ignore close errors
        }
        this.executionDb = null;
        this.runEngine = null;
      }

      if (this.database) {
        try {
          this.database.close();
        } catch {
          // Ignore close errors
        }
        this.database = null;
      }

      if (this.server) {
        this.server.close(() => {
          this.server = null;
          resolvePromise();
        });
      } else {
        resolvePromise();
      }
    });
  }

  private resolveBearerIdentity(req: http.IncomingMessage): AuthIdentity | null {
    const bearer = extractBearerToken(req.headers.authorization);
    if (!bearer) return null;

    const localIdentity = this.authManager.verifyAccessToken(bearer);
    if (localIdentity) return localIdentity;

    return this.extensions?.verifyBearerToken?.(bearer) ?? null;
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    if (this.resolveBearerIdentity(req)) {
      return true;
    }

    const remote = req.socket.remoteAddress;
    const isLoopback = isLoopbackAddress(remote);
    const lanEnabled = isLanAccessEnabled(process.env);

    // If loopback and LAN not required, allow
    if (isLoopback && !this.apiToken) {
      return true;
    }

    if (this.apiToken) {
      const tokenHeader = req.headers['x-api-token'];
      if (isApiTokenValid(tokenHeader, this.apiToken)) {
        return true;
      }
      // If deployed behind Cloudflare Tunnel with CF-Access or loopback, allow if token not set
      if (isLoopback && !process.env.EMPLOYEE_AGENTS_REQUIRE_AUTH) {
        return true;
      }
      return false;
    }

    // Default: allow loopback or if LAN access enabled
    return isLoopback || lanEnabled || process.env.NODE_ENV === 'production';
  }

  private applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const rawOrigins = process.env.CORS_ALLOWED_ORIGINS?.trim();
    if (rawOrigins) {
      const allowed = parseAllowedOrigins(rawOrigins);
      const headers = resolveCorsHeaders(req.headers.origin, allowed, this.extraCorsHeaders);
      for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
      }
      return;
    }

    // In production, do not emit wildcard CORS when CORS_ALLOWED_ORIGINS is unset.
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Vary', 'Origin');
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    applySecurityHeaders(res);
    this.applyCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = req.url || '/';
    const parsedUrl = new URL(url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (req.headers.host) {
      const forwardedProto =
        typeof req.headers['x-forwarded-proto'] === 'string'
          ? req.headers['x-forwarded-proto'].split(',')[0].trim()
          : '';
      const proto = forwardedProto || (req.headers.host.startsWith('localhost') ? 'http' : 'https');
      this.lastPublicOrigin = `${proto}://${req.headers.host}`;
    }

    // Permanent HMAC-signed public attachment route: GET /files/<workspace-uuid>/<token>/<filename>
    // If the 2nd segment is not a valid HMAC token (e.g., authenticated /files/<ws>/<conv>/<file>),
    // fall through cleanly to the session-authenticated workspace file handler.
    if (req.method === 'GET' && pathname.startsWith('/files/')) {
      const parsedPublic = parsePublicFileRoute(pathname);
      if (
        parsedPublic &&
        verifyPublicAttachmentToken(
          parsedPublic.workspaceId,
          parsedPublic.relativePath,
          parsedPublic.token,
          this.publicFileHmacSecret
        )
      ) {
        let targetRoot = this.dataDir;
        if (parsedPublic.workspaceId !== 'default') {
          const scopedRoot = this.extensions?.resolveWorkspaceRoot?.(parsedPublic.workspaceId);
          if (scopedRoot) {
            targetRoot = scopedRoot;
          }
        }

        const storageAttachmentsRoot = getDataLayoutPaths(targetRoot).attachmentsDir;
        const legacyAttachmentsRoot = path.resolve(targetRoot, 'attachments');
        const relInsideAttachments = parsedPublic.relativePath.replace(/^attachments\//, '');
        const storageBoundary = validatePathBoundary(storageAttachmentsRoot, relInsideAttachments);
        const legacyBoundary = validatePathBoundary(legacyAttachmentsRoot, relInsideAttachments);

        let resolvedFile: string | null = null;
        if (
          storageBoundary.isSafe &&
          fs.existsSync(storageBoundary.resolvedPath) &&
          fs.statSync(storageBoundary.resolvedPath).isFile()
        ) {
          resolvedFile = storageBoundary.resolvedPath;
        } else if (
          legacyBoundary.isSafe &&
          fs.existsSync(legacyBoundary.resolvedPath) &&
          fs.statSync(legacyBoundary.resolvedPath).isFile()
        ) {
          resolvedFile = legacyBoundary.resolvedPath;
        }
        if (!resolvedFile) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify({ error: 'File not found.' }));
          return;
        }

        const ext = path.extname(resolvedFile).toLowerCase();
        const mimeByExt: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.jfif': 'image/jpeg',
          '.webp': 'image/webp',
          '.avif': 'image/avif',
          '.bmp': 'image/bmp',
          '.gif': 'image/gif',
          '.svg': 'image/svg+xml',
          '.pdf': 'application/pdf',
          '.mp4': 'video/mp4',
          '.webm': 'video/webm',
          '.mov': 'video/quicktime',
          '.mp3': 'audio/mpeg',
          '.wav': 'audio/wav',
          '.ogg': 'audio/ogg',
          '.m4a': 'audio/mp4',
          '.glb': 'model/gltf-binary',
          '.txt': 'text/plain; charset=utf-8',
          '.md': 'text/markdown; charset=utf-8',
          '.json': 'application/json; charset=utf-8'
        };
        res.statusCode = 200;
        res.setHeader('Content-Type', mimeByExt[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(resolvedFile).pipe(res);
        return;
      }
    }

    // Public metadata & auth bootstrap routes
    if (pathname === '/api/health' && req.method === 'GET') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'ok', service: 'employee-agents', timestamp: Date.now() }));
      return;
    }

    if (pathname === '/api/meta' && req.method === 'GET') {
      const meta: BackendMetaResponse = {
        edition: this.edition,
        apiVersion: '1.0',
        capabilities: {
          multiUser: Boolean(this.extensionCapabilities.multiUser),
          pairingEnabled: true,
          ownerConfigured: this.authManager.isOwnerConfigured(),
          ...this.extensionCapabilities
        }
      };
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(meta));
      return;
    }

    if (this.isOssAdminEnabled() && pathname.startsWith('/api/oss-admin')) {
      const handled = await handleOssAdminApiRequest({
        req,
        res,
        parsedUrl,
        getStore: (incomingReq) =>
          this.extensions?.resolveAdminStore
            ? this.extensions.resolveAdminStore(incomingReq)
            : this.getOssUserStore(),
        resolveExternalAdminIdentity: this.extensions?.resolveExternalAdminIdentity,
        resolvePlatformGateways: this.extensions?.resolvePlatformGateways,
        externalUserDirectory: this.extensions?.externalUserDirectory,
        syncGatewayToWorkspace: async (event, incomingReq) => {
          const scope = this.extensions?.resolveScope?.(incomingReq);
          const targetVault = scope?.vault || this.getActiveVault();
          if (event.op === 'delete') {
            targetVault.deleteAIGateway(event.gateway.id);
            return;
          }
          const syncedBaseUrl =
            event.gateway.provider === 'employee-agents'
              ? 'platform://employee-agents'
              : event.gateway.base_url;
          const saveRes = targetVault.saveAIGateway({
            id: event.gateway.id,
            name: event.gateway.name,
            provider: event.gateway.provider as AIGatewayProvider,
            baseUrl: syncedBaseUrl,
            model: event.gateway.model,
            rawApiKey: event.rawApiKey || undefined,
            isDefault: event.gateway.is_default === 1
          });
          if (!saveRes.success) {
            console.error(
              `[oss-admin] Failed to sync gateway ${event.gateway.id} to workspace vault: ${saveRes.error || 'unknown error'}`
            );
            throw new Error(saveRes.error || 'Failed to sync gateway to workspace vault.');
          }
          targetVault.setAIGatewayDisabled(event.gateway.id, event.gateway.status === 0);
          if (event.gateway.is_default === 1) {
            targetVault.setDefaultAIGateway(event.gateway.id);
          }
          this.workspaceWsHub.broadcastUpdate('gateway:updated', scope?.workspaceId);
        }
      });
      if (handled) return;
    }

    if (this.handleExtensionRequest) {
      const handled = await this.handleExtensionRequest(req, res, pathname);
      if (handled) return;
    }

    if (pathname === '/api/auth/setup' && req.method === 'POST') {
      try {
        const body = await this.readJsonBody<{ password?: string }>(req);
        const tokens = this.authManager.setupOwner(body.password || '');
        res.statusCode = 201;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(tokens));
      } catch (err: any) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err?.message || 'Setup failed.' }));
      }
      return;
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const rate = this.authRateLimiter.consume(this.getClientIp(req));
      if (!rate.allowed) {
        res.statusCode = 429;
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Too many login attempts. Please try again later.' }));
        return;
      }
      try {
        const body = await this.readJsonBody<{ password?: string }>(req);
        const tokens = this.authManager.loginWithPassword(body.password || '');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(tokens));
      } catch (err: any) {
        res.statusCode = err instanceof PayloadTooLargeError ? 413 : 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err?.message || 'Login failed.' }));
      }
      return;
    }

    if (pathname === '/api/auth/refresh' && req.method === 'POST') {
      try {
        const body = await this.readJsonBody<{ refreshToken?: string }>(req);
        const tokens = this.authManager.refreshAccessToken(body.refreshToken || '');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(tokens));
      } catch (err: any) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err?.message || 'Refresh failed.' }));
      }
      return;
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const body = await this.readJsonBody<{ refreshToken?: string }>(req).catch(() => ({} as { refreshToken?: string }));
      if (body.refreshToken) {
        this.authManager.logout(body.refreshToken);
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Public IDE Browser Device-Auth: start session & poll status
    if (pathname === '/api/ide/auth/start' && req.method === 'POST') {
      try {
        const now = Date.now();
        for (const [k, s] of this.ideBrowserAuthSessions.entries()) {
          if (s.expiresAt <= now) this.ideBrowserAuthSessions.delete(k);
        }
        const body = await this.readJsonBody<{
          deviceId?: string;
          deviceName?: string;
          platform?: string;
        }>(req);
        const deviceId =
          typeof body?.deviceId === 'string' && body.deviceId.trim()
            ? body.deviceId.trim()
            : `ide_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const deviceName =
          typeof body?.deviceName === 'string' && body.deviceName.trim()
            ? body.deviceName.trim()
            : 'IDE Extension';
        const platform =
          typeof body?.platform === 'string' && body.platform.trim()
            ? body.platform.trim()
            : 'vscode';
        const code = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
        const expiresAt = now + 5 * 60_000;
        this.ideBrowserAuthSessions.set(code, {
          code,
          deviceId,
          deviceName,
          platform,
          status: 'pending',
          createdAt: now,
          expiresAt
        });

        const publicEnvUrl =
          process.env.PUBLIC_URL ||
          process.env.SERVER_URL ||
          process.env.EMPLOYEE_AGENTS_PUBLIC_URL;
        const hostIp = detectLocalNetworkHost(
          os.networkInterfaces() as Record<
            string,
            Array<{ address: string; family: string; internal: boolean }>
          >
        );
        let boundPort = this.port;
        try {
          boundPort = this.getAddress().port;
        } catch {
          boundPort = this.port;
        }
        const serverUrl = resolvePairingRequestServerUrl({
          publicEnvUrl,
          headers: req.headers,
          isEncrypted: Boolean((req.socket as any)?.encrypted),
          fallbackHostIp: hostIp,
          fallbackPort: boundPort
        });

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            code,
            deviceId,
            authUrl: `${serverUrl.replace(/\/+$/, '')}/ide-connect?code=${encodeURIComponent(code)}`,
            expiresInSeconds: 300
          })
        );
      } catch (err) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (pathname === '/api/ide/auth/poll' && req.method === 'GET') {
      const code = (parsedUrl.searchParams.get('code') || '').trim();
      const session = code ? this.ideBrowserAuthSessions.get(code) : undefined;
      res.setHeader('Content-Type', 'application/json');
      if (!session || session.expiresAt <= Date.now()) {
        if (code) this.ideBrowserAuthSessions.delete(code);
        res.statusCode = 200;
        res.end(JSON.stringify({ status: 'expired' }));
        return;
      }
      if (session.status === 'approved' && session.deviceToken) {
        this.ideBrowserAuthSessions.delete(code);
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            status: 'approved',
            deviceId: session.deviceId,
            deviceToken: session.deviceToken,
            serverName: 'Employee Agents Server',
            pairedAt: Date.now()
          })
        );
        return;
      }
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          status: 'pending',
          deviceName: session.deviceName,
          platform: session.platform
        })
      );
      return;
    }

    // API & Workspace File Routing
    if (pathname.startsWith('/api') || pathname.startsWith('/files/')) {
      const tenantCtx = this.resolveTenantContext(req);
      if (!tenantCtx && !this.isAuthorized(req)) {
        if (pathname.startsWith('/files/')) {
          this.sendFileErrorResponse(req, res, 401, 'Sign in required', 'Sign in to your Employee Agents workspace to view this file.', pathname);
          return;
        }
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Unauthorized: valid API token required.' }));
        return;
      }

      if (pathname === '/api/auth/ws-ticket' && req.method === 'POST') {
        const identity = this.resolveBearerIdentity(req) || {
          userId: 'owner-local',
          role: 'owner' as const,
          workspaceId: tenantCtx?.workspaceId || 'default',
          issuer: 'local-api-token'
        };
        const ticket = this.authManager.issueWsTicket(identity);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(ticket));
        return;
      }

      await this.tenantStorage.run(tenantCtx, () =>
        this.handleApiRequest(req, res, pathname, parsedUrl)
      );
      return;
    }

    // Static Asset Delivery & SPA Fallback
    this.serveStatic(req, res, pathname);
  }

  private async readJsonBody<T = any>(req: http.IncomingMessage): Promise<T> {
    return readJsonWithLimit<T>(req, 10 * 1024 * 1024);
  }

  private getClientIp(req: http.IncomingMessage): string {
    return this.customResolveClientIp ? this.customResolveClientIp(req) : extractClientIp(req);
  }

  private async handleApiRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    parsedUrl: URL
  ): Promise<void> {
    const db = this.getActiveDb();
    const vault = this.getActiveVault();

    // Device revocation and heartbeat guard
    const deviceIdHeader = req.headers['x-device-id'];
    if (typeof deviceIdHeader === 'string' && deviceIdHeader.trim()) {
      const deviceId = deviceIdHeader.trim();
      const device = db.getPairedDevice(deviceId);
      if (!device && !isPairingEndpoint(pathname)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(UNKNOWN_DEVICE_ERROR));
        return;
      }
      if (device && device.isRevoked === 1) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            error: 'device_revoked',
            message: 'This device has been disconnected by the server administrator.'
          })
        );
        return;
      }
      if (device) {
        const clientIp = this.getClientIp(req);
        db.updateDeviceHeartbeat(deviceId, clientIp);
      }
    }

    // 0-session. /api/mobile/session (GET) - mobile client credential check.
    // Reaching this point means the guard above accepted the device id.
    if (pathname === '/api/mobile/session' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      if (typeof deviceIdHeader !== 'string' || !deviceIdHeader.trim()) {
        res.statusCode = 401;
        res.end(JSON.stringify(UNKNOWN_DEVICE_ERROR));
        return;
      }
      res.end(JSON.stringify({ status: 'active', deviceId: deviceIdHeader.trim() }));
      return;
    }

    // 0. /api/device/pairing-info (GET)
    if (pathname === '/api/device/pairing-info' && req.method === 'GET') {
      try {
        const publicEnvUrl =
          process.env.PUBLIC_URL ||
          process.env.SERVER_URL ||
          process.env.EMPLOYEE_AGENTS_PUBLIC_URL;

        const hostIp = detectLocalNetworkHost(
          os.networkInterfaces() as Record<
            string,
            Array<{ address: string; family: string; internal: boolean }>
          >
        );
        let boundPort = this.port;
        try {
          boundPort = this.getAddress().port;
        } catch {
          boundPort = this.port;
        }
        const serverUrl = resolvePairingRequestServerUrl({
          publicEnvUrl,
          headers: req.headers,
          isEncrypted: Boolean((req.socket as any)?.encrypted),
          fallbackHostIp: hostIp,
          fallbackPort: boundPort
        });

        const pinCode = generatePairingPin();
        const token = createSignedPairingToken(Date.now() + 600000);
        const payload = createPairingPayload(serverUrl, token, 'Employee Agents Workspace', 600, pinCode);
        registerPairingChallenge(this.activePairingChallenges, {
          token,
          pinCode,
          expiresAt: payload.expiresAt
        });
        const activeTenant = this.tenantStorage.getStore();
        if (activeTenant?.ownerUserId && activeTenant?.workspaceId) {
          const binding: ScopeBinding = {
            ownerUserId: activeTenant.ownerUserId,
            workspaceId: activeTenant.workspaceId
          };
          this.pairingChallengeTenants.set(token, binding);
          this.pairingChallengeTenants.set(normalizePairingPin(pinCode), binding);
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e) }));
      }
      return;
    }

    // 0a-2. /api/mobile/pair (POST - Inverted WhatsApp Pairing)
    if (pathname === '/api/mobile/pair' && req.method === 'POST') {
      try {
        const data = await this.readJsonBody(req);
        const challengeToken = typeof data.challengeToken === 'string' ? data.challengeToken.trim() : '';
        const pinCode = normalizePairingPin(typeof data.pinCode === 'string' ? data.pinCode : '');
        const deviceName = typeof data.deviceName === 'string' && data.deviceName.trim() ? data.deviceName.trim() : 'Mobile Companion';
        const platform = typeof data.platform === 'string' ? data.platform : 'android';
        const clientIp = this.getClientIp(req);

        const reviewPairingTenant =
          !challengeToken && pinCode && this.extensions?.resolvePairingBinding
            ? this.extensions.resolvePairingBinding(pinCode)
            : null;

        const isValid =
          Boolean(reviewPairingTenant) ||
          consumePairingChallenge(this.activePairingChallenges, {
            pinCode,
            challengeToken,
            clientIp
          });

        if (!isValid) {
          console.warn('[pairing] rejected pairing attempt', {
            clientIp,
            pinProvided: Boolean(pinCode),
            pinShape: pinCode ? (isValidPairingPinShape(pinCode) ? 'canonical' : 'nonstandard') : 'none',
            tokenProvided: Boolean(challengeToken),
            activeChallenges: this.activePairingChallenges.size
          });
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              error: 'invalid_or_expired_pairing_code',
              message: 'The pairing code or QR code has expired. Generate a new one from Settings > Linked Devices on the web.'
            })
          );
          return;
        }

        const deviceId =
          typeof data.deviceId === 'string' && data.deviceId.trim()
            ? data.deviceId.trim()
            : `dev_mobile_${Date.now()}`;
        const deviceToken = `oe_tok_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;

        let pairedTenantBinding: ScopeBinding | null = reviewPairingTenant;
        if (!pairedTenantBinding) {
          pairedTenantBinding =
            (challengeToken ? this.pairingChallengeTenants.get(challengeToken) : undefined) ||
            (pinCode ? this.pairingChallengeTenants.get(pinCode) : undefined) ||
            null;
          if (challengeToken) this.pairingChallengeTenants.delete(challengeToken);
          if (pinCode) this.pairingChallengeTenants.delete(pinCode);
        }

        const targetDb =
          pairedTenantBinding && this.extensions?.scopes
            ? this.extensions.scopes.getWorkspaceRuntime(
                pairedTenantBinding.ownerUserId,
                pairedTenantBinding.workspaceId
              ).db
            : db;

        targetDb.registerPairedDevice({
          id: deviceId,
          deviceName,
          platform,
          clientType: 'mobile_app',
          ipAddress: clientIp
        });

        if (pairedTenantBinding) {
          this.getDeviceTenantRegistry()?.bindDevice(deviceId, pairedTenantBinding);
        }

        if (typeof data.pushToken === 'string' && data.pushToken.trim()) {
          globalLiveActivityManager.registerPushToken(deviceId, data.pushToken.trim(), platform as any);
        }

        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: true,
            deviceId,
            deviceToken,
            serverName: 'Employee Agents Server',
            pairedAt: Date.now()
          })
        );
      } catch (e) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(e) }));
      }
      return;
    }

    // 0a-2b. /api/mobile/push-token (POST - Register or refresh mobile Expo Push Token)
    if (pathname === '/api/mobile/push-token' && req.method === 'POST') {
      try {
        const data = await this.readJsonBody(req);
        const headerDeviceId =
          typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
        const deviceId =
          (typeof data.deviceId === 'string' && data.deviceId.trim()) || headerDeviceId;
        const token =
          (typeof data.token === 'string' && data.token.trim()) ||
          (typeof data.pushToken === 'string' && data.pushToken.trim()) ||
          '';
        const platform =
          data.platform === 'ios' || data.platform === 'android' ? data.platform : 'ios';
        if (!deviceId || !token) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'deviceId and token are required.' }));
          return;
        }
        globalLiveActivityManager.registerPushToken(deviceId, token, platform);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, deviceId, platform }));
      } catch (e) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(e) }));
      }
      return;
    }

    // 0b. /api/device/register (POST)
    if (pathname === '/api/device/register' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'register paired devices')) {
        return;
      }
      try {
        const data = await this.readJsonBody(req);
        const deviceId = typeof data.deviceId === 'string' && data.deviceId.trim() ? data.deviceId.trim() : '';
        if (!deviceId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'deviceId is required' }));
          return;
        }
        const deviceName = typeof data.deviceName === 'string' && data.deviceName.trim() ? data.deviceName.trim() : 'Unknown Device';
        const platform = typeof data.platform === 'string' ? data.platform : 'mobile';
        const clientType = typeof data.clientType === 'string' ? data.clientType : 'mobile_app';
        const clientIp = this.getClientIp(req);

        db.registerPairedDevice({
          id: deviceId,
          deviceName,
          platform,
          clientType,
          ipAddress: clientIp
        });

        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, deviceId }));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e) }));
      }
      return;
    }

    // 0c. /api/device/list (GET)
    if (pathname === '/api/device/list' && req.method === 'GET') {
      try {
        const devices = db.getPairedDevices().map((d) => ({
          ...d,
          isOnline: d.isRevoked === 0 && Date.now() - d.lastActiveAt < 45000
        }));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ devices }));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e) }));
      }
      return;
    }

    // 0d. /api/device/rename (POST)
    if (pathname === '/api/device/rename' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'rename paired devices')) {
        return;
      }
      try {
        const data = await this.readJsonBody(req);
        const deviceId = typeof data.deviceId === 'string' ? data.deviceId.trim() : '';
        const name = typeof data.name === 'string' ? data.name.trim() : '';
        if (!deviceId || !name) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'deviceId and name are required' }));
          return;
        }
        const updated = db.renamePairedDevice(deviceId, name);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: updated, deviceName: name }));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e) }));
      }
      return;
    }

    // 0e. /api/device/revoke (POST)
    if (pathname === '/api/device/revoke' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'revoke paired devices')) {
        return;
      }
      try {
        const data = await this.readJsonBody(req);
        const deviceId = typeof data.deviceId === 'string' ? data.deviceId.trim() : '';
        if (!deviceId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'deviceId is required' }));
          return;
        }
        const revoked = db.revokePairedDevice(deviceId);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: revoked }));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e) }));
      }
      return;
    }

    // 1. /api/workspace (GET - Lightweight sidebar bootstrap with latest 1 message preview per conversation)
    if (pathname === '/api/workspace' && req.method === 'GET') {
      const channels = db.getAllChannels();
      const agents = db.getAllAgents();
      const activeState = db.getActiveConversation();
      const SIDEBAR_PREVIEW_LIMIT = 1;

      const lastMessageByConversation: Record<string, SidebarLastMessagePreview> = {};
      const messagePaginationByConversation: Record<string, { hasMore: boolean; totalCount: number }> = {};

      for (const c of channels) {
        const page = db.getMessagesPaginated(c.id, { limit: SIDEBAR_PREVIEW_LIMIT });
        const preview = toSidebarLastMessagePreview(page.messages[page.messages.length - 1]);
        if (preview) lastMessageByConversation[c.id] = preview;
        messagePaginationByConversation[c.id] = { hasMore: page.hasMore, totalCount: page.totalCount };
      }
      for (const a of agents) {
        const page = db.getMessagesPaginated(a.id, { limit: SIDEBAR_PREVIEW_LIMIT });
        const preview = toSidebarLastMessagePreview(page.messages[page.messages.length - 1]);
        if (preview) lastMessageByConversation[a.id] = preview;
        messagePaginationByConversation[a.id] = { hasMore: page.hasMore, totalCount: page.totalCount };
      }
      const activeRunner = this.getActiveTurnRunner();
      const generatingConversations = activeRunner ? activeRunner.getGeneratingMap() : {};
      const thinkingByConversation = activeRunner ? activeRunner.getActiveThinkingMap() : {};
      const activeThinkingListByConversation = activeRunner ? activeRunner.getActiveThinkingListMap() : {};
      const assignsByConversation = activeRunner ? activeRunner.getActiveAssignsMap() : {};
      const queuedMessagesByConversation = activeRunner ? activeRunner.getQueuedMessagesMap() : {};
      const pinnedConversationIds = db.getPinnedConversationIds();

      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          channels,
          agents,
          lastMessageByConversation,
          messagePaginationByConversation,
          activeConversationId: activeState.activeConversationId,
          activeConversationType: activeState.activeConversationType,
          generatingConversations,
          thinkingByConversation,
          activeThinkingListByConversation,
          assignsByConversation,
          queuedMessagesByConversation,
          pinnedConversationIds
        })
      );
      return;
    }

    // 1y-2. /api/conversations/:id/pin (PUT - Persist pinned agent/channel IDs in SQLite)
    const convPinMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/pin$/);
    if (convPinMatch && req.method === 'PUT') {
      try {
        const conversationId = decodeURIComponent(convPinMatch[1]).trim();
        const data = await this.readJsonBody<{ pinned?: boolean }>(req);
        const pinnedConversationIds = db.setConversationPinned(
          conversationId,
          Boolean(data?.pinned)
        );
        const wsId = this.tenantStorage.getStore()?.workspaceId || 'default';
        this.workspaceWsHub.broadcastExtensionEvent(
          {
            type: 'workspace:changed',
            data: { reason: 'conversation:pin', conversationId, pinnedConversationIds }
          },
          wsId
        );
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, pinnedConversationIds }));
      } catch (err: unknown) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    // 1z. /api/conversations/:id/messages (GET - Paginated lazy-load message history)
    const convMessagesMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (convMessagesMatch && req.method === 'GET') {
      const conversationId = decodeURIComponent(convMessagesMatch[1]).trim();
      const queryParams = new URL(req.url || '/', 'http://localhost').searchParams;
      const limitParam = Number(queryParams.get('limit') || '50');
      const beforeParam = queryParams.get('before');
      const beforeCreatedAt =
        beforeParam !== null && beforeParam.trim() !== '' && Number.isFinite(Number(beforeParam))
          ? Number(beforeParam)
          : undefined;
      const fileManager = this.getFileManager();
      const page = db.getMessagesPaginated(conversationId, {
        limit: Number.isFinite(limitParam) ? limitParam : 50,
        beforeCreatedAt
      });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          conversationId,
          messages: this.hydrateMessageAttachments(page.messages, fileManager),
          hasMore: page.hasMore,
          totalCount: page.totalCount
        })
      );
      return;
    }

    // 1a. /api/agents (POST) - fast single-agent persistence
    if (pathname === '/api/agents' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'create or update employees')) {
        return;
      }
      try {
        const a = await this.readJsonBody(req);
        if (!a?.id || !a?.name) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Missing agent id or name.' }));
          return;
        }
        const existing = db.getAgentById(a.id);
        if (existing) {
          (db as any).db
            .prepare('UPDATE agents SET name = ?, model = ?, system_prompt = ? WHERE id = ?')
            .run(a.name, a.model || 'gpt-6.1-sol', a.systemPrompt || null, a.id);
          syncAgentInstructionsMarkdown(
            {
              agentId: a.id,
              name: a.name,
              model: a.model || 'gpt-6.1-sol',
              systemPrompt: a.systemPrompt || ''
            },
            this.getActiveDataDir()
          );
        } else {
          db.createAgent({
            id: a.id,
            name: a.name,
            model: a.model || 'gpt-6.1-sol',
            systemPrompt: a.systemPrompt || ''
          });
          ensureAgentInstructionsMarkdown(
            {
              agentId: a.id,
              name: a.name,
              model: a.model || 'gpt-6.1-sol',
              systemPrompt: a.systemPrompt || ''
            },
            this.getActiveDataDir()
          );
        }
        this.workspaceWsHub.broadcastUpdate('agent:created', this.getActiveWorkspaceId());
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, id: a.id }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }


    // 1a-del. /api/agents/:id (DELETE) - layoff/remove single agent
    if (pathname.startsWith('/api/agents/') && req.method === 'DELETE') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'layoff employees')) {
        return;
      }
      try {
        const agentId = decodeURIComponent(pathname.slice('/api/agents/'.length)).trim();
        if (!agentId) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Missing agent id.' }));
          return;
        }
        const deleted = db.deleteAgent(agentId);
        if (!deleted) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Agent not found.' }));
          return;
        }
        try {
          deleteAgentStateDirectory(agentId, this.getActiveDataDir());
        } catch {
          // Best-effort cleanup of per-agent folder on disk
        }
        this.workspaceWsHub.broadcastUpdate('agent:deleted', this.getActiveWorkspaceId());
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, id: agentId }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    // 1a-ch-del. /api/channels/:id (DELETE) - remove channel and its state directory
    if (pathname.startsWith('/api/channels/') && req.method === 'DELETE') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'delete channels')) {
        return;
      }
      try {
        const channelId = decodeURIComponent(pathname.slice('/api/channels/'.length)).trim();
        if (!channelId) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Missing channel id.' }));
          return;
        }
        const deleted = db.deleteChannel(channelId);
        if (!deleted) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Channel not found.' }));
          return;
        }
        try {
          deleteChannelStateDirectory(channelId, this.getActiveDataDir());
        } catch {
          // Best-effort cleanup of per-channel folder on disk
        }
        this.workspaceWsHub.broadcastUpdate('channel:deleted', this.getActiveWorkspaceId());
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, id: channelId }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }


    // 1b. /api/workspace/active (POST)
    if (pathname === '/api/workspace/active' && req.method === 'POST') {
      try {
        const data = await this.readJsonBody(req);
        const convId =
          typeof data.activeConversationId === 'string'
            ? data.activeConversationId
            : typeof data.conversationId === 'string'
            ? data.conversationId
            : '';
        const convType = data.activeConversationType || data.conversationType || 'channel';
        db.setActiveConversation(convId, convType);

        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
      } catch (err: unknown) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    // 1b2. /api/preferences/chat (GET/PUT - Workspace-scoped chat preferences in SQLite)
    if (pathname === '/api/preferences/chat' && req.method === 'GET') {
      const raw = db.getWorkspaceState('chat.sendOnEnter');
      const sendOnEnter = raw === 'false' ? false : true;
      const rawMode = db.getWorkspaceState('chat.approvalMode');
      const approvalMode: 'ask' | 'full' = rawMode === 'full' ? 'full' : 'ask';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ sendOnEnter, approvalMode }));
      return;
    }

    if (pathname === '/api/preferences/chat' && req.method === 'PUT') {
      if (
        !this.enforceRole(
          res,
          this.resolveRequestWorkspaceRole(req),
          ['owner', 'admin', 'member'],
          'update chat preferences'
        )
      ) {
        return;
      }
      try {
        const data = await this.readJsonBody(req);
        if (typeof data?.sendOnEnter === 'boolean') {
          db.setWorkspaceState('chat.sendOnEnter', data.sendOnEnter ? 'true' : 'false');
        }
        if (data?.approvalMode === 'ask' || data?.approvalMode === 'full') {
          db.setWorkspaceState('chat.approvalMode', data.approvalMode);
          const wsId = this.tenantStorage.getStore()?.workspaceId || 'default';
          this.ideBridgeHub.syncApprovalMode(wsId, data.approvalMode);
          this.workspaceWsHub.broadcastExtensionEvent(
            {
              type: 'preferences:approval_mode_updated',
              data: { approvalMode: data.approvalMode }
            },
            wsId
          );
        }
        const sendOnEnter = db.getWorkspaceState('chat.sendOnEnter') === 'false' ? false : true;
        const approvalMode: 'ask' | 'full' =
          db.getWorkspaceState('chat.approvalMode') === 'full' ? 'full' : 'ask';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, sendOnEnter, approvalMode }));
      } catch (err: unknown) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    // 1b2-agent. /api/agents/:id/approval-mode (GET/PUT - Per-agent permission mode in SQLite)
    const agentApprovalMatch = pathname.match(/^\/api\/agents\/([^/]+)\/approval-mode$/);
    if (agentApprovalMatch && req.method === 'GET') {
      const targetAgentId = decodeURIComponent(agentApprovalMatch[1]).trim();
      const rawAgentMode = db.getWorkspaceState(`agent.approvalMode.${targetAgentId}`);
      const rawGlobalMode = db.getWorkspaceState('chat.approvalMode');
      const approvalMode: 'ask' | 'full' =
        rawAgentMode === 'full' || rawAgentMode === 'ask'
          ? rawAgentMode
          : rawGlobalMode === 'full'
            ? 'full'
            : 'ask';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ agentId: targetAgentId, approvalMode }));
      return;
    }

    if (agentApprovalMatch && req.method === 'PUT') {
      if (
        !this.enforceRole(
          res,
          this.resolveRequestWorkspaceRole(req),
          ['owner', 'admin', 'member'],
          'update agent permission mode'
        )
      ) {
        return;
      }
      try {
        const targetAgentId = decodeURIComponent(agentApprovalMatch[1]).trim();
        const data = await this.readJsonBody(req);
        const approvalMode: 'ask' | 'full' = data?.approvalMode === 'full' ? 'full' : 'ask';
        db.setWorkspaceState(`agent.approvalMode.${targetAgentId}`, approvalMode);
        const wsId = this.tenantStorage.getStore()?.workspaceId || 'default';
        this.ideBridgeHub.syncApprovalMode(wsId, approvalMode);
        this.workspaceWsHub.broadcastExtensionEvent(
          {
            type: 'preferences:approval_mode_updated',
            data: { approvalMode, agentId: targetAgentId }
          },
          wsId
        );
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, agentId: targetAgentId, approvalMode }));
      } catch (err: unknown) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    // 1b3. /api/preferences/onboarding (GET/PUT - Workspace-scoped onboarding completion in SQLite)
    if (pathname === '/api/preferences/onboarding' && req.method === 'GET') {
      const raw = db.getWorkspaceState('workspace.onboardingDone');
      const completed = raw === '1' || raw === 'true';
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ completed }));
      return;
    }

    if (pathname === '/api/preferences/onboarding' && req.method === 'PUT') {
      if (
        !this.enforceRole(
          res,
          this.resolveRequestWorkspaceRole(req),
          ['owner', 'admin', 'member'],
          'update onboarding preferences'
        )
      ) {
        return;
      }
      try {
        const data = await this.readJsonBody(req);
        const completed = data?.completed !== false;
        db.setWorkspaceState('workspace.onboardingDone', completed ? '1' : '0');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, completed }));
      } catch (err: unknown) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    // 1c. /api/chat/send (POST - Decoupled Background Turn Runner, Async 202 Accepted)
    if (pathname === '/api/chat/send' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin', 'member'], 'send chat messages')) {
        return;
      }
      try {
        const intent = await this.readJsonBody(req);
        const activeRunner = this.getActiveTurnRunner();
        if (!activeRunner) {
          throw new Error('Background turn runner is not initialized');
        }
        const rawConvId = typeof intent?.conversationId === 'string' ? intent.conversationId.trim() : '';
        const rawContent = typeof intent?.content === 'string' ? intent.content.trim() : '';
        if (!rawConvId || (!rawContent && !intent?.attachmentPath && !intent?.dataUrl)) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Invalid conversationId or empty message content.' }));
          return;
        }
        // Synchronously persist user message before returning 202 Accepted so instant page reloads never lose it
        if (!intent?.skipUserMessagePersist) {
          const normConvId = rawConvId.toLowerCase();
          const convType: 'agent' | 'channel' =
            intent?.conversationType === 'agent' || intent?.conversationType === 'channel'
              ? intent.conversationType
              : db.getAgentById(normConvId)
                ? 'agent'
                : 'channel';
          db.setActiveConversation(normConvId, convType);
          const clientMsgId =
            typeof intent?.messageId === 'string' && isValidUuid(intent.messageId)
              ? intent.messageId.trim().toLowerCase()
              : undefined;
          const reqId =
            typeof intent?.requestId === 'string' && isValidUuid(intent.requestId)
              ? intent.requestId.trim().toLowerCase()
              : clientMsgId;
          const existingById = clientMsgId ? db.getMessageById(normConvId, clientMsgId) : null;
          const existingByReq = reqId ? db.getMessagesByRequestId(normConvId, reqId) : [];
          if (!existingById && !existingByReq.some((m) => m.senderType === 'user')) {
            db.addMessage(
              normConvId,
              rawContent,
              'user',
              typeof intent?.senderName === 'string' && intent.senderName.trim() ? intent.senderName.trim() : 'You',
              typeof intent?.senderId === 'string' && intent.senderId.trim() ? intent.senderId.trim() : LOCAL_USER_SENDER_UUID,
              intent?.replyTo,
              reqId,
              typeof intent?.attachmentPath === 'string' ? intent.attachmentPath.trim() : undefined,
              clientMsgId
            );
          }
        }
        const queuePreview = activeRunner.willQueueMessage(intent);
        const clientIp = this.getClientIp(req);
        const actorRole = this.resolveRequestWorkspaceRole(req);
        // Dispatch turn asynchronously so reverse proxies (Cloudflare 100s timeout) never 524
        void activeRunner.executeTurn({ ...intent, clientIp, actorRole }).catch((err) => {
          console.error('[SERVER] Async chat turn failed:', err);
        });
        res.statusCode = 202;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: true,
            accepted: true,
            queued: queuePreview.queued,
            ...(queuePreview.targetAgentId ? { queuedAgentId: queuePreview.targetAgentId } : {}),
            ...(queuePreview.targetAgentName ? { queuedAgentName: queuePreview.targetAgentName } : {})
          })
        );
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    // 1d. /api/chat/cancel (POST - Abort active background turn, optionally scoped by agentId/turnId/clearQueue)
    if (pathname === '/api/chat/cancel' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin', 'member'], 'cancel active turns')) {
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
        if (!conversationId) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'conversationId is required.' }));
          return;
        }
        const agentId = typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
        const turnId = typeof body?.turnId === 'string' && body.turnId.trim() ? body.turnId.trim() : undefined;
        const clearQueue = typeof body?.clearQueue === 'boolean' ? body.clearQueue : undefined;
        const activeRunner = this.getActiveTurnRunner();
        const cancelled = activeRunner
          ? activeRunner.cancelTurn(
              conversationId,
              agentId || turnId || clearQueue !== undefined ? { agentId, turnId, clearQueue } : undefined
            )
          : false;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, cancelled }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    // 1d-2. /api/chat/cancel-queued (POST - Remove an individual queued message before it executes)
    if (pathname === '/api/chat/cancel-queued' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin', 'member'], 'cancel queued messages')) {
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
        const messageId = typeof body?.messageId === 'string' ? body.messageId.trim() : '';
        if (!conversationId || !messageId) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'conversationId and messageId are required.' }));
          return;
        }
        const activeRunner = this.getActiveTurnRunner();
        const cancelled = activeRunner ? activeRunner.cancelQueuedMessage(conversationId, messageId) : false;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, cancelled }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    // 1e. /api/chat/approve-tool & /api/tools/approve (POST - Resolve pending interactive tool approval)
    if (
      (pathname === '/api/chat/approve-tool' || pathname === '/api/tools/approve') &&
      req.method === 'POST'
    ) {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin', 'member'], 'approve pending tool calls')) {
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const approvalId = typeof body?.approvalId === 'string' ? body.approvalId.trim() : '';
        if (!approvalId) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'approvalId is required.' }));
          return;
        }
        const pending = this.pendingToolApprovals.get(approvalId);
        if (!pending) {
          const approved = Boolean(body?.approved);
          if (this.ideBridgeHub.resolveApproval(approvalId, approved)) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, approvalId, approved }));
            return;
          }
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Pending tool approval not found.' }));
          return;
        }
        const providedHash =
          typeof body?.argumentsHash === 'string' ? body.argumentsHash.trim() : undefined;
        if (!verifyApprovalBinding(pending.argumentsHash, providedHash)) {
          res.statusCode = 409;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: 'Approval argumentsHash mismatch.'
            })
          );
          return;
        }
        const approved = Boolean(body?.approved);
        const allowForSession = Boolean(body?.allowForSession);
        if (approved && allowForSession && pending.conversationId && pending.toolName) {
          let allowedSet = this.sessionApprovedTools.get(pending.conversationId);
          if (!allowedSet) {
            allowedSet = new Set<string>();
            this.sessionApprovedTools.set(pending.conversationId, allowedSet);
          }
          allowedSet.add(pending.toolName);
        }
        pending.resolve(approved);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, approvalId, approved, allowForSession }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    // 1e-2. /api/ide/auth/approve (POST - Approve pending IDE Browser Device-Auth from logged-in web session)
    if (pathname === '/api/ide/auth/approve' && req.method === 'POST') {
      try {
        const body = await this.readJsonBody<{ code?: string }>(req);
        const code = typeof body?.code === 'string' ? body.code.trim() : '';
        const session = code ? this.ideBrowserAuthSessions.get(code) : undefined;
        if (!session || session.expiresAt <= Date.now()) {
          if (code) this.ideBrowserAuthSessions.delete(code);
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              ok: false,
              error: 'Authorization session not found or expired. Click "Sign in with Browser" again in your IDE.'
            })
          );
          return;
        }

        const activeTenant = this.tenantStorage.getStore();
        const clientIp = this.getClientIp(req);
        const targetDb =
          activeTenant?.ownerUserId && activeTenant?.workspaceId && this.extensions?.scopes
            ? this.extensions.scopes.getWorkspaceRuntime(activeTenant.ownerUserId, activeTenant.workspaceId).db
            : db;

        targetDb.registerPairedDevice({
          id: session.deviceId,
          deviceName: session.deviceName,
          platform: session.platform,
          clientType: 'ide-extension',
          ipAddress: clientIp
        });

        if (activeTenant?.ownerUserId && activeTenant?.workspaceId) {
          this.getDeviceTenantRegistry()?.bindDevice(session.deviceId, {
            ownerUserId: activeTenant.ownerUserId,
            workspaceId: activeTenant.workspaceId
          });
        }

        session.deviceToken = `oe_tok_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
        session.status = 'approved';

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            deviceId: session.deviceId,
            deviceName: session.deviceName,
            platform: session.platform
          })
        );
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // 1f. /api/ide/nodes (GET - List connected IDE extension nodes for active workspace)
    if (pathname === '/api/ide/nodes' && req.method === 'GET') {
      const activeWsId = this.tenantStorage.getStore()?.workspaceId || 'default';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ nodes: this.ideBridgeHub.listNodes(activeWsId) }));
      return;
    }

    // 1g. /api/ide/rpc (POST - Invoke a Level 2 IDE tool on a connected IDE extension node)
    if (pathname === '/api/ide/rpc' && req.method === 'POST') {
      const actorRole = this.resolveRequestWorkspaceRole(req);
      if (!this.enforceRole(res, actorRole, ['owner', 'admin', 'member'], 'invoke IDE tools')) {
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const activeWsId = this.tenantStorage.getStore()?.workspaceId || 'default';
        const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
        const toolName = typeof body?.toolName === 'string' ? (body.toolName.trim() as IdeToolName) : '';
        const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : 'ide';
        const args = body?.args && typeof body.args === 'object' ? (body.args as Record<string, unknown>) : {};
        if (!deviceId || !toolName) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'deviceId and toolName are required.' }));
          return;
        }
        const rolePolicy = checkRoleToolPolicy({
          workspaceRoot: this.getActiveDataDir(),
          role: actorRole,
          toolName
        });
        if (!rolePolicy.allowed) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: rolePolicy.reason || `Tool "${toolName}" is restricted by workspace governance policy.`
            })
          );
          return;
        }
        const result = await this.ideBridgeHub.invokeTool(activeWsId, deviceId, {
          toolName,
          args,
          conversationId
        });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, result }));
      } catch (err: unknown) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            error: err instanceof Error ? err.message : String(err)
          })
        );
      }
      return;
    }


    // 2. /api/workspace/sync (POST)
    if (pathname === '/api/workspace/sync' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'sync workspace configuration')) {
        return;
      }
      try {
        const data = await this.readJsonBody(req);

        // Sync channels
        if (Array.isArray(data.channels)) {
          for (const c of data.channels) {
            const existing = (db as any).db
              .prepare('SELECT id FROM channels WHERE id = ?')
              .get(c.id);
            if (existing) {
              (db as any).db
                .prepare(
                  'UPDATE channels SET name = ?, description = ?, leader_agent_id = ?, agent_ids = ? WHERE id = ?'
                )
                .run(
                  c.name,
                  c.description || null,
                  c.leaderAgentId || null,
                  c.agentIds ? JSON.stringify(c.agentIds) : null,
                  c.id
                );
            } else {
              (db as any).db
                .prepare(
                  'INSERT INTO channels (id, name, description, is_default, leader_agent_id, agent_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
                )
                .run(
                  c.id,
                  c.name,
                  c.description || null,
                  c.isDefault ? 1 : 0,
                  c.leaderAgentId || null,
                  c.agentIds ? JSON.stringify(c.agentIds) : null,
                  c.createdAt || Date.now()
                );
            }
            if (typeof c.id === 'string' && c.id.trim()) {
              ensureChannelInstructionsMarkdown(
                {
                  channelId: c.id,
                  name: typeof c.name === 'string' ? c.name : c.id,
                  description: typeof c.description === 'string' ? c.description : undefined
                },
                this.getActiveDataDir()
              );
            }
          }
        }

        // Sync agents
        if (Array.isArray(data.agents)) {
          for (const a of data.agents) {
            const existing = (db as any).db
              .prepare('SELECT id FROM agents WHERE id = ?')
              .get(a.id);
            if (existing) {
              (db as any).db
                .prepare(
                  'UPDATE agents SET name = ?, model = ?, system_prompt = ? WHERE id = ?'
                )
                .run(a.name, a.model, a.systemPrompt || null, a.id);
            } else {
              (db as any).db
                .prepare(
                  'INSERT INTO agents (id, name, model, system_prompt, created_at) VALUES (?, ?, ?, ?, ?)'
                )
                .run(a.id, a.name, a.model, a.systemPrompt || null, a.createdAt || Date.now());
            }
            if (typeof a.id === 'string' && a.id.trim()) {
              ensureAgentInstructionsMarkdown(
                {
                  agentId: a.id,
                  name: typeof a.name === 'string' ? a.name : a.id,
                  model: typeof a.model === 'string' ? a.model : undefined,
                  systemPrompt: typeof a.systemPrompt === 'string' ? a.systemPrompt : undefined
                },
                this.getActiveDataDir()
              );
            }
          }
        }

        // Sync messages with secret redaction
        const conversations = data.messagesByConversation || {};
        for (const [convId, msgs] of Object.entries(conversations)) {
          if (!Array.isArray(msgs)) continue;
          for (const rawMsg of msgs) {
            const m = rawMsg as any;
            const safeContent = vault.redactSecrets(String(m.content || ''));
            const safeSenderName = vault.redactSecrets(
              String(m.senderName || (m.senderType === 'agent' ? 'Agent' : 'You'))
            );

            const rawAttachmentPath =
              m.attachmentPath ||
              (Array.isArray(m.attachments) && m.attachments[0]?.relativePath) ||
              null;
            const safeAttachmentPath =
              rawAttachmentPath && typeof rawAttachmentPath === 'string'
                ? rawAttachmentPath.trim()
                : null;

            const rawReplyTo = m.replyTo ? JSON.stringify(m.replyTo) : null;

            const existing = (db as any).db
              .prepare('SELECT id FROM messages WHERE id = ?')
              .get(m.id);
            if (!existing) {
              (db as any).db
                .prepare(
                  'INSERT INTO messages (id, channel_id, sender_id, sender_name, sender_type, content, attachment_path, reply_to_json, is_starred, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )
                .run(
                  m.id,
                  m.channelId || convId,
                  m.senderId || (m.senderType === 'agent' ? convId : LOCAL_USER_SENDER_UUID),
                  safeSenderName,
                  m.senderType || 'user',
                  safeContent,
                  safeAttachmentPath,
                  rawReplyTo,
                  m.isStarred ? 1 : 0,
                  m.createdAt || Date.now()
                );
            } else {
              (db as any).db
                .prepare(
                  'UPDATE messages SET is_starred = ?, reply_to_json = COALESCE(?, reply_to_json), attachment_path = COALESCE(?, attachment_path) WHERE id = ?'
                )
                .run(m.isStarred ? 1 : 0, rawReplyTo, safeAttachmentPath, m.id);
            }
          }
        }

        if (data.activeConversationId) {
          db.setActiveConversation(
            data.activeConversationId,
            data.activeConversationType || 'channel'
          );
        }

        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: vault.redactSecrets(String(err)) }));
      }
      return;
    }

    // 2b. /api/attachments (upload, serve) - Image & file attachments
    if (pathname === '/api/attachments/upload' && req.method === 'POST') {
      try {
        const body = await this.readJsonBody(req);
        const convId =
          typeof body?.conversationId === 'string' && body.conversationId.trim()
            ? body.conversationId.trim()
            : 'default';
        const name =
          typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : 'attachment';
        const mimeType =
          typeof body?.mimeType === 'string' && body.mimeType.trim()
            ? body.mimeType.trim()
            : 'application/octet-stream';

        let buffer: Buffer | null = null;
        if (typeof body?.dataUrl === 'string' && body.dataUrl.includes(',')) {
          buffer = Buffer.from(body.dataUrl.split(',')[1], 'base64');
        } else if (typeof body?.buffer === 'string' && body.buffer.trim()) {
          buffer = Buffer.from(body.buffer, 'base64');
        }

        if (!buffer || buffer.length === 0) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Attachment payload is empty.' }));
          return;
        }

        const saved = await this.getFileManager().saveAttachment(convId, {
          name,
          buffer,
          mimeType
        });

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, attachment: saved }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/files/public-url') {
      const rawPath = (parsedUrl.searchParams.get('path') || '').trim();
      const normalizedPath = rawPath.startsWith('attachments/') || rawPath.startsWith('.data/attachments/') || rawPath.startsWith('storage/attachments/')
        ? rawPath
        : rawPath
          ? `attachments/${rawPath.replace(/^\/+/, '')}`
          : '';
      const wsId = this.tenantStorage.getStore()?.workspaceId || 'default';
      const publicUrl = normalizedPath ? this.resolvePublicAttachmentUrl(wsId, normalizedPath) : null;
      if (!publicUrl) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: 'Invalid attachment path.' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, publicUrl }));
      return;
    }

    if (
      req.method === 'GET' &&
      (pathname.startsWith('/files/') ||
        pathname === '/api/attachments' ||
        pathname === '/api/attachments/file' ||
        pathname.startsWith('/api/attachments/'))
    ) {
      try {
        let relativePath: string | null = null;
        if (pathname.startsWith('/files/')) {
          const parsed = parseWorkspaceFilePath(pathname);
          if (!parsed) {
            this.sendFileErrorResponse(req, res, 400, 'Invalid file path', 'This workspace file address is malformed.', pathname);
            return;
          }
          const activeTenant = this.tenantStorage.getStore();
          if (
            activeTenant &&
            parsed.workspaceId !== 'default' &&
            parsed.workspaceId !== activeTenant.workspaceId
          ) {
            this.sendFileErrorResponse(req, res, 403, 'Access denied', 'Forbidden: file belongs to another workspace.', pathname);
            return;
          }
          relativePath = parsed.relativePath;
        } else {
          relativePath = parsedUrl.searchParams.get('path');
          if (!relativePath) {
            const rest = pathname.replace(/^\/api\/attachments\/?/, '');
            if (rest && rest !== 'file') {
              relativePath = rest.startsWith('attachments/') ? rest : `attachments/${rest}`;
            }
          }
        }

        if (!relativePath) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Missing attachment path.' }));
          return;
        }

        const { buffer: payload, mimeType, filename } = await this.getFileManager().readAttachmentBuffer(
          relativePath
        );
        const downloadParam = parsedUrl.searchParams.get('download');
        const forceDownload = downloadParam === '1' || downloadParam === 'true';

        res.statusCode = 200;
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', payload.length);
        if (mimeType.toLowerCase().includes('text/html')) {
          res.setHeader(
            'Content-Security-Policy',
            'sandbox allow-scripts allow-forms allow-popups allow-downloads'
          );
        }
        if (forceDownload) {
          const safeName = filename.replace(/["\\\r\n]/g, '_');
          res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        }
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.end(payload);
      } catch {
        if (pathname.startsWith('/files/')) {
          this.sendFileErrorResponse(
            req,
            res,
            404,
            'File not found',
            'The file may have been deleted, moved, or never uploaded to this workspace.',
            pathname
          );
        } else {
          res.statusCode = 404;
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Attachment not found.' }));
        }
      }
      return;
    }

    // 3. /api/vault/gateways (GET, POST, DELETE, and GET /quota)
    if (pathname === '/api/vault/gateways/quota' && req.method === 'GET') {
      try {
        const gateways = vault.listAIGateways();
        const defaultGw = gateways.find((g) => g.isDefault) || gateways[0];
        if (!defaultGw) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ quota: null, quotasByGatewayId: {} }));
          return;
        }

        const now = Date.now();
        const win5hSummary = db.getUsageSummary(now - 5 * 60 * 60 * 1000);
        const daySummary = db.getUsageSummary(now - 24 * 60 * 60 * 1000);
        const win7dSummary = db.getUsageSummary(now - 7 * 24 * 60 * 60 * 1000);
        const monthSummary = db.getUsageSummary(now - 30 * 24 * 60 * 60 * 1000);
        const matchModelRow = (rows: typeof daySummary.models, modelName: string) =>
          rows.find((r) => r.model.toLowerCase() === modelName.toLowerCase());

        const quotasByGatewayId: Record<string, unknown> = {};
        for (const gw of gateways) {
          if (isManagedGateway(gw)) {
            continue;
          }
          const m5h = matchModelRow(win5hSummary.models, gw.model);
          const dayModel = matchModelRow(daySummary.models, gw.model);
          const m7d = matchModelRow(win7dSummary.models, gw.model);
          const monthModel = matchModelRow(monthSummary.models, gw.model);
          const used5h = m5h ? m5h.totalTokens : 0;
          const todayTokens = dayModel ? dayModel.totalTokens : 0;
          const used7d = m7d ? m7d.totalTokens : 0;
          const monthTokens = monthModel ? monthModel.totalTokens : 0;
          const monthRequests = monthModel ? monthModel.requests : 0;
          const rateLimit = defaultGatewayRateLimitStore.get(gw.baseUrl, gw.model);

          let credits = null;
          const decryptedKey = vault.getDecryptedGatewayKey(gw.id);
          if (gw.provider === 'openrouter' || gw.baseUrl.toLowerCase().includes('openrouter.ai')) {
            if (decryptedKey) {
              credits = await fetchOpenRouterKeyQuota(decryptedKey, gw.baseUrl);
            }
          } else if (gw.provider !== 'chatgpt' && decryptedKey) {
            credits = await fetchOneApiBillingQuota(gw.baseUrl, decryptedKey);
          }

          const probedChatGpt =
            gw.provider === 'chatgpt'
              ? await fetchChatGptCodexQuota(path.join(this.dataDir, 'codex-home'), {
                  used5h,
                  used7d,
                  used30d: monthTokens
                })
              : null;
          const probedNineRouter =
            !probedChatGpt ? await fetchNineRouterQuota(gw.baseUrl, decryptedKey, gw.model) : null;
          const rollingWindows =
            probedChatGpt ||
            probedNineRouter ||
            buildCustomRollingWindows({
              used5h,
              used7d,
              used30d: monthTokens,
              ...(rateLimit?.limitTokens ? { limits: { '5h': rateLimit.limitTokens } } : {})
            });

          quotasByGatewayId[gw.id] = {
            gatewayId: gw.id,
            displayName: gw.name || gw.model,
            provider: gw.provider,
            model: gw.model,
            ...(credits ? { credits } : {}),
            ...(rateLimit ? { rateLimit } : {}),
            rollingWindows,
            localUsage: {
              todayTokens,
              monthTokens,
              monthRequests
            }
          };
        }

        const isDefaultPlatform = isManagedGateway(defaultGw);

        res.statusCode = 200;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            source: isDefaultPlatform ? 'platform' : 'custom',
            quota: isDefaultPlatform ? null : (quotasByGatewayId[defaultGw.id] || null),
            quotasByGatewayId
          })
        );
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (pathname === '/api/vault/gateways' || pathname.startsWith('/api/vault/gateways/')) {
      if (req.method === 'GET' && pathname === '/api/vault/gateways') {
        const role = this.resolveRequestWorkspaceRole(req);
        const listedGateways = vault.listAIGateways();
        const rawGateways = this.extensions?.transformGateways
          ? this.extensions.transformGateways(listedGateways, role)
          : listedGateways;
        const managedProvider = getManagedProvider();
        let gateways = rawGateways;
        if (managedProvider && rawGateways.some((g) => managedProvider.isManagedGateway(g))) {
          const ownerUserId = this.tenantStorage.getStore()?.ownerUserId || 'owner-local';
          let activeIds: Set<string>;
          let liveNames: Map<string, string> | undefined;
          if (managedProvider.listAvailableModelNames) {
            liveNames = await managedProvider.listAvailableModelNames(ownerUserId);
            activeIds = new Set(liveNames.keys());
          } else {
            activeIds = await managedProvider.listAvailableModelIds(ownerUserId);
          }
          gateways = syncManagedGatewaysWithCatalog(
            rawGateways,
            managedProvider,
            activeIds,
            liveNames
          );
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(gateways));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vault/gateways') {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'configure AI gateways')) {
          return;
        }
        try {
          const config = await this.readJsonBody(req);
          const saveResult = vault.saveAIGateway({
            id: config.id,
            name: config.name || config.model,
            provider: config.provider || 'openrouter',
            baseUrl: config.baseUrl || OPENROUTER_DEFAULT_BASE_URL,
            model: config.model,
            rawApiKey: config.rawApiKey,
            ...(config.headers && typeof config.headers === 'object' ? { headers: config.headers } : {}),
            isDefault: config.isDefault ?? true
          });
          if (saveResult.success && saveResult.id) {
            void this.mirrorVaultGatewayToAdminStore(req, {
              op: 'upsert',
              id: saveResult.id,
              name: config.name || config.model,
              provider: config.provider || 'openrouter',
              base_url: config.baseUrl || OPENROUTER_DEFAULT_BASE_URL,
              model: config.model,
              raw_api_key: typeof config.rawApiKey === 'string' ? config.rawApiKey : undefined,
              is_default: (config.isDefault ?? true) ? 1 : 0
            });
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(saveResult));
        } catch (err: unknown) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: vault.redactSecrets(String(err)) }));
        }
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/vault/gateways/') && pathname.endsWith('/fallback')) {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'configure gateway fallback')) {
          return;
        }
        try {
          const rawSuffix = pathname.slice('/api/vault/gateways/'.length, -'/fallback'.length);
          const id = decodeURIComponent(rawSuffix).trim();
          const body = await this.readJsonBody(req);
          const fallbackGatewayId =
            typeof body?.fallbackGatewayId === 'string' ? body.fallbackGatewayId : null;
          const result = vault.setGatewayFallback(id, fallbackGatewayId);
          if (!result.success) {
            res.statusCode = 400;
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(result));
        } catch (err: unknown) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: vault.redactSecrets(String(err)) }));
        }
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/vault/gateways/') && pathname.endsWith('/disabled')) {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'toggle AI gateways')) {
          return;
        }
        try {
          const rawSuffix = pathname.slice('/api/vault/gateways/'.length, -'/disabled'.length);
          const id = decodeURIComponent(rawSuffix).trim();
          if (!id) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: false, error: 'Gateway ID is required.' }));
            return;
          }
          const body = await this.readJsonBody(req);
          const disabled = Boolean(body?.disabled);
          const result = vault.setAIGatewayDisabled(id, disabled);
          if (result.success) {
            void this.mirrorVaultGatewayToAdminStore(req, {
              op: 'upsert',
              id,
              status: disabled ? 0 : 1
            });
          } else {
            res.statusCode = 404;
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(result));
        } catch (err: unknown) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: vault.redactSecrets(String(err)) }));
        }
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/vault/gateways/') && pathname.endsWith('/default')) {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'set default AI gateway')) {
          return;
        }
        const rawSuffix = pathname.slice('/api/vault/gateways/'.length, -'/default'.length);
        const id = decodeURIComponent(rawSuffix).trim();
        if (!id) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Gateway ID is required.' }));
          return;
        }
        const result = vault.setDefaultAIGateway(id);
        if (result.success) {
          void this.mirrorVaultGatewayToAdminStore(req, {
            op: 'upsert',
            id,
            is_default: 1
          });
        } else {
          res.statusCode = 404;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/vault/gateways/')) {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'delete AI gateways')) {
          return;
        }
        const id = decodeURIComponent(pathname.replace('/api/vault/gateways/', '')).trim();
        if (!id) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Gateway ID is required.' }));
          return;
        }
        const result = vault.deleteAIGateway(id);
        if (result.success) {
          void this.mirrorVaultGatewayToAdminStore(req, { op: 'delete', id });
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
        return;
      }
    }

    // 3b. /api/vault/credentials (GET, POST, DELETE)
    if (pathname === '/api/vault/credentials' || pathname.startsWith('/api/vault/credentials/')) {
      if (req.method === 'GET' && pathname === '/api/vault/credentials') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(vault.listCredentials()));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/vault/credentials') {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'save vault credentials')) {
          return;
        }
        try {
          const data = await this.readJsonBody(req);
          if (!data?.name || !data?.rawValue) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: false, error: 'Vault label and secret are required.' }));
            return;
          }
          const result = vault.saveCredential({
            name: String(data.name),
            category: data.category || 'login',
            serviceDomain: typeof data.serviceDomain === 'string' ? data.serviceDomain : undefined,
            rawValue: String(data.rawValue),
            notes: typeof data.notes === 'string' ? data.notes : undefined
          });
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(result));
        } catch (err: unknown) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: vault.redactSecrets(String(err)) }));
        }
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/vault/credentials/')) {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'delete vault credentials')) {
          return;
        }
        const id = decodeURIComponent(pathname.replace('/api/vault/credentials/', '')).trim();
        if (!id) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'Credential ID is required.' }));
          return;
        }
        const result = vault.deleteCredential(id);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
        return;
      }
    }

    // 4. /api/vault/test (POST)
    if (pathname === '/api/vault/test' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'test AI gateway connections')) {
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const provider = body.provider || vault.getAIGateway().provider || 'openrouter';
        const baseUrl =
          body.baseUrl ||
          (provider === 'openai' ? 'https://api.openai.com/v1' : OPENROUTER_DEFAULT_BASE_URL);
        const model = body.model || OPENROUTER_DEFAULT_MODEL;
        if (provider === 'chatgpt') {
          const start = Date.now();
          const status = await this.codexClient.getAccountStatus();
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: status.connected,
              latencyMs: Date.now() - start,
              error: status.connected
                ? undefined
                : status.error || 'OpenAI is not connected. Sign in via link first.'
            })
          );
          return;
        }

        const rawApiKey =
          body.rawApiKey ||
          (body.id ? vault.getDecryptedGatewayKey(body.id) : null) ||
          vault.getDecryptedAIGatewayKey();

        if (!rawApiKey && provider !== 'custom') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'No API key provided or configured.' }));
          return;
        }

        const probe = await this.aiClient.probeConnection(
          baseUrl,
          rawApiKey || '',
          model,
          provider,
          body.headers && typeof body.headers === 'object' ? body.headers : undefined
        );
        const probeError =
          !probe.success && probe.error
            ? handleGatewayFailure({
                rawError: probe.error,
                source: 'gateway_probe',
                provider,
                model,
                userId: this.tenantStorage.getStore()?.ownerUserId || 'owner-local',
                latencyMs: probe.latencyMs,
                dataRoot: this.dataDir,
                redact: (text) => vault.redactSecrets(text)
              }).userMessage
            : undefined;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: probe.success,
            latencyMs: probe.latencyMs,
            error: probeError
          })
        );
      } catch (err: unknown) {
        const sanitized = handleGatewayFailure({
          rawError: err instanceof Error ? err.message : String(err),
          source: 'gateway_probe',
          userId: this.tenantStorage.getStore()?.ownerUserId || 'owner-local',
          dataRoot: this.dataDir,
          redact: (text) => vault.redactSecrets(text)
        });
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: sanitized.userMessage }));
      }
      return;
    }

    // 5. /api/usage (GET) - Token usage aggregated per model
    if (pathname === '/api/usage' && req.method === 'GET') {
      try {
        const range = parsedUrl.searchParams.get('range') || '30d';
        const summary = db.getUsageSummary(usageRangeToSince(range));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ range, ...summary }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
      return;
    }

    // 4b. /api/codex/* (ChatGPT via Codex CLI device link auth)
    if (pathname === '/api/codex/status' && req.method === 'GET') {
      const status = await this.codexClient.getAccountStatus();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(status));
      return;
    }

    if (pathname === '/api/codex/login-start' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'manage Codex authentication')) {
        return;
      }
      const challenge = await this.codexClient.startDeviceLogin();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(challenge));
      return;
    }

    if (pathname === '/api/codex/logout' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'manage Codex authentication')) {
        return;
      }
      const logoutRes = await this.codexClient.logout();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(logoutRes));
      return;
    }

    if (pathname === '/api/codex/models' && req.method === 'GET') {
      try {
        const models = await this.codexClient.listModels();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, models }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            models: [],
            error: err instanceof Error ? err.message : String(err)
          })
        );
      }
      return;
    }

    // 4c-2. /api/library/*
    const activeLibDataDir = this.getActiveDataDir();
    const activeScoped = this.tenantStorage.getStore();
    const bearerIdentity = this.resolveBearerIdentity(req);
    const resolvedOwnerUserId =
      activeScoped?.ownerUserId || this.extensions?.getDefaultOwnerUserId?.() || 'owner-local';
    if (
      await handleLibraryApiRequest({
        req,
        res,
        parsedUrl,
        workspaceRoot: activeLibDataDir,
        globalDataDir: this.dataDir,
        beforeRead: this.extensions?.beforeLibraryRead,
        getConversationAttachmentPaths: (conversationId) => {
          const msgs = db.getMessages(conversationId) || [];
          const paths: string[] = [];
          for (const msg of msgs) {
            if (typeof msg.attachmentPath === 'string' && msg.attachmentPath.trim()) {
              paths.push(msg.attachmentPath.trim());
            }
            if (Array.isArray(msg.attachments)) {
              for (const att of msg.attachments) {
                if (typeof att?.relativePath === 'string' && att.relativePath.trim()) {
                  paths.push(att.relativePath.trim());
                }
              }
            }
          }
          return paths;
        }
      })
    ) {
      return;
    }

    // 4c-3. Host-provided scoped routes
    if (
      this.extensions?.handleScopedRequest &&
      (await this.extensions.handleScopedRequest({
        req,
        res,
        parsedUrl,
        pathname,
        scope: activeScoped ?? null,
        db: this.getActiveDb(),
        activeDataRoot: activeLibDataDir,
        globalDataDir: this.dataDir,
        ownerUserId: resolvedOwnerUserId,
        requesterUserId:
          this.extensions?.resolveRequesterUserId?.(req) ||
          bearerIdentity?.userId ||
          resolvedOwnerUserId,
        role: this.resolveRequestWorkspaceRole(req),
        readJsonBody: (r) => this.readJsonBody(r),
        getClientIp: (r) => this.getClientIp(r),
        broadcastUpdate: (reason) => this.workspaceWsHub.broadcastUpdate(reason, this.getActiveWorkspaceId())
      }))
    ) {
      return;
    }

    // 4c. /api/skills*, /api/mcp/servers*, /api/connectors*
    const activeExtDataDir = this.getActiveDataDir();
    if (
      await handleExtensionsApiRequest({
        req,
        res,
        parsedUrl,
        dataRoot: activeExtDataDir,
        mcpManager: this.getMcpManagerForRoot(activeExtDataDir),
        connectorManager: this.getConnectorManagerForRoot(activeExtDataDir),
        resolveOAuthMcpManager: (state) => this.findMcpManagerByOAuthState(state),
        resolveOAuthConnectorManager: (state) => this.findConnectorManagerByOAuthState(state),
        canManageRestrictedAction: this.extensions?.canManageRestrictedExtensions,
        enforceAdminRole: (actionLabel) =>
          this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], actionLabel),
        readJsonBody: (r) => this.readJsonBody(r)
      })
    ) {
      return;
    }

    // 5. /api/ai/chat (POST)
    if (pathname === '/api/ai/chat' && req.method === 'POST') {
      try {
        const params = await this.readJsonBody(req);
        const rawEnabledGateways = vault.listAIGateways().filter((g) => !g.disabled);
        let activeCatalogIds: Set<string> | null = null;
        const managedProvider = getManagedProvider();
        if (managedProvider && rawEnabledGateways.some((g) => managedProvider.isManagedGateway(g))) {
          const ownerUserId = this.tenantStorage.getStore()?.ownerUserId || 'owner-local';
          try {
            activeCatalogIds = await managedProvider.listAvailableModelIds(ownerUserId);
          } catch {
            activeCatalogIds = null;
          }
        }
        const gateways = filterActiveExecutionGateways(rawEnabledGateways, activeCatalogIds);
        const defaultGateway = gateways.find((g) => g.isDefault) || gateways[0];
        const resolvedDirect = resolvePrimaryGatewayForModel(
          gateways,
          defaultGateway,
          typeof params.model === 'string' ? params.model : ''
        );
        const activeGateway = resolvedDirect.gateway || defaultGateway;

        const defaultStatus = vault.getOpenRouterCredentialStatus();
        const baseUrl = activeGateway?.baseUrl || defaultStatus.baseUrl || OPENROUTER_DEFAULT_BASE_URL;
        const model = resolvedDirect.effectiveModel || activeGateway?.model || params.model || defaultStatus.model || OPENROUTER_DEFAULT_MODEL;
        const provider = activeGateway?.provider || defaultStatus.provider || 'openrouter';

        const resolvedImage = await this.resolveVisionImage(params.dataUrl, params.attachmentPath);
        const rawMessages = Array.isArray(params.messages) ? params.messages : [];
        const urlEnriched = await enrichMessagesWithUrlContext({
          messages: rawMessages,
          imageUrl: resolvedImage,
          conversationId:
            typeof params.conversationId === 'string'
              ? params.conversationId
              : typeof params.channelId === 'string'
                ? params.channelId
                : undefined,
          conversationType: typeof params.channelId === 'string' ? 'channel' : 'agent'
        });

        let result;
        if (provider === 'chatgpt') {
          result = await this.codexClient.chatCompletion({
            model,
            systemPrompt: params.systemPrompt,
            messages: buildVisionChatMessages(urlEnriched.messages, urlEnriched.imageUrl)
          });
        } else if (managedProvider && managedProvider.isManagedGateway({ provider, baseUrl })) {
          const ownerUserId = this.tenantStorage.getStore()?.ownerUserId || 'owner-local';
          const clientIp = this.getClientIp(req);
          const managedResolved = await managedProvider.resolve({ model, ownerUserId, mode: 'chat' });
          if (!managedResolved.ok) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: false, error: managedResolved.error }));
            return;
          }
          const chatMessages = buildVisionChatMessages(urlEnriched.messages, urlEnriched.imageUrl);
          result = await this.aiClient.chatCompletion({
            baseUrl: managedResolved.target.baseUrl,
            apiKey: managedResolved.target.apiKey,
            model: managedResolved.target.upstreamModel,
            provider: managedResolved.target.upstreamProvider as any,
            apiFormat: managedResolved.target.apiFormat,
            systemPrompt: params.systemPrompt,
            messages: chatMessages
          });
          managedResolved.settle({
            success: result.success,
            error: result.error,
            usage: result.usage,
            promptLength: (params.systemPrompt?.length || 0) + JSON.stringify(urlEnriched.messages).length,
            contentLength: result.content?.length || 0,
            clientIp
          });
        } else {
          const rawKey =
            (activeGateway && vault.getDecryptedGatewayKey(activeGateway.id)) ||
            vault.getDecryptedAIGatewayKey();

          if (!rawKey) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: false, error: 'NO_API_KEY' }));
            return;
          }

          result = await this.aiClient.chatCompletion({
            baseUrl,
            apiKey: rawKey,
            model,
            provider,
            headers: activeGateway?.headers,
            systemPrompt: params.systemPrompt,
            messages: buildVisionChatMessages(urlEnriched.messages, urlEnriched.imageUrl)
          });
        }

        db.recordUsage({
          conversationId:
            typeof params.conversationId === 'string'
              ? params.conversationId
              : typeof params.channelId === 'string'
                ? params.channelId
                : null,
          agentId: typeof params.agentId === 'string' ? params.agentId : null,
          model,
          provider,
          gatewayId: activeGateway?.id,
          inputTokens: result.usage?.inputTokens,
          outputTokens: result.usage?.outputTokens,
          totalTokens: result.usage?.totalTokens,
          costUsd: result.usage?.costUsd
        });

        const chatError =
          !result.success && result.error
            ? handleGatewayFailure({
                rawError: result.error,
                source: 'ai_chat',
                provider,
                model,
                userId: this.tenantStorage.getStore()?.ownerUserId || 'owner-local',
                conversationId:
                  typeof params.conversationId === 'string'
                    ? params.conversationId
                    : typeof params.channelId === 'string'
                      ? params.channelId
                      : null,
                dataRoot: this.dataDir,
                redact: (text) => vault.redactSecrets(text)
              }).userMessage
            : undefined;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: result.success,
            content: result.content ? vault.redactSecrets(result.content) : undefined,
            error: chatError
          })
        );
      } catch (err: unknown) {
        const sanitized = handleGatewayFailure({
          rawError: err instanceof Error ? err.message : String(err),
          source: 'ai_chat',
          userId: this.tenantStorage.getStore()?.ownerUserId || 'owner-local',
          dataRoot: this.dataDir,
          redact: (text) => vault.redactSecrets(text)
        });
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: sanitized.userMessage }));
      }
      return;
    }

    // 6. /api/proxy (GET) - Web Proxy Middleware for Embedded Browser
    if (pathname.startsWith('/api/proxy') && req.method === 'GET') {
      if (!isProxyEnabled(process.env)) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Proxy is disabled. Set EMPLOYEE_AGENTS_ENABLE_PROXY=1.' }));
        return;
      }

      const targetUrl = parsedUrl.searchParams.get('url');
      if (!targetUrl) {
        res.statusCode = 400;
        res.end('Missing url parameter');
        return;
      }

      this.proxyExternalUrl(targetUrl, res);
      return;
    }

    // 7. /api/sandbox/status (GET) - Virtual Screen & VNC Sandbox Status
    if (pathname === '/api/sandbox/status' && req.method === 'GET') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(globalVirtualScreenManager.getStatus()));
      return;
    }

    // 8. /api/sandbox/restart (POST) - Restart Virtual Screen Sandbox
    if (pathname === '/api/sandbox/restart' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'restart workspace sandbox')) {
        return;
      }
      try {
        await globalVirtualScreenManager.restart();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, ...globalVirtualScreenManager.getStatus() }));
      } catch (err: any) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    // 9. /api/sandbox/resolution (POST) - Switch Sandbox Display Resolution
    if (pathname === '/api/sandbox/resolution' && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'change sandbox display resolution')) {
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        if (body?.resolution && typeof body.resolution === 'string') {
          globalVirtualScreenManager.setResolution(body.resolution);
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, ...globalVirtualScreenManager.getStatus() }));
      } catch (err: any) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    // 10. /api/memories (GET, POST, DELETE) - Persistent Agent & Channel Memory
    if (pathname === '/api/memories') {
      const activeDb = this.getActiveDb();
      const activeMemoryStore = activeDb ? new AgentMemoryStore(activeDb) : this.memoryStore;
      if (req.method === 'GET') {
        const ownerId = parsedUrl.searchParams.get('ownerId') || '';
        const ownerType = (parsedUrl.searchParams.get('ownerType') as any) || undefined;
        const query = parsedUrl.searchParams.get('q') || '';
        if (query) {
          const results = activeMemoryStore?.searchMemories(ownerId, query, ownerType) || [];
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ memories: results }));
          return;
        }
        const memories = activeMemoryStore?.listMemories(ownerId, ownerType) || [];
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ memories }));
        return;
      }

      if (req.method === 'POST') {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'save agent or channel memories')) {
          return;
        }
        try {
          const body = await this.readJsonBody(req);
          if (!body?.ownerId || !body?.text) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'ownerId and text are required' }));
            return;
          }
          const saved = activeMemoryStore?.saveMemory({
            ownerId: body.ownerId,
            ownerType: body.ownerType || 'agent',
            category: body.category || 'fact',
            text: body.text
          });
          res.statusCode = 201;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(saved));
        } catch (err: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err?.message || err) }));
        }
        return;
      }

      if (req.method === 'DELETE') {
        if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'delete agent or channel memories')) {
          return;
        }
        const id = parsedUrl.searchParams.get('id') || '';
        if (!id) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'id query param is required' }));
          return;
        }
        const success = activeMemoryStore?.deleteMemory(id) ?? false;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success }));
        return;
      }
    }

    // 10b. /api/observability/traces (GET) - Recent turn execution traces
    if (pathname === '/api/observability/traces' && req.method === 'GET') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'view observability traces')) {
        return;
      }
      const limitParam = Number(parsedUrl.searchParams.get('limit') || '50');
      const traces = db.listTurnTraces(Number.isFinite(limitParam) ? limitParam : 50);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ traces }));
      return;
    }

    // 10b2. /api/observability/runs (GET) - Durable RunEngine runs
    if (pathname === '/api/observability/runs' && req.method === 'GET') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'view observability runs')) {
        return;
      }
      const limitParam = Number(parsedUrl.searchParams.get('limit') || '50');
      const runs = this.runEngine ? this.runEngine.listRuns(Number.isFinite(limitParam) ? limitParam : 50) : [];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ runs }));
      return;
    }

    // 10b3. /api/observability/recovery (GET) - Startup RecoveryManager reconciliation summary
    if (pathname === '/api/observability/recovery' && req.method === 'GET') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'view recovery status')) {
        return;
      }
      const interruptedRuns = this.recoveryManager ? this.recoveryManager.listInterruptedRuns() : [];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ recovery: this.recoveryResult, interruptedRuns }));
      return;
    }

    // 10b4. /api/observability/runs/:id/resume (POST) - Resume an interrupted RunEngine run
    if (pathname.startsWith('/api/observability/runs/') && pathname.endsWith('/resume') && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'resume interrupted run')) {
        return;
      }
      const runId = decodeURIComponent(
        pathname.slice('/api/observability/runs/'.length, -'/resume'.length)
      ).trim();
      if (!runId || !this.recoveryManager || !this.runEngine) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: 'Invalid runId or recovery manager unavailable.' }));
        return;
      }
      const existingRun = this.runEngine.getRun(runId);
      if (!existingRun) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: `Run ${runId} was not found.` }));
        return;
      }
      const targetMatch = existingRun.goal.match(/^\[(agent|channel):([^\]]+)\]\s*([\s\S]+)$/);
      const activeRunner = this.getActiveTurnRunner();
      if (!targetMatch || !activeRunner) {
        res.statusCode = 422;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            error: 'Run cannot be resumed: no resumable conversation target or executor available.'
          })
        );
        return;
      }
      const resumed = this.recoveryManager.resumeInterruptedRun(runId);
      if (!resumed.ok) {
        res.statusCode = 409;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: resumed.error }));
        return;
      }
      const [, conversationType, conversationId, content] = targetMatch;
      const clientIp = this.getClientIp(req);
      void activeRunner
        .executeTurn({
          conversationId,
          conversationType: conversationType as 'agent' | 'channel',
          content,
          resumeRunId: runId,
          clientIp
        })
        .catch(() => {
          this.runEngine?.failRun(runId);
        });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, run: resumed.run, dispatched: true }));
      return;
    }

    // 10c. /api/artifacts (GET) & /api/artifacts/:id (GET)
    if (pathname === '/api/artifacts' && req.method === 'GET') {
      const conversationId = parsedUrl.searchParams.get('conversationId') || undefined;
      const artifacts = db.listArtifacts(conversationId);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ artifacts }));
      return;
    }
    if (pathname.startsWith('/api/artifacts/') && req.method === 'GET') {
      const artifactId = decodeURIComponent(pathname.slice('/api/artifacts/'.length)).trim();
      const store = new ArtifactStore(db, this.getActiveDataDir());
      const item = artifactId ? store.readArtifactContent(artifactId) : null;
      if (!item) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Artifact not found.' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ artifact: item.record, content: item.content }));
      return;
    }

    // 10c2. /api/workspace-files/* (GET) - Serve files from state/{agents,channels}/<id>/workspace (with storage/workspace fallback)
    if (pathname.startsWith('/api/workspace-files/') && req.method === 'GET') {
      const rawRelPath = decodeURIComponent(pathname.slice('/api/workspace-files/'.length)).replace(/^\/+/, '');
      const activeDataDir = this.getActiveDataDir();
      let resolvedFile: string | null = null;

      const scopedMatch = /^(agents|channels)\/([^/]+)\/(.+)$/.exec(rawRelPath);
      if (scopedMatch) {
        const [, scopeKind, scopeId, innerRelPath] = scopedMatch;
        const scopedRoot = path.join(activeDataDir, 'state', scopeKind, scopeId, 'workspace');
        const scopedBoundary = validatePathBoundary(scopedRoot, innerRelPath);
        if (!scopedBoundary.isSafe) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Invalid or forbidden workspace file path.' }));
          return;
        }
        if (fs.existsSync(scopedBoundary.resolvedPath) && fs.statSync(scopedBoundary.resolvedPath).isFile()) {
          resolvedFile = scopedBoundary.resolvedPath;
        }
      }

      if (!resolvedFile) {
        const storageRoot = path.join(activeDataDir, 'storage');
        const legacyWorkspaceRoot = path.join(activeDataDir, 'workspace');
        const storageBoundary = validatePathBoundary(storageRoot, rawRelPath || '.');
        const legacyBoundary = validatePathBoundary(legacyWorkspaceRoot, rawRelPath || '.');
        if (!rawRelPath || !storageBoundary.isSafe || !legacyBoundary.isSafe) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Invalid or forbidden workspace file path.' }));
          return;
        }
        resolvedFile =
          fs.existsSync(storageBoundary.resolvedPath) && fs.statSync(storageBoundary.resolvedPath).isFile()
            ? storageBoundary.resolvedPath
            : fs.existsSync(legacyBoundary.resolvedPath) && fs.statSync(legacyBoundary.resolvedPath).isFile()
              ? legacyBoundary.resolvedPath
              : null;
      }

      if (!resolvedFile) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Workspace file not found.' }));
        return;
      }
      const ext = path.extname(resolvedFile).toLowerCase();
      const mimeByExt: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.htm': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.md': 'text/markdown; charset=utf-8',
        '.txt': 'text/plain; charset=utf-8',
        '.csv': 'text/csv; charset=utf-8'
      };
      const contentType = mimeByExt[ext] || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      if (isSandboxedWorkspaceMime(contentType)) {
        res.setHeader('Content-Security-Policy', 'sandbox');
      }
      res.end(fs.readFileSync(resolvedFile));
      return;
    }

    // 10d. /api/workflows (GET, POST, PATCH, DELETE, manual /run, and /runs history)
    if (pathname === '/api/workflows' && req.method === 'GET') {
      const reqUrl = new URL(req.url || '/api/workflows', 'http://localhost');
      const targetTypeParam = reqUrl.searchParams.get('targetType');
      const targetIdParam = reqUrl.searchParams.get('targetId')?.trim() || undefined;
      const targetType: RoutineTargetType | undefined =
        targetTypeParam === 'agent' || targetTypeParam === 'channel' ? targetTypeParam : undefined;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ workflows: db.listWorkflows({ targetType, targetId: targetIdParam }) }));
      return;
    }
    if (pathname === '/api/workflows' && req.method === 'POST') {
      const actorRole = this.resolveRequestWorkspaceRole(req);
      if (!this.enforceRole(res, actorRole, ['owner', 'admin'], 'create workflows')) {
        return;
      }
      const cronPolicy = checkRoleToolPolicy({
        workspaceRoot: this.getActiveDataDir(),
        role: actorRole,
        toolName: 'cronjob_manage'
      });
      if (!cronPolicy.allowed) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            error: cronPolicy.reason || 'Scheduled routines are restricted by workspace governance policy.'
          })
        );
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const targetType: RoutineTargetType = body?.targetType === 'channel' ? 'channel' : 'agent';
        const targetId = String(body?.targetId || body?.agentId || '').trim();
        const routinePolicy = resolveRoutinePolicy({
          workspaceRoot: this.getActiveDataDir(),
          agentId: targetId || '__workspace__'
        });
        if (targetType === 'channel' && !routinePolicy.allowChannelTarget) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: 'Channel-targeted scheduled routines are disabled by workspace governance policy.'
            })
          );
          return;
        }
        if (db.listWorkflows().length >= routinePolicy.maxRoutines) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: `Workspace scheduled routine quota limit (${routinePolicy.maxRoutines}) reached.`
            })
          );
          return;
        }
        const scheduleType: RoutineScheduleType =
          body?.scheduleType === 'daily' ||
          body?.scheduleType === 'weekdays' ||
          body?.scheduleType === 'weekly'
            ? body.scheduleType
            : 'interval';
        if (!body?.name || !targetId || !body?.prompt) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: 'name, targetId (or agentId), and prompt are required.'
            })
          );
          return;
        }
        if (scheduleType === 'interval' && !body?.intervalMs) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, error: 'intervalMs is required for interval schedules.' }));
          return;
        }
        const workflow = db.createWorkflow({
          name: String(body.name),
          targetType,
          targetId,
          agentId: targetType === 'agent' ? targetId : String(body.agentId || '').trim(),
          prompt: String(body.prompt),
          scheduleType,
          scheduleTime: typeof body.scheduleTime === 'string' ? body.scheduleTime : undefined,
          scheduleDayOfWeek:
            typeof body.scheduleDayOfWeek === 'number' ? body.scheduleDayOfWeek : undefined,
          timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
          intervalMs: body.intervalMs ? Number(body.intervalMs) : undefined,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true
        });
        res.statusCode = 201;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, workflow }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    const workflowRunMatch = /^\/api\/workflows\/([^/]+)\/run$/.exec(pathname);
    if (workflowRunMatch && req.method === 'POST') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'run workflows')) {
        return;
      }
      const wfId = decodeURIComponent(workflowRunMatch[1]).trim();
      const wf = wfId ? db.getWorkflow(wfId) : null;
      if (!wf) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: 'Routine not found.' }));
        return;
      }
      const runner = this.getActiveTurnRunner();
      try {
        const run = await this.workflowScheduler!.runWorkflowNow(wf, db, async (targetWf) => {
          await this.executeRoutineTurn(db, runner, targetWf);
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: run.status === 'success', run, workflow: db.getWorkflow(wf.id) }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    const workflowRunsHistoryMatch = /^\/api\/workflows\/([^/]+)\/runs$/.exec(pathname);
    if (workflowRunsHistoryMatch && req.method === 'GET') {
      const reqUrl = new URL(req.url || pathname, 'http://localhost');
      const wfId = decodeURIComponent(workflowRunsHistoryMatch[1]).trim();
      const limitParam = Number(reqUrl.searchParams.get('limit') || '20');
      const runs = wfId ? db.listWorkflowRuns(wfId, Number.isFinite(limitParam) ? limitParam : 20) : [];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ runs }));
      return;
    }

    if (pathname.startsWith('/api/workflows/') && req.method === 'PATCH') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'update workflows')) {
        return;
      }
      const wfId = decodeURIComponent(pathname.slice('/api/workflows/'.length)).trim();
      try {
        const body = await this.readJsonBody(req);
        const updated = wfId
          ? db.updateWorkflow(wfId, {
              name: typeof body?.name === 'string' ? body.name : undefined,
              targetType:
                body?.targetType === 'agent' || body?.targetType === 'channel'
                  ? body.targetType
                  : undefined,
              targetId: typeof body?.targetId === 'string' ? body.targetId : undefined,
              agentId: typeof body?.agentId === 'string' ? body.agentId : undefined,
              prompt: typeof body?.prompt === 'string' ? body.prompt : undefined,
              scheduleType:
                body?.scheduleType === 'interval' ||
                body?.scheduleType === 'daily' ||
                body?.scheduleType === 'weekdays' ||
                body?.scheduleType === 'weekly'
                  ? body.scheduleType
                  : undefined,
              scheduleTime: typeof body?.scheduleTime === 'string' ? body.scheduleTime : undefined,
              scheduleDayOfWeek:
                typeof body?.scheduleDayOfWeek === 'number' ? body.scheduleDayOfWeek : undefined,
              timezone: typeof body?.timezone === 'string' ? body.timezone : undefined,
              intervalMs: typeof body?.intervalMs === 'number' ? body.intervalMs : undefined,
              enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined
            })
          : null;
        res.statusCode = updated ? 200 : 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: Boolean(updated), workflow: updated }));
      } catch (err: unknown) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: false, error: String(err) }));
      }
      return;
    }

    if (pathname.startsWith('/api/workflows/') && req.method === 'DELETE') {
      if (!this.enforceRole(res, this.resolveRequestWorkspaceRole(req), ['owner', 'admin'], 'delete workflows')) {
        return;
      }
      const wfId = decodeURIComponent(pathname.slice('/api/workflows/'.length)).trim();
      const deleted = wfId ? db.deleteWorkflow(wfId) : false;
      res.statusCode = deleted ? 200 : 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: deleted }));
      return;
    }

    // 11. /api/conversations/compact (POST) - Context Auto-Compaction
    if (pathname === '/api/conversations/compact' && req.method === 'POST') {
      try {
        const body = await this.readJsonBody(req);
        const conversationId = body?.conversationId;
        if (!conversationId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'conversationId is required' }));
          return;
        }

        const messages = db.getMessages(conversationId) || [];
        const result = compactMessages(messages, {
          preserveRecentCount: body?.preserveRecentCount || 6
        });

        if (result.summary) {
          const lastCompactedMsg = messages[result.compactedCount - 1];
          db.saveConversationSummary(
            conversationId,
            result.summary,
            lastCompactedMsg?.id || 'unknown',
            result.compactedCount
          );
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (err: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    // 12. /api/mobile/push-token (POST) - APNs / FCM Push Token Registration
    if (pathname === '/api/mobile/push-token' && req.method === 'POST') {
      try {
        const body = await this.readJsonBody(req);
        if (!body?.deviceId || !body?.token) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'deviceId and token are required' }));
          return;
        }
        globalLiveActivityManager.registerPushToken(body.deviceId, body.token, body.platform || 'ios');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
      } catch (err: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
      return;
    }

    // 13. /api/mobile/live-activity (GET, POST) - Apple Dynamic Island / ActivityKit Sync
    if (pathname === '/api/mobile/live-activity') {
      if (req.method === 'GET') {
        const activities = globalLiveActivityManager.listActivities();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ activities }));
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await this.readJsonBody(req);
          if (!body?.taskId || !body?.agentName) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'taskId and agentName are required' }));
            return;
          }
          const activity = globalLiveActivityManager.createActivity({
            taskId: body.taskId,
            taskTitle: body.taskTitle || 'Autonomous AI Task',
            agentId: body.agentId || 'agent-default',
            agentName: body.agentName,
            conversationId: body.conversationId || 'default'
          });
          res.statusCode = 201;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(activity));
        } catch (err: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err?.message || err) }));
        }
        return;
      }
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: `Not found: ${pathname}` }));
  }

  private proxyExternalUrl(targetUrl: string, clientRes: http.ServerResponse): void {
    try {
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'https:' ? https : http;

      const req = client.get(
        targetUrl,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          }
        },
        (upstreamRes) => {
          const headers = { ...upstreamRes.headers };
          delete headers['x-frame-options'];
          delete headers['content-security-policy'];
          delete headers['content-security-policy-report-only'];

          if (
            upstreamRes.statusCode &&
            upstreamRes.statusCode >= 300 &&
            upstreamRes.statusCode < 400 &&
            headers.location
          ) {
            let fullRedirect = headers.location;
            try {
              fullRedirect = new URL(headers.location, targetUrl).href;
            } catch {}
            headers.location = `/api/proxy?url=${encodeURIComponent(fullRedirect)}`;
            clientRes.writeHead(upstreamRes.statusCode, headers);
            clientRes.end();
            return;
          }

          clientRes.writeHead(upstreamRes.statusCode || 200, headers);
          upstreamRes.pipe(clientRes);
        }
      );

      req.on('error', (err) => {
        clientRes.statusCode = 502;
        clientRes.end(`Proxy error: ${err.message}`);
      });
    } catch (e: any) {
      clientRes.statusCode = 500;
      clientRes.end(`Proxy exception: ${e.message}`);
    }
  }

  private sendFileErrorResponse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    statusCode: number,
    title: string,
    description: string,
    _pathname: string
  ): void {
    res.statusCode = statusCode;
    res.setHeader('Cache-Control', 'no-store');
    const accept = String(req.headers.accept || '');
    if (!accept.includes('text/html')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: description }));
      return;
    }

    const esc = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const safeTitle = esc(title);
    const safeDesc = esc(description);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Error ${statusCode} - ${safeTitle} | Employee Agents</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; flex-direction: column;
      background: #091116 radial-gradient(ellipse 65% 40% at 50% 0%, rgba(0,168,132,0.12), transparent 65%);
      color: #e9edef; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    main {
      flex: 1; max-width: 560px; width: 100%; margin: 0 auto; padding: 64px 20px;
      display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center;
    }
    .code { font-size: 80px; font-weight: 700; letter-spacing: -0.04em; color: #22303a; line-height: 1; }
    .eyebrow { margin-top: 20px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; color: #00a884; }
    h1 { margin: 8px 0 0; font-size: 32px; font-weight: 600; color: #f0f4f7; letter-spacing: -0.02em; }
    p { margin: 12px 0 0; font-size: 14px; line-height: 1.6; color: #8696a0; max-width: 440px; }
    .actions { margin-top: 28px; display: flex; gap: 12px; flex-wrap: wrap; justify-content: center; }
    .btn {
      display: inline-flex; align-items: center; padding: 10px 20px; border-radius: 12px;
      font-size: 13px; font-weight: 600; text-decoration: none; transition: opacity 0.15s;
    }
    .btn-primary { background: #00a884; color: #0b141a; }
    .btn-secondary { background: #101a21; color: #e9edef; border: 1px solid #22303a; }
    .btn:hover { opacity: 0.9; }
  </style>
</head>
<body>
  <main>
    <div class="code">${statusCode}</div>
    <div class="eyebrow">Error ${statusCode}</div>
    <h1>${safeTitle}</h1>
    <p>${safeDesc}</p>
    <div class="actions">
      <a class="btn btn-primary" href="/workspace">Open Workspace</a>
      <a class="btn btn-secondary" href="/">Back to Home</a>
    </div>
  </main>
</body>
</html>`);
  }

  private async sendOssLandingPage(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = forwardedProto === 'https' ? 'https' : 'http';
    const hostHeader = String(req.headers.host || `localhost:${this.port}`).trim();
    const engineOrigin = `${proto}://${hostHeader}`;
    const lanHost = detectLocalNetworkHost();
    const qrOrigin =
      process.env.PUBLIC_URL?.trim().replace(/\/+$/, '') ||
      (lanHost && (hostHeader.startsWith('localhost') || hostHeader.startsWith('127.0.0.1'))
        ? `http://${lanHost}:${this.port}`
        : engineOrigin);

    const escapeHtml = (v: string) =>
      v
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const encodeConnectToken = (url: string) => Buffer.from(url, 'utf8').toString('base64url');
    const safeOrigin = escapeHtml(engineOrigin);
    const safeQrOrigin = escapeHtml(qrOrigin);
    const connectHref = `https://employee-agents.com/connect?t=${encodeConnectToken(engineOrigin)}`;
    const qrConnectHref = `https://employee-agents.com/connect?t=${encodeConnectToken(qrOrigin)}`;

    const accept = String(req.headers.accept || '');
    if (accept.includes('application/json') && !accept.includes('text/html')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          status: 'ok',
          edition: 'oss',
          service: 'Employee Agents Open-Source Engine',
          engineUrl: engineOrigin,
          connectUrl: connectHref
        })
      );
      return;
    }

    let qrSvg = '';
    try {
      qrSvg = await QRCode.toString(qrConnectHref, {
        type: 'svg',
        margin: 1,
        width: 196,
        color: { dark: '#0c1317', light: '#ffffff' }
      });
    } catch {
      qrSvg = '';
    }

    const brandLogoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 492 525" width="28" height="30" fill="none" role="img" aria-label="Employee Agents"><g stroke="#14532D" stroke-width="3"><rect x="236" y="48" width="20" height="46" fill="#22C55E"/><circle cx="246" cy="29" r="27" fill="#22C55E"/><ellipse cx="26" cy="295" rx="24" ry="54" fill="#22C55E"/><ellipse cx="466" cy="295" rx="24" ry="54" fill="#22C55E"/><circle cx="246" cy="295" r="222" fill="#22C55E"/></g><rect x="86" y="178" width="320" height="232" rx="116" fill="#157343"/><rect x="156" y="252" width="48" height="84" rx="24" fill="#FFFFFF"/><rect x="288" y="252" width="48" height="84" rx="24" fill="#FFFFFF"/></svg>`;

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Employee Agents Engine</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      background: #0b141a;
      color: #e9edef;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 32px;
      border-bottom: 1px solid #202c33;
      background: #111b21;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 48px 24px;
    }
    .layout {
      width: 100%;
      max-width: 820px;
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(240px, 0.85fr);
      gap: 48px;
      align-items: start;
    }
    h1 {
      margin: 0 0 14px;
      font-size: clamp(26px, 4vw, 34px);
      line-height: 1.15;
      letter-spacing: -0.03em;
      font-weight: 650;
    }
    .lead {
      margin: 0 0 28px;
      font-size: 15px;
      line-height: 1.6;
      color: #8696a0;
    }
    .label {
      display: block;
      margin-bottom: 8px;
      font-size: 12px;
      font-weight: 500;
      color: #aebac1;
    }
    .endpoint-row {
      display: flex;
      gap: 8px;
      margin-bottom: 18px;
    }
    .addr {
      flex: 1;
      min-width: 0;
      min-height: 44px;
      display: flex;
      align-items: center;
      padding: 0 14px;
      border-radius: 8px;
      border: 1px solid #2a3942;
      background: #111b21;
      color: #e9edef;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 13px;
      overflow-x: auto;
      white-space: nowrap;
    }
    .copy-btn {
      min-height: 44px;
      padding: 0 14px;
      border-radius: 8px;
      border: 1px solid #2a3942;
      background: #111b21;
      color: #e9edef;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .copy-btn:hover { background: #202c33; border-color: #3b4a54; }
    .copy-btn:focus-visible { outline: 2px solid #00a884; outline-offset: 2px; }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 14px;
    }
    .cta {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      padding: 0 22px;
      border-radius: 8px;
      background: #00a884;
      color: #0b141a;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .cta:hover { background: #06cf9c; }
    .cta:focus-visible { outline: 2px solid #00a884; outline-offset: 2px; }
    .meta-grid {
      margin-top: 32px;
      padding-top: 20px;
      border-top: 1px solid #202c33;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 16px;
    }
    .meta-item dt {
      font-size: 11px;
      color: #8696a0;
      margin-bottom: 4px;
    }
    .meta-item dd {
      margin: 0;
      font-size: 13px;
      font-weight: 600;
      color: #e9edef;
    }
    .meta-links {
      margin-top: 18px;
      display: flex;
      gap: 16px;
      font-size: 12px;
    }
    .meta-links a {
      color: #8696a0;
      text-decoration: none;
    }
    .meta-links a:hover { color: #e9edef; text-decoration: underline; }
    .qr-panel {
      border-left: 1px solid #202c33;
      padding-left: 36px;
    }
    .qr-title {
      margin: 0 0 6px;
      font-size: 14px;
      font-weight: 600;
    }
    .qr-sub {
      margin: 0 0 16px;
      font-size: 12px;
      line-height: 1.5;
      color: #8696a0;
    }
    .qr-frame {
      display: inline-block;
      padding: 12px;
      border-radius: 12px;
      background: #ffffff;
      line-height: 0;
    }
    .qr-frame svg { display: block; width: 184px; height: 184px; }
    .qr-url {
      margin-top: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      color: #8696a0;
      word-break: break-all;
    }
    @media (max-width: 720px) {
      header { padding: 14px 20px; }
      main { padding: 28px 20px; }
      .layout { grid-template-columns: 1fr; gap: 32px; }
      .qr-panel { border-left: none; border-top: 1px solid #202c33; padding-left: 0; padding-top: 28px; }
      .meta-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">${brandLogoSvg}<span>Employee Agents Engine</span></div>
  </header>
  <main>
    <div class="layout">
      <section>
        <h1>Local engine is running</h1>
        <p class="lead">Your API keys, SQLite workspace database, and isolated browser sessions stay on this machine. Connect this endpoint to the official Employee Agents web app to open your workspace.</p>
        <span class="label">Engine endpoint</span>
        <div class="endpoint-row">
          <code class="addr" id="engine-url">${safeOrigin}</code>
          <button type="button" class="copy-btn" id="copy-btn">Copy</button>
        </div>
        <div class="actions">
          <a class="cta" href="${connectHref}">Connect in Employee Agents</a>
        </div>
        <dl class="meta-grid">
          <div class="meta-item"><dt>Edition</dt><dd>Open Source</dd></div>
          <div class="meta-item"><dt>License</dt><dd>MIT</dd></div>
          <div class="meta-item"><dt>Data</dt><dd>Local only</dd></div>
        </dl>
        <div class="meta-links">
          <a href="/admin">User Admin Console</a>
          <a href="/api/health">Health JSON</a>
          <a href="/api/meta">Metadata JSON</a>
        </div>
      </section>
      <aside class="qr-panel">
        <h2 class="qr-title">Pair with mobile</h2>
        <p class="qr-sub">Scan this code from your phone on the same network to link this engine to your account.</p>
        ${qrSvg ? `<div class="qr-frame">${qrSvg}</div>` : ''}
        <div class="qr-url">${safeQrOrigin}</div>
      </aside>
    </div>
  </main>
  <script>
    (function () {
      var btn = document.getElementById('copy-btn');
      var urlEl = document.getElementById('engine-url');
      if (!btn || !urlEl) return;
      btn.addEventListener('click', function () {
        var text = urlEl.textContent || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            btn.textContent = 'Copied';
            setTimeout(function () { btn.textContent = 'Copy'; }, 1800);
          });
        }
      });
    })();
  </script>
</body>
</html>`);
  }

  private isOssAdminEnabled(): boolean {
    return this.edition === 'oss' || Boolean(this.extensions?.resolveExternalAdminIdentity);
  }

  private async mirrorVaultGatewayToAdminStore(
    req: http.IncomingMessage,
    event: Parameters<OssUserStore['syncGatewayFromVault']>[0]
  ): Promise<void> {
    if (!this.isOssAdminEnabled()) return;
    try {
      const store = this.extensions?.resolveAdminStore
        ? await this.extensions.resolveAdminStore(req)
        : await this.getOssUserStore();
      if (!store) return;
      await store.syncGatewayFromVault(event);
    } catch {
      // Best-effort mirror; never fail vault operations if PostgreSQL is unavailable
    }
  }

  private async getOssUserStore(): Promise<OssUserStore | null> {
    if (this.ossUserStore) return this.ossUserStore;
    if (!this.ossUserStoreInitPromise) {
      this.ossUserStoreInitPromise = (async () => {
        const pool = createOssPgPoolFromEnv();
        if (!pool) return null;
        const store = new OssUserStore(pool);
        await store.ensureSchema();
        this.ossUserStore = store;
        return store;
      })().catch((err) => {
        this.ossUserStoreInitPromise = null;
        throw err;
      });
    }
    return this.ossUserStoreInitPromise;
  }

  private serveOssAdminStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    const adminRoot = this.ossAdminUiDir;
    const indexPath = path.join(adminRoot, 'index.html');
    if (!fs.existsSync(indexPath)) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!DOCTYPE html><html><body style="font-family:system-ui,sans-serif;padding:32px"><h1>OSS User Admin UI Not Built</h1><p>Run <code>npm run engine:build</code> to compile <code>apps/engine/dist/admin-ui</code>.</p></body></html>'
      );
      return;
    }

    const relativeSubpath = pathname.replace(/^\/admin\/?/, '');
    if (relativeSubpath) {
      const candidate = path.resolve(adminRoot, relativeSubpath);
      if (!isPathWithinDirectory(candidate, adminRoot)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        res.setHeader('Content-Type', contentType);
        if (relativeSubpath.startsWith('assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
        fs.createReadStream(candidate).pipe(res);
        return;
      }
    }

    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      fs.createReadStream(indexPath).pipe(res);
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Not found', edition: 'oss' }));
  }

  private sendOssIdeConnectPage(req: http.IncomingMessage, res: http.ServerResponse): void {
    const parsedUrl = new URL(req.url || '/ide-connect', 'http://localhost');
    const code = (parsedUrl.searchParams.get('code') || '').trim();
    const safeCode = code.replace(/[^a-zA-Z0-9_-]/g, '');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Connect IDE — Employee Agents Engine</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b141a;color:#e9edef;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px}
    .card{width:100%;max-width:420px;background:#111b21;border:1px solid #222d34;border-radius:16px;padding:28px;text-align:center}
    h1{font-size:18px;margin:0 0 8px}
    p{font-size:13px;color:#8696a0;margin:0 0 20px;line-height:1.5}
    .code{font-family:monospace;font-size:13px;background:#0b141a;border:1px solid #2a3942;border-radius:10px;padding:10px;margin-bottom:20px;color:#00a884;word-break:break-all}
    button{width:100%;padding:11px 16px;border-radius:10px;border:none;background:#00a884;color:#111b21;font-weight:600;font-size:14px;cursor:pointer}
    button:disabled{opacity:.5;cursor:not-allowed}
    .status{margin-top:14px;font-size:13px;min-height:20px}
    .ok{color:#00a884}.err{color:#f87171}
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect IDE Extension</h1>
    <p>Approve this request to pair VS Code or Antigravity IDE with your local Employee Agents Engine.</p>
    <div class="code">${safeCode || 'Missing authorization code'}</div>
    <button id="approveBtn" ${safeCode ? '' : 'disabled'}>Approve &amp; Connect IDE</button>
    <div id="status" class="status"></div>
  </div>
  <script>
    const btn = document.getElementById('approveBtn');
    const statusEl = document.getElementById('status');
    const code = ${JSON.stringify(safeCode)};
    btn?.addEventListener('click', async () => {
      if (!code) return;
      btn.disabled = true;
      btn.textContent = 'Connecting...';
      statusEl.textContent = '';
      try {
        const res = await fetch('/api/ide/auth/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to approve IDE connection.');
        statusEl.className = 'status ok';
        statusEl.textContent = 'Connected! You can return to your IDE now.';
        btn.textContent = 'Connected';
      } catch (e) {
        statusEl.className = 'status err';
        statusEl.textContent = e && e.message ? e.message : 'Approval failed.';
        btn.disabled = false;
        btn.textContent = 'Approve & Connect IDE';
      }
    });
  </script>
</body>
</html>`);
  }

  private serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    if (this.isOssAdminEnabled() && (pathname === '/admin' || pathname.startsWith('/admin/'))) {
      this.serveOssAdminStatic(req, res, pathname);
      return;
    }

    if (this.edition === 'oss') {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        void this.sendOssLandingPage(req, res);
        return;
      }
      if (req.method === 'GET' && pathname === '/ide-connect') {
        this.sendOssIdeConnectPage(req, res);
        return;
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Not found', edition: 'oss' }));
      return;
    }

    if (!fs.existsSync(this.staticDir)) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!DOCTYPE html><html><body><h1>Employee Agents Backend Ready</h1><p>Frontend assets not found in <code>dist/</code>. Run <code>npm run build</code> first.</p></body></html>`);
      return;
    }

    let filePath = path.join(this.staticDir, pathname === '/' ? 'index.html' : pathname);

    // Prevent directory traversal (including sibling prefix bypass)
    if (!isPathWithinDirectory(filePath, this.staticDir)) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // SPA fallback: return index.html for GET navigation (never cache so dynamic routes like /files/ are not poisoned)
    const indexPath = path.join(this.staticDir, 'index.html');
    if (req.method === 'GET' && fs.existsSync(indexPath)) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      fs.createReadStream(indexPath).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          status: 'ok',
          edition: this.edition,
          service: 'Employee Agents Engine'
        })
      );
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  }
}

// Direct Execution Entrypoint
if (
  !process.env.__ENGINE_BUNDLED__ &&
  import.meta.url === `file://${process.argv[1]}`
) {
  const server = new StandaloneServer();
  server.start().catch((err) => {
    console.error('[server] Fatal start error:', err);
    process.exit(1);
  });

  const shutdown = async () => {
    console.log('[server] Shutting down gracefully...');
    await server.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

