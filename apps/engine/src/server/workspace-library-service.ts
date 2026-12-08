import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { getDataLayoutPaths } from '../core/data-root';
import { validatePathBoundary } from '../core/file/security-guard';
import {
  defaultWorkspaceStorageQuotaManager,
  type WorkspaceStorageQuotaManager,
  type WorkspaceStorageUsage
} from './workspace-storage-quota';

export const MAX_LIBRARY_DOWNLOAD_BYTES = 2 * 1024 * 1024; // 2 MB strict cap for non-image binaries
export const MAX_LIBRARY_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB cap for image preview & download
export const MAX_LIBRARY_PREVIEW_TEXT_BYTES = 256 * 1024; // 256 KB text preview cap
export const MAX_LIBRARY_LIST_ITEMS = 1000;

export type LibraryScope = 'workspace' | 'agent' | 'channel';
export type LibraryFileSource = 'agent' | 'channel' | 'artifact' | 'attachment' | 'sandbox';

export interface LibraryFileItem {
  name: string;
  relativePath: string;
  source: LibraryFileSource;
  ownerId: string;
  sizeBytes: number;
  updatedAt: number;
  mimeType: string;
  canDownload: boolean;
  isTextPreviewable: boolean;
  isImagePreviewable: boolean;
}

export class LibraryError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'LibraryError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new LibraryError(400, 'INVALID_TARGET', 'Invalid target identifier.');
  }
  return cleaned;
}

function inferMimeType(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  switch (ext) {
    case '.md':
      return 'text/markdown';
    case '.txt':
    case '.log':
      return 'text/plain';
    case '.json':
      return 'application/json';
    case '.csv':
      return 'text/csv';
    case '.html':
    case '.htm':
      return 'text/html';
    case '.css':
      return 'text/css';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'text/javascript';
    case '.ts':
    case '.tsx':
    case '.jsx':
    case '.py':
    case '.sh':
    case '.yaml':
    case '.yml':
    case '.xml':
    case '.sql':
      return 'text/plain';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
    case '.jfif':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.avif':
      return 'image/avif';
    case '.svg':
      return 'image/svg+xml';
    case '.pdf':
      return 'application/pdf';
    case '.zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

function isTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'image/svg+xml'
  );
}

function isImageMime(mimeType: string): boolean {
  return mimeType.startsWith('image/') && mimeType !== 'image/svg+xml';
}

function collectFilesFromDir(params: {
  rootDir: string;
  source: LibraryFileSource;
  ownerId: string;
  out: LibraryFileItem[];
  maxItems: number;
  skipSubdirs?: Set<string>;
}): void {
  if (!existsSync(params.rootDir) || params.out.length >= params.maxItems) return;
  const stack: string[] = [params.rootDir];
  while (stack.length > 0 && params.out.length < params.maxItems) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (params.out.length >= params.maxItems) break;
      if (current === params.rootDir && params.skipSubdirs?.has(entry.name)) {
        continue;
      }
      const absPath = join(current, entry.name);
      try {
        const st = lstatSync(absPath);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(absPath);
        } else if (st.isFile()) {
          const rel = relative(params.rootDir, absPath).replace(/\\/g, '/');
          const mimeType = inferMimeType(entry.name);
          const imageFile = isImageMime(mimeType);
          const maxBytes = imageFile ? MAX_LIBRARY_IMAGE_BYTES : MAX_LIBRARY_DOWNLOAD_BYTES;
          params.out.push({
            name: entry.name,
            relativePath: rel,
            source: params.source,
            ownerId: params.ownerId,
            sizeBytes: st.size,
            updatedAt: Math.floor(st.mtimeMs),
            mimeType,
            canDownload: st.size <= maxBytes,
            isTextPreviewable: isTextMime(mimeType),
            isImagePreviewable: imageFile && st.size <= MAX_LIBRARY_IMAGE_BYTES
          });
        }
      } catch {
        // Ignore transient entries
      }
    }
  }
}

export class WorkspaceLibraryService {
  private readonly quotaManager: WorkspaceStorageQuotaManager;

  constructor(quotaManager?: WorkspaceStorageQuotaManager) {
    this.quotaManager = quotaManager ?? defaultWorkspaceStorageQuotaManager;
  }

  public getSummary(workspaceRoot: string, forceRecalculate = false): WorkspaceStorageUsage {
    return this.quotaManager.getUsage(workspaceRoot, { forceRecalculate });
  }

  private resolveSourceRoot(params: {
    workspaceRoot: string;
    source: LibraryFileSource;
    targetId?: string;
  }): string {
    const layout = getDataLayoutPaths(resolve(params.workspaceRoot));
    switch (params.source) {
      case 'agent': {
        const safeId = sanitizeSegment(params.targetId || '');
        return resolve(layout.agentsDir, safeId, 'workspace');
      }
      case 'channel': {
        const safeId = sanitizeSegment(params.targetId || '');
        return resolve(layout.channelsDir, safeId, 'workspace');
      }
      case 'artifact':
        return layout.storageDir;
      case 'attachment':
        return layout.attachmentsDir;
      case 'sandbox':
        return layout.sandboxesDir;
      default:
        throw new LibraryError(400, 'INVALID_SOURCE', 'Unsupported library file source.');
    }
  }

  private resolveSafeTargetPath(params: {
    workspaceRoot: string;
    source: LibraryFileSource;
    targetId?: string;
    relativePath: string;
  }): { rootDir: string; resolvedPath: string } {
    const rel = (params.relativePath || '').trim();
    if (!rel || rel.startsWith('/') || rel.startsWith('\\')) {
      throw new LibraryError(403, 'PATH_FORBIDDEN', 'Invalid or disallowed file path.');
    }
    const rootDir = this.resolveSourceRoot(params);
    const boundary = validatePathBoundary(rootDir, rel);
    if (!boundary.isSafe || boundary.resolvedPath === rootDir) {
      throw new LibraryError(403, 'PATH_FORBIDDEN', 'Path escapes allowed library boundary.');
    }
    // For flat artifacts in storageDir, prevent traversing into attachments/ or sandboxes/
    if (params.source === 'artifact') {
      const normalized = relative(rootDir, boundary.resolvedPath).replace(/\\/g, '/');
      if (normalized.startsWith('attachments/') || normalized.startsWith('sandboxes/')) {
        throw new LibraryError(403, 'PATH_FORBIDDEN', 'Use attachment/sandbox source for this path.');
      }
    }
    // Fallback to legacy <workspaceRoot>/attachments for files written before storage/attachments migration
    if (params.source === 'attachment' && !existsSync(boundary.resolvedPath)) {
      const legacyAttachmentsRoot = resolve(params.workspaceRoot, 'attachments');
      if (legacyAttachmentsRoot !== rootDir && existsSync(legacyAttachmentsRoot)) {
        const legacyBoundary = validatePathBoundary(legacyAttachmentsRoot, rel);
        if (
          legacyBoundary.isSafe &&
          legacyBoundary.resolvedPath !== legacyAttachmentsRoot &&
          existsSync(legacyBoundary.resolvedPath)
        ) {
          return { rootDir: legacyAttachmentsRoot, resolvedPath: legacyBoundary.resolvedPath };
        }
      }
    }
    return { rootDir, resolvedPath: boundary.resolvedPath };
  }

  private collectScopedAttachments(params: {
    root: string;
    attachmentsDir: string;
    safeId: string;
    out: LibraryFileItem[];
    referencedAttachmentPaths?: string[];
  }): void {
    const seen = new Set(
      params.out.filter((f) => f.source === 'attachment').map((f) => f.relativePath)
    );
    const pushIfNew = (item: LibraryFileItem) => {
      if (seen.has(item.relativePath) || params.out.length >= MAX_LIBRARY_LIST_ITEMS) return;
      seen.add(item.relativePath);
      params.out.push(item);
    };

    const appendFromDir = (dir: string) => {
      if (!existsSync(dir)) return;
      const items: LibraryFileItem[] = [];
      collectFilesFromDir({
        rootDir: dir,
        source: 'attachment',
        ownerId: params.safeId,
        out: items,
        maxItems: MAX_LIBRARY_LIST_ITEMS
      });
      for (const item of items) {
        item.relativePath = `${params.safeId}/${item.relativePath}`;
        pushIfNew(item);
      }
    };

    // 1. Primary storage/attachments/<safeId>
    appendFromDir(resolve(params.attachmentsDir, params.safeId));

    // 2. Legacy <workspaceRoot>/attachments/<safeId>
    const legacyAttachmentsRoot = resolve(params.root, 'attachments');
    if (legacyAttachmentsRoot !== params.attachmentsDir) {
      appendFromDir(resolve(legacyAttachmentsRoot, params.safeId));
    }

    // 3. Retroactive attachments referenced in conversation messages (e.g. legacy ide-screenshots/)
    if (Array.isArray(params.referencedAttachmentPaths)) {
      for (const raw of params.referencedAttachmentPaths) {
        if (params.out.length >= MAX_LIBRARY_LIST_ITEMS) break;
        const normalized = String(raw || '')
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\/+/, '')
          .replace(/^\.data\//, '')
          .replace(/^storage\//, '')
          .replace(/^attachments\//, '');
        if (!normalized || seen.has(normalized)) continue;

        let resolvedAbs: string | null = null;
        const primaryBoundary = validatePathBoundary(params.attachmentsDir, normalized);
        if (
          primaryBoundary.isSafe &&
          primaryBoundary.resolvedPath !== params.attachmentsDir &&
          existsSync(primaryBoundary.resolvedPath)
        ) {
          resolvedAbs = primaryBoundary.resolvedPath;
        } else if (legacyAttachmentsRoot !== params.attachmentsDir && existsSync(legacyAttachmentsRoot)) {
          const legacyBoundary = validatePathBoundary(legacyAttachmentsRoot, normalized);
          if (
            legacyBoundary.isSafe &&
            legacyBoundary.resolvedPath !== legacyAttachmentsRoot &&
            existsSync(legacyBoundary.resolvedPath)
          ) {
            resolvedAbs = legacyBoundary.resolvedPath;
          }
        }
        if (!resolvedAbs) continue;

        try {
          const st = lstatSync(resolvedAbs);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const fileName = basename(resolvedAbs);
          const mimeType = inferMimeType(fileName);
          const imageFile = isImageMime(mimeType);
          const maxBytes = imageFile ? MAX_LIBRARY_IMAGE_BYTES : MAX_LIBRARY_DOWNLOAD_BYTES;
          pushIfNew({
            name: fileName,
            relativePath: normalized,
            source: 'attachment',
            ownerId: params.safeId,
            sizeBytes: st.size,
            updatedAt: Math.floor(st.mtimeMs),
            mimeType,
            canDownload: st.size <= maxBytes,
            isTextPreviewable: isTextMime(mimeType),
            isImagePreviewable: imageFile && st.size <= MAX_LIBRARY_IMAGE_BYTES
          });
        } catch {
          // Ignore transient entries
        }
      }
    }
  }

  public listFiles(params: {
    workspaceRoot: string;
    scope: LibraryScope;
    targetId?: string;
    sourceFilter?: LibraryFileSource | 'all';
    query?: string;
    referencedAttachmentPaths?: string[];
  }): {
    scope: LibraryScope;
    targetId?: string;
    files: LibraryFileItem[];
    summary: WorkspaceStorageUsage;
    maxDownloadBytes: number;
  } {
    const root = resolve(params.workspaceRoot);
    const layout = getDataLayoutPaths(root);
    const files: LibraryFileItem[] = [];

    if (params.scope === 'agent') {
      const safeId = sanitizeSegment(params.targetId || '');
      const agentWs = resolve(layout.agentsDir, safeId, 'workspace');
      collectFilesFromDir({
        rootDir: agentWs,
        source: 'agent',
        ownerId: safeId,
        out: files,
        maxItems: MAX_LIBRARY_LIST_ITEMS
      });
      // Include agent DM conversation attachments (storage, legacy, and message-referenced)
      this.collectScopedAttachments({
        root,
        attachmentsDir: layout.attachmentsDir,
        safeId,
        out: files,
        referencedAttachmentPaths: params.referencedAttachmentPaths
      });
    } else if (params.scope === 'channel') {
      const safeId = sanitizeSegment(params.targetId || '');
      const channelWs = resolve(layout.channelsDir, safeId, 'workspace');
      collectFilesFromDir({
        rootDir: channelWs,
        source: 'channel',
        ownerId: safeId,
        out: files,
        maxItems: MAX_LIBRARY_LIST_ITEMS
      });
      // Include channel conversation attachments (storage, legacy, and message-referenced)
      this.collectScopedAttachments({
        root,
        attachmentsDir: layout.attachmentsDir,
        safeId,
        out: files,
        referencedAttachmentPaths: params.referencedAttachmentPaths
      });
    } else {
      // Workspace scope: aggregate all allowed user/agent/channel/storage files
      if (existsSync(layout.agentsDir)) {
        for (const entry of readdirSync(layout.agentsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          collectFilesFromDir({
            rootDir: resolve(layout.agentsDir, entry.name, 'workspace'),
            source: 'agent',
            ownerId: entry.name,
            out: files,
            maxItems: MAX_LIBRARY_LIST_ITEMS
          });
        }
      }
      if (existsSync(layout.channelsDir)) {
        for (const entry of readdirSync(layout.channelsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          collectFilesFromDir({
            rootDir: resolve(layout.channelsDir, entry.name, 'workspace'),
            source: 'channel',
            ownerId: entry.name,
            out: files,
            maxItems: MAX_LIBRARY_LIST_ITEMS
          });
        }
      }
      collectFilesFromDir({
        rootDir: layout.storageDir,
        source: 'artifact',
        ownerId: 'workspace',
        out: files,
        maxItems: MAX_LIBRARY_LIST_ITEMS,
        skipSubdirs: new Set(['attachments', 'sandboxes'])
      });
      collectFilesFromDir({
        rootDir: layout.attachmentsDir,
        source: 'attachment',
        ownerId: 'workspace',
        out: files,
        maxItems: MAX_LIBRARY_LIST_ITEMS
      });
      // Also include legacy <workspaceRoot>/attachments (e.g. earlier IDE screenshots) without duplicates
      const legacyAttachmentsRoot = resolve(root, 'attachments');
      if (legacyAttachmentsRoot !== layout.attachmentsDir && existsSync(legacyAttachmentsRoot)) {
        const existingAttachmentPaths = new Set(
          files.filter((f) => f.source === 'attachment').map((f) => f.relativePath)
        );
        const legacyItems: LibraryFileItem[] = [];
        collectFilesFromDir({
          rootDir: legacyAttachmentsRoot,
          source: 'attachment',
          ownerId: 'workspace',
          out: legacyItems,
          maxItems: MAX_LIBRARY_LIST_ITEMS
        });
        for (const item of legacyItems) {
          if (!existingAttachmentPaths.has(item.relativePath) && files.length < MAX_LIBRARY_LIST_ITEMS) {
            files.push(item);
          }
        }
      }
      collectFilesFromDir({
        rootDir: layout.sandboxesDir,
        source: 'sandbox',
        ownerId: 'workspace',
        out: files,
        maxItems: MAX_LIBRARY_LIST_ITEMS
      });
    }

    let filtered = files;
    if (params.sourceFilter && params.sourceFilter !== 'all') {
      filtered = filtered.filter((f) => f.source === params.sourceFilter);
    }
    const q = (params.query || '').trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
      );
    }

    filtered.sort((a, b) => b.updatedAt - a.updatedAt);

    return {
      scope: params.scope,
      targetId: params.targetId,
      files: filtered,
      summary: this.quotaManager.getUsage(root),
      maxDownloadBytes: MAX_LIBRARY_DOWNLOAD_BYTES
    };
  }

  public readFile(params: {
    workspaceRoot: string;
    scope: LibraryScope;
    targetId?: string;
    source: LibraryFileSource;
    relativePath: string;
    download: boolean;
  }): {
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    buffer: Buffer;
    truncated: boolean;
  } {
    const { resolvedPath } = this.resolveSafeTargetPath({
      workspaceRoot: params.workspaceRoot,
      source: params.source,
      targetId: params.targetId,
      relativePath: params.relativePath
    });
    if (!existsSync(resolvedPath)) {
      throw new LibraryError(404, 'FILE_NOT_FOUND', 'File not found.');
    }
    const st = statSync(resolvedPath);
    if (!st.isFile()) {
      throw new LibraryError(400, 'NOT_A_FILE', 'Target path is not a file.');
    }
    const fileName = basename(resolvedPath);
    const mimeType = inferMimeType(fileName);
    const imageFile = isImageMime(mimeType);
    const maxBinaryBytes = imageFile ? MAX_LIBRARY_IMAGE_BYTES : MAX_LIBRARY_DOWNLOAD_BYTES;
    const maxBinaryLabel = imageFile ? '15 MB' : '2 MB';

    if (params.download && st.size > maxBinaryBytes) {
      throw new LibraryError(
        413,
        'DOWNLOAD_LIMIT_EXCEEDED',
        `File exceeds the ${maxBinaryLabel} Library download limit (${(st.size / (1024 * 1024)).toFixed(2)} MB).`
      );
    }

    if (!params.download && isTextMime(mimeType) && st.size > MAX_LIBRARY_PREVIEW_TEXT_BYTES) {
      const full = readFileSync(resolvedPath);
      return {
        fileName,
        mimeType,
        sizeBytes: st.size,
        buffer: full.subarray(0, MAX_LIBRARY_PREVIEW_TEXT_BYTES),
        truncated: true
      };
    }

    if (!params.download && !isTextMime(mimeType) && st.size > maxBinaryBytes) {
      throw new LibraryError(
        413,
        'PREVIEW_LIMIT_EXCEEDED',
        `Binary file is too large for inline preview (max ${maxBinaryLabel}).`
      );
    }

    return {
      fileName,
      mimeType,
      sizeBytes: st.size,
      buffer: readFileSync(resolvedPath),
      truncated: false
    };
  }

  public deleteFile(params: {
    workspaceRoot: string;
    scope: LibraryScope;
    targetId?: string;
    source: LibraryFileSource;
    relativePath: string;
  }): { deleted: boolean; freedBytes: number; summary: WorkspaceStorageUsage } {
    const { resolvedPath } = this.resolveSafeTargetPath({
      workspaceRoot: params.workspaceRoot,
      source: params.source,
      targetId: params.targetId,
      relativePath: params.relativePath
    });
    if (!existsSync(resolvedPath)) {
      throw new LibraryError(404, 'FILE_NOT_FOUND', 'File not found.');
    }
    const st = lstatSync(resolvedPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LibraryError(403, 'DELETE_FORBIDDEN', 'Only regular files can be deleted from Library.');
    }
    const freedBytes = st.size;
    rmSync(resolvedPath, { force: true });
    this.quotaManager.invalidate(params.workspaceRoot);
    return {
      deleted: true,
      freedBytes,
      summary: this.quotaManager.getUsage(params.workspaceRoot, { forceRecalculate: true })
    };
  }

  public clearBrowserCache(
    workspaceRoot: string,
    agentId?: string
  ): { freedBytes: number; summary: WorkspaceStorageUsage } {
    const res = this.quotaManager.clearBrowserCache(workspaceRoot, agentId);
    return {
      freedBytes: res.freedBytes,
      summary: this.quotaManager.getUsage(workspaceRoot, { forceRecalculate: true })
    };
  }
}

export const defaultWorkspaceLibraryService = new WorkspaceLibraryService();
