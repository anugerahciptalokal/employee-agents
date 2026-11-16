import type http from 'node:http';
import type {
  CloudAuthResponse,
  CloudUserProfile,
  WorkspaceRole
} from '@employee-agents/contracts/auth';
import type { PlatformAiModelPublic, PlatformAiUpstreamProvider } from '@employee-agents/contracts/types';
import type { WorkspaceDatabase } from '../core/db';
import type { FileManager } from '../core/file/file-manager';
import type { VaultManager } from '../core/vault/vault-manager';
import type { ExecutionDatabase } from '../service/db/database';
import type { RunEngine } from '../service/runtime/run-engine';
import type { RecoveryManager } from '../service/runtime/recovery';

export interface WorkspaceRuntimeContextLike {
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

export interface TenantRuntimePoolLike {
  getWorkspaceRuntime(ownerUserId: string, workspaceId: string): WorkspaceRuntimeContextLike;
  listActiveWorkspaceRuntimes(): WorkspaceRuntimeContextLike[];
  evictOwner(ownerUserId: string): void;
  closeAll?(): void;
}

export interface DeviceTenantBinding {
  ownerUserId: string;
  workspaceId: string;
}

export interface DeviceTenantRegistryLike {
  getBinding(deviceId: string): DeviceTenantBinding | null;
  bindDevice(deviceId: string, binding: DeviceTenantBinding): void;
  removeDevice(deviceId: string): void;
}

export interface PublishedStoreSkill {
  id: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  skillMarkdown: string;
  createdAt: number;
}

export interface PublishedStoreAgent {
  id: string;
  slug: string;
  name: string;
  role: string;
  description: string;
  category: string;
  systemPrompt: string;
  instructionsMarkdown: string;
  skillSlugs: string[];
  skills: PublishedStoreSkill[];
  createdAt: number;
}

export interface PlatformAiManagerLike {
  listPublicCatalogForUser(userId: string): PlatformAiModelPublic[];
  resolveModelForExecution(idOrName: string): {
    id: string;
    upstreamProvider: PlatformAiUpstreamProvider;
    baseUrl: string;
    upstreamModel: string;
    apiKey: string;
  } | null;
  checkModelQuota(userId: string, modelId: string): { allowed: boolean; error?: string };
  recordModelUsage(params: {
    userId: string;
    modelId: string;
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens: number;
  }): unknown;
}

export interface OwnerBackupServiceLike {
  assertOwnerAccess(params: {
    requesterUserId?: string;
    ownerUserId?: string;
    workspaceRole?: string;
  }): void;
  getBackupStatus(ownerUserId: string): unknown;
  createBackupBuffer(ownerUserId: string): Promise<{
    fileName: string;
    buffer: Buffer;
  }>;
}

export interface StoreCatalogRouteContextLike {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  workspaceRoot: string;
  db: WorkspaceDatabase;
  adminCatalogClient?: CatalogBridgeClient;
  defaultModel?: string;
  onAgentCreated?: (agentId: string) => void;
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>;
}

export type StoreCatalogRequestHandler = (ctx: StoreCatalogRouteContextLike) => Promise<boolean>;

export interface CloudControlPlaneManagerLike {
  verifyCloudToken(token: string): CloudUserProfile | null;
  getWorkspaceOwnerId(workspaceId: string): string | null;
  getUserWorkspaceRole(userId: string, workspaceId: string): WorkspaceRole | null;
  issueTokenForUserId(userId: string): string | null;
  ensureReviewAccount(email: string): CloudUserProfile;
  login(email: string, password: string): CloudAuthResponse;
  deleteAccount(userId: string): { success: boolean };
}

export interface CloudControlPlaneBridge {
  manager: CloudControlPlaneManagerLike;
  handleRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ) => Promise<boolean>;
}

export interface CatalogUpstreamTarget {
  upstreamProvider: string;
  baseUrl: string;
  upstreamModel: string;
  apiKey: string;
}

export type CatalogResolveResult =
  | {
      found: true;
      allowed: true;
      catalogId: string;
      slug: string;
      displayName: string;
      upstreamProvider: string;
      baseUrl: string;
      upstreamModel: string;
      apiKey: string;
      fallbacks?: CatalogUpstreamTarget[];
    }
  | {
      found: true;
      allowed: false;
      blockedBy?: string | null;
      resetsAt?: number | null;
      resetsInSeconds?: number;
      error: string;
    }
  | {
      found: false;
    };

export interface CatalogBridgeClient {
  isConfigured(): boolean;
  invalidateResolveCache(modelSlug: string, userId: string): void;
  invalidateUserResolveCache(userId: string): void;
  listPublicCatalogForUser(userId: string): Promise<PlatformAiModelPublic[]>;
  resolveForExecution(modelSlug: string, userId: string): Promise<CatalogResolveResult>;
  fetchWorkspaceStorageLimitBytes(): Promise<number>;
  getCachedWorkspaceStorageLimitBytes?(): number;
  listPublishedStoreSkills(): Promise<PublishedStoreSkill[]>;
  listPublishedStoreAgents(): Promise<PublishedStoreAgent[]>;
  consumeUsage(params: {
    catalogId: string;
    userId: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    clientIp?: string;
  }): Promise<void>;
  recordGatewayErrorLog(params: {
    refId: string;
    userId?: string;
    source: string;
    provider?: string;
    model?: string;
    upstreamStatus?: number | null;
    errorCategory: string;
    rawResponse: string;
    userMessage: string;
    latencyMs?: number | null;
    conversationId?: string | null;
  }): Promise<void>;
}
