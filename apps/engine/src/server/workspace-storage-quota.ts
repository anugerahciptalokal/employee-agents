import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getDataLayoutPaths } from '../core/data-root';

export const DEFAULT_MAX_WORKSPACE_STORAGE_MB = 500;
export const DEFAULT_MAX_WORKSPACE_STORAGE_BYTES = DEFAULT_MAX_WORKSPACE_STORAGE_MB * 1024 * 1024;

export interface WorkspaceStorageBreakdown {
  agents: number;
  channels: number;
  artifacts: number;
  attachments: number;
  sandboxes: number;
  browserSessions: number;
}

export interface WorkspaceStorageUsage {
  workspaceRoot: string;
  usedBytes: number;
  limitBytes: number;
  remainingBytes: number;
  percentUsed: number;
  breakdown: WorkspaceStorageBreakdown;
  updatedAt: number;
}

export class StorageQuotaExceededError extends Error {
  public readonly code = 'STORAGE_QUOTA_EXCEEDED';
  public readonly usedBytes: number;
  public readonly limitBytes: number;
  public readonly incomingBytes: number;

  constructor(params: { usedBytes: number; limitBytes: number; incomingBytes: number; message?: string }) {
    const usedMb = (params.usedBytes / (1024 * 1024)).toFixed(2);
    const limitMb = (params.limitBytes / (1024 * 1024)).toFixed(2);
    super(
      params.message ||
        `STORAGE_QUOTA_EXCEEDED: Workspace storage limit reached (${usedMb} MB / ${limitMb} MB). Delete unused files in Library or clear browser cache.`
    );
    this.name = 'StorageQuotaExceededError';
    this.usedBytes = params.usedBytes;
    this.limitBytes = params.limitBytes;
    this.incomingBytes = params.incomingBytes;
  }
}

export interface WorkspaceStorageQuotaManagerOptions {
  getLimitBytes?: () => number;
  cacheTtlMs?: number;
}

function sumDirectoryBytesSafe(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(current, entry.name);
      try {
        const st = lstatSync(child);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(child);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch {
        // Ignore transient or disappeared files
      }
    }
  }
  return total;
}

function sumScopedWorkspacesBytes(parentDir: string): number {
  if (!existsSync(parentDir)) return 0;
  let total = 0;
  try {
    const entries = readdirSync(parentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const wsDir = join(parentDir, entry.name, 'workspace');
      total += sumDirectoryBytesSafe(wsDir);
    }
  } catch {
    return total;
  }
  return total;
}

function sumStorageBreakdown(storageDir: string): {
  attachments: number;
  artifacts: number;
  sandboxes: number;
} {
  if (!existsSync(storageDir)) {
    return { attachments: 0, artifacts: 0, sandboxes: 0 };
  }
  let attachments = 0;
  let artifacts = 0;
  let sandboxes = 0;
  try {
    const entries = readdirSync(storageDir, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(storageDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'attachments') {
          attachments += sumDirectoryBytesSafe(child);
        } else if (entry.name === 'sandboxes') {
          sandboxes += sumDirectoryBytesSafe(child);
        } else if (entry.name === 'artifacts') {
          artifacts += sumDirectoryBytesSafe(child);
        } else {
          artifacts += sumDirectoryBytesSafe(child);
        }
      } else if (entry.isFile()) {
        try {
          const st = lstatSync(child);
          if (!st.isSymbolicLink()) {
            artifacts += st.size;
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return { attachments, artifacts, sandboxes };
}

export class WorkspaceStorageQuotaManager {
  private readonly getLimitBytesFn: () => number;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<
    string,
    { breakdown: WorkspaceStorageBreakdown; usedBytes: number; updatedAt: number }
  >();

  constructor(options?: WorkspaceStorageQuotaManagerOptions) {
    this.getLimitBytesFn = options?.getLimitBytes ?? (() => DEFAULT_MAX_WORKSPACE_STORAGE_BYTES);
    this.cacheTtlMs = options?.cacheTtlMs ?? 15_000;
  }

  public getLimitBytes(): number {
    const raw = Number(this.getLimitBytesFn());
    if (!Number.isFinite(raw) || raw <= 0) {
      return DEFAULT_MAX_WORKSPACE_STORAGE_BYTES;
    }
    return Math.floor(raw);
  }

  public invalidate(workspaceRoot: string): void {
    this.cache.delete(resolve(workspaceRoot));
  }

  public recalculate(workspaceRoot: string): WorkspaceStorageUsage {
    const root = resolve(workspaceRoot);
    const layout = getDataLayoutPaths(root);
    const agents = sumScopedWorkspacesBytes(layout.agentsDir);
    const channels = sumScopedWorkspacesBytes(layout.channelsDir);
    const storageStats = sumStorageBreakdown(layout.storageDir);
    const browserSessions = sumDirectoryBytesSafe(layout.browserSessionsDir);

    const breakdown: WorkspaceStorageBreakdown = {
      agents,
      channels,
      artifacts: storageStats.artifacts,
      attachments: storageStats.attachments,
      sandboxes: storageStats.sandboxes,
      browserSessions
    };
    const usedBytes =
      breakdown.agents +
      breakdown.channels +
      breakdown.artifacts +
      breakdown.attachments +
      breakdown.sandboxes +
      breakdown.browserSessions;
    const updatedAt = Date.now();
    this.cache.set(root, { breakdown, usedBytes, updatedAt });
    return this.buildUsage(root, breakdown, usedBytes, updatedAt);
  }

  public getUsage(workspaceRoot: string, options?: { forceRecalculate?: boolean }): WorkspaceStorageUsage {
    const root = resolve(workspaceRoot);
    if (!options?.forceRecalculate) {
      const cached = this.cache.get(root);
      if (cached && Date.now() - cached.updatedAt < this.cacheTtlMs) {
        return this.buildUsage(root, cached.breakdown, cached.usedBytes, cached.updatedAt);
      }
    }
    return this.recalculate(root);
  }

  public recordDelta(
    workspaceRoot: string,
    deltaBytes: number,
    category?: keyof WorkspaceStorageBreakdown
  ): void {
    const root = resolve(workspaceRoot);
    const cached = this.cache.get(root);
    if (!cached) return;
    const nextUsed = Math.max(0, cached.usedBytes + deltaBytes);
    if (category) {
      cached.breakdown[category] = Math.max(0, cached.breakdown[category] + deltaBytes);
    }
    cached.usedBytes = nextUsed;
    cached.updatedAt = Date.now();
  }

  public assertQuota(workspaceRoot: string, incomingBytes: number): WorkspaceStorageUsage {
    const safeIncoming = Math.max(0, Math.floor(incomingBytes));
    let usage = this.getUsage(workspaceRoot);
    if (safeIncoming > 0 && usage.usedBytes + safeIncoming > usage.limitBytes) {
      // Only perform a full synchronous disk scan when cached usage indicates we may exceed quota
      usage = this.getUsage(workspaceRoot, { forceRecalculate: true });
      if (usage.usedBytes + safeIncoming > usage.limitBytes) {
        throw new StorageQuotaExceededError({
          usedBytes: usage.usedBytes,
          limitBytes: usage.limitBytes,
          incomingBytes: safeIncoming
        });
      }
    }
    return usage;
  }

  public clearBrowserCache(
    workspaceRoot: string,
    agentId?: string
  ): { freedBytes: number; clearedPaths: string[] } {
    const root = resolve(workspaceRoot);
    const layout = getDataLayoutPaths(root);
    const sessionsDir = layout.browserSessionsDir;
    if (!existsSync(sessionsDir)) {
      return { freedBytes: 0, clearedPaths: [] };
    }

    const clearedPaths: string[] = [];
    let freedBytes = 0;

    if (agentId && agentId.trim()) {
      const safeAgent = agentId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
      const candidates = [
        join(sessionsDir, `agent-${safeAgent}`),
        join(sessionsDir, safeAgent)
      ];
      for (const target of candidates) {
        if (existsSync(target)) {
          freedBytes += sumDirectoryBytesSafe(target);
          rmSync(target, { recursive: true, force: true });
          clearedPaths.push(target);
        }
      }
    } else {
      const entries = readdirSync(sessionsDir, { withFileTypes: true });
      for (const entry of entries) {
        const target = join(sessionsDir, entry.name);
        if (entry.isDirectory()) {
          freedBytes += sumDirectoryBytesSafe(target);
        } else if (entry.isFile()) {
          try {
            freedBytes += lstatSync(target).size;
          } catch {
            // ignore
          }
        }
        rmSync(target, { recursive: true, force: true });
        clearedPaths.push(target);
      }
    }

    this.invalidate(root);
    return { freedBytes, clearedPaths };
  }

  private buildUsage(
    workspaceRoot: string,
    breakdown: WorkspaceStorageBreakdown,
    usedBytes: number,
    updatedAt: number
  ): WorkspaceStorageUsage {
    const limitBytes = this.getLimitBytes();
    const remainingBytes = Math.max(0, limitBytes - usedBytes);
    const percentUsed = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 1000) / 10) : 100;
    return {
      workspaceRoot,
      usedBytes,
      limitBytes,
      remainingBytes,
      percentUsed,
      breakdown: { ...breakdown },
      updatedAt
    };
  }
}

let globalLimitBytesProvider: () => number = () => DEFAULT_MAX_WORKSPACE_STORAGE_BYTES;

export function setGlobalWorkspaceStorageLimitProvider(provider: () => number): void {
  globalLimitBytesProvider = provider;
}

export const defaultWorkspaceStorageQuotaManager = new WorkspaceStorageQuotaManager({
  getLimitBytes: () => globalLimitBytesProvider()
});
