import type http from 'node:http';
import type { OssUserRecord, OssUserStore, PlatformGatewayOption } from './oss-user-store';
import type { AuthIdentity, WorkspaceRole } from '@employee-agents/contracts/auth';
import type { AIGatewayPublic } from '@employee-agents/contracts/types';
import type { WorkspaceDatabase } from '../core/db';
import type { FileManager } from '../core/file/file-manager';
import type { VaultManager } from '../core/vault/vault-manager';
import type { ExecutionDatabase } from '../service/db/database';
import type { RunEngine } from '../service/runtime/run-engine';
import type { RecoveryManager } from '../service/runtime/recovery';

/**
 * Neutral extension surface of the engine. The engine runs as a single-owner server by default;
 * a host application may plug in additional behavior through these hooks.
 */

export interface WorkspaceScope {
  ownerUserId: string;
  workspaceId: string;
  workspaceRoot: string;
  db: WorkspaceDatabase;
  fileManager: FileManager;
  vault: VaultManager;
  memoryPath: string;
  executionDb: ExecutionDatabase;
  runEngine: RunEngine;
  recoveryManager: RecoveryManager;
}

export interface ScopeBinding {
  ownerUserId: string;
  workspaceId: string;
}

export interface ScopeRegistry {
  getWorkspaceRuntime(ownerUserId: string, workspaceId: string): WorkspaceScope;
  listActiveWorkspaceRuntimes(): WorkspaceScope[];
}

export interface DeviceBindingStore {
  getBinding(deviceId: string): ScopeBinding | null;
  bindDevice(deviceId: string, binding: ScopeBinding): void;
  removeDevice(deviceId: string): void;
}

export interface ManagedUpstreamTarget {
  upstreamProvider: string;
  baseUrl: string;
  upstreamModel: string;
  apiKey: string;
  apiFormat?: 'auto' | 'chat_completions' | 'responses';
}

export interface ManagedCompletionReport {
  success: boolean;
  error?: string;
  usage?: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
  } | null;
  promptLength: number;
  contentLength: number;
  clientIp?: string;
}

export type ManagedResolution =
  | { ok: false; error: string }
  | {
      ok: true;
      target: ManagedUpstreamTarget;
      fallbacks: ManagedUpstreamTarget[];
      promptGuard: string;
      settle: (report: ManagedCompletionReport) => void;
    };

/**
 * Resolves gateways whose upstream credentials and quota are owned by the host application
 * instead of the user's own vault.
 */
export interface ManagedProvider {
  readonly providerId: string;
  isManagedGateway(gateway: { provider: string; baseUrl?: string }): boolean;
  isSupportedProvider(provider: string | undefined): boolean;
  isAllowedGatewayUrl(baseUrl: string | undefined): boolean;
  normalizedBaseUrl(): string;
  listAvailableModelIds(ownerUserId: string): Promise<Set<string>>;
  listAvailableModelNames?(ownerUserId: string): Promise<Map<string, string>>;
  resolve(params: {
    model: string;
    ownerUserId: string;
    mode: 'turn' | 'chat';
  }): Promise<ManagedResolution>;
  isQuotaBlockError(message: string): boolean;
  isUnavailableError(message: string): boolean;
}

export function syncManagedGatewaysWithCatalog<
  T extends { provider: string; baseUrl?: string; model: string; name: string }
>(
  gateways: T[],
  managedProvider: Pick<ManagedProvider, 'isManagedGateway'>,
  activeIds: Set<string>,
  liveNames?: Map<string, string>
): T[] {
  const result: T[] = [];
  for (const gw of gateways) {
    if (!managedProvider.isManagedGateway(gw)) {
      result.push(gw);
      continue;
    }
    if (!activeIds.has(gw.model)) {
      continue;
    }
    const freshName = liveNames?.get(gw.model)?.trim();
    result.push(freshName && freshName !== gw.name ? { ...gw, name: freshName } : gw);
  }
  return result;
}

let registeredManagedProvider: ManagedProvider | null = null;

export function registerManagedProvider(provider: ManagedProvider | null): void {
  registeredManagedProvider = provider;
}

export function getManagedProvider(): ManagedProvider | null {
  return registeredManagedProvider;
}

export function isManagedGateway(gateway: { provider: string; baseUrl?: string }): boolean {
  return registeredManagedProvider?.isManagedGateway(gateway) ?? false;
}

export interface ScopedRequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  pathname: string;
  scope: WorkspaceScope | null;
  db: WorkspaceDatabase;
  activeDataRoot: string;
  globalDataDir: string;
  ownerUserId: string;
  requesterUserId: string;
  role: WorkspaceRole;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
  getClientIp: (req: http.IncomingMessage) => string;
  broadcastUpdate: (reason: string) => void;
}

export interface ExternalAdminIdentity {
  externalId: string;
  email: string;
  name: string;
  role: 1 | 2 | 3;
}

export interface ExternalUserDirectory {
  mode: 'workspace';
  listUsers(req: http.IncomingMessage): Promise<OssUserRecord[]>;
  getUser(req: http.IncomingMessage, userId: string): Promise<OssUserRecord | null>;
  inviteOrCreateUser(
    req: http.IncomingMessage,
    input: { email: string; role: 1 | 2 | 3 }
  ): Promise<{
    user?: OssUserRecord;
    inviteUrl?: string;
    invitedEmail?: string;
    alreadyMember?: boolean;
    emailSent?: boolean;
    emailError?: string;
  }>;
  updateUserRole(
    req: http.IncomingMessage,
    targetUserId: string,
    role: 1 | 2 | 3
  ): Promise<OssUserRecord>;
  removeUser(req: http.IncomingMessage, targetUserId: string): Promise<void>;
}

export interface EngineExtensions {
  scopes?: ScopeRegistry;
  bindings?: DeviceBindingStore;
  resolveScope?: (req: http.IncomingMessage) => WorkspaceScope | null;
  resolveDeviceWorkspaceId?: (deviceId: string) => string | null;
  resolveWorkspaceRoot?: (workspaceId: string) => string | null;
  resolveRole?: (req: http.IncomingMessage) => WorkspaceRole | null;
  resolveRequesterUserId?: (req: http.IncomingMessage) => string | null;
  resolveExternalAdminIdentity?: (
    req: http.IncomingMessage
  ) => ExternalAdminIdentity | null | Promise<ExternalAdminIdentity | null>;
  resolveAdminStore?: (req: http.IncomingMessage) => Promise<OssUserStore | null>;
  resolvePlatformGateways?: (req: http.IncomingMessage) => Promise<PlatformGatewayOption[]>;
  externalUserDirectory?: ExternalUserDirectory;
  enforceRole?: (
    res: http.ServerResponse,
    role: WorkspaceRole,
    allowedRoles: readonly WorkspaceRole[],
    actionLabel: string
  ) => boolean;
  transformGateways?: (gateways: AIGatewayPublic[], role: WorkspaceRole) => AIGatewayPublic[];
  verifyBearerToken?: (token: string) => AuthIdentity | null;
  getDefaultOwnerUserId?: () => string | undefined;
  resolvePairingBinding?: (pinCode: string) => ScopeBinding | null;
  handleScopedRequest?: (ctx: ScopedRequestContext) => Promise<boolean>;
  beforeLibraryRead?: () => Promise<void>;
  canManageRestrictedExtensions?: () => boolean;
}

export interface SessionSearchScopeParams {
  db: WorkspaceDatabase;
  agentId?: string;
  currentConversationId: string;
  workspaceRoot?: string;
}

export type SessionSearchScopeResolver = (params: SessionSearchScopeParams) => string[];

export interface RoutinePolicy {
  allowChannelTarget: boolean;
  maxRoutines: number;
}

export type RoutinePolicyResolver = (params: {
  workspaceRoot?: string;
  agentId: string;
}) => RoutinePolicy;

export type SharedMemoryProvider = (params: {
  workspaceRoot?: string;
  query?: string;
}) => string;

export interface RoleToolPolicyDecision {
  allowed: boolean;
  reason?: string;
}

export type RoleToolPolicyResolver = (params: {
  workspaceRoot?: string;
  role?: WorkspaceRole | string;
  toolName: string;
}) => RoleToolPolicyDecision;

let sessionSearchScopeResolver: SessionSearchScopeResolver | null = null;
let routinePolicyResolver: RoutinePolicyResolver | null = null;
let sharedMemoryProvider: SharedMemoryProvider | null = null;
let roleToolPolicyResolver: RoleToolPolicyResolver | null = null;

export function registerSessionSearchScopeResolver(resolver: SessionSearchScopeResolver | null): void {
  sessionSearchScopeResolver = resolver;
}

export function resolveSessionSearchScope(params: SessionSearchScopeParams): string[] {
  if (!sessionSearchScopeResolver) {
    return [params.currentConversationId];
  }
  const resolved = sessionSearchScopeResolver(params);
  return resolved.length > 0 ? resolved : [params.currentConversationId];
}

export function registerRoutinePolicyResolver(resolver: RoutinePolicyResolver | null): void {
  routinePolicyResolver = resolver;
}

export function resolveRoutinePolicy(params: {
  workspaceRoot?: string;
  agentId: string;
}): RoutinePolicy {
  return routinePolicyResolver
    ? routinePolicyResolver(params)
    : { allowChannelTarget: false, maxRoutines: 3 };
}

export function registerSharedMemoryProvider(provider: SharedMemoryProvider | null): void {
  sharedMemoryProvider = provider;
}

export function getSharedMemoryBlock(params: {
  workspaceRoot?: string;
  query?: string;
}): string {
  return sharedMemoryProvider ? sharedMemoryProvider(params) : '';
}

export function registerRoleToolPolicyResolver(resolver: RoleToolPolicyResolver | null): void {
  roleToolPolicyResolver = resolver;
}

export function checkRoleToolPolicy(params: {
  workspaceRoot?: string;
  role?: WorkspaceRole | string;
  toolName: string;
}): RoleToolPolicyDecision {
  return roleToolPolicyResolver ? roleToolPolicyResolver(params) : { allowed: true };
}

export interface ExternalToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ExternalToolProvider {
  listToolsForContext: (params: { workspaceRoot?: string; userId?: string }) => Promise<ExternalToolSpec[]>;
  executeTool: (params: {
    workspaceRoot?: string;
    userId?: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
}

const GLOBAL_EXTERNAL_TOOL_PROVIDER_KEY = '__employeeAgentsExternalToolProvider';

export function registerExternalToolProvider(provider: ExternalToolProvider | null): void {
  (globalThis as Record<string, unknown>)[GLOBAL_EXTERNAL_TOOL_PROVIDER_KEY] = provider;
}

export function getExternalToolProvider(): ExternalToolProvider | null {
  return (
    ((globalThis as Record<string, unknown>)[GLOBAL_EXTERNAL_TOOL_PROVIDER_KEY] as
      | ExternalToolProvider
      | null
      | undefined) ?? null
  );
}

export type { WorkspaceRole };
