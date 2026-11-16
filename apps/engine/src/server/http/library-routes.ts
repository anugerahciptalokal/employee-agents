import type http from 'http';
import {
  defaultWorkspaceLibraryService,
  LibraryError,
  type LibraryFileSource,
  type LibraryScope
} from '../workspace-library-service';
import type { CatalogBridgeClient, OwnerBackupServiceLike } from '../catalog-bridge-types';

export interface LibraryAndBackupRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  workspaceRoot: string;
  globalDataDir: string;
  ownerUserId?: string;
  requesterUserId?: string;
  workspaceRole?: string;
  adminCatalogClient?: CatalogBridgeClient;
  ownerBackupService?: OwnerBackupServiceLike;
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function parseScope(raw: string | null): LibraryScope {
  if (raw === 'agent' || raw === 'channel' || raw === 'workspace') return raw;
  return 'workspace';
}

function parseSource(raw: string | null): LibraryFileSource | null {
  if (
    raw === 'agent' ||
    raw === 'channel' ||
    raw === 'artifact' ||
    raw === 'attachment' ||
    raw === 'sandbox'
  ) {
    return raw;
  }
  return null;
}

export async function handleLibraryAndBackupApiRequest(
  ctx: LibraryAndBackupRouteContext
): Promise<boolean> {
  const { req, res, parsedUrl } = ctx;
  const pathname = parsedUrl.pathname;

  if (!pathname.startsWith('/api/library') && !pathname.startsWith('/api/owner/backup')) {
    return false;
  }

  try {
    // Refresh Admin global storage limit on library summary/list requests (non-blocking fallback)
    if (ctx.adminCatalogClient && (pathname === '/api/library/summary' || pathname === '/api/library/files')) {
      await ctx.adminCatalogClient.fetchWorkspaceStorageLimitBytes().catch(() => {});
    }

    // 1. GET /api/library/summary
    if (pathname === '/api/library/summary' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('refresh') === '1';
      const summary = defaultWorkspaceLibraryService.getSummary(ctx.workspaceRoot, force);
      sendJson(res, 200, { success: true, summary });
      return true;
    }

    // 2. GET /api/library/files
    if (pathname === '/api/library/files' && req.method === 'GET') {
      const scope = parseScope(parsedUrl.searchParams.get('scope'));
      const targetId = parsedUrl.searchParams.get('targetId') || undefined;
      const sourceParam = parsedUrl.searchParams.get('source');
      const sourceFilter = sourceParam && sourceParam !== 'all' ? parseSource(sourceParam) ?? 'all' : 'all';
      const query = parsedUrl.searchParams.get('q') || undefined;

      const result = defaultWorkspaceLibraryService.listFiles({
        workspaceRoot: ctx.workspaceRoot,
        scope,
        targetId,
        sourceFilter,
        query
      });
      sendJson(res, 200, { success: true, ...result });
      return true;
    }

    // 3. GET /api/library/file (Preview or Download max 2 MB)
    if (pathname === '/api/library/file' && req.method === 'GET') {
      const scope = parseScope(parsedUrl.searchParams.get('scope'));
      const source = parseSource(parsedUrl.searchParams.get('source'));
      const targetId = parsedUrl.searchParams.get('targetId') || undefined;
      const relativePath = parsedUrl.searchParams.get('path') || '';
      const download = parsedUrl.searchParams.get('download') === '1';

      if (!source) {
        sendJson(res, 400, { success: false, error: 'Missing or invalid file source.' });
        return true;
      }

      const file = defaultWorkspaceLibraryService.readFile({
        workspaceRoot: ctx.workspaceRoot,
        scope,
        targetId,
        source,
        relativePath,
        download
      });

      if (download) {
        const safeName = file.fileName.replace(/["\r\n]/g, '_');
        res.statusCode = 200;
        res.setHeader('Content-Type', file.mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('Content-Length', String(file.buffer.length));
        res.end(file.buffer);
        return true;
      }

      if (file.mimeType.startsWith('image/') && file.mimeType !== 'image/svg+xml') {
        res.statusCode = 200;
        res.setHeader('Content-Type', file.mimeType);
        res.setHeader('Content-Length', String(file.buffer.length));
        res.end(file.buffer);
        return true;
      }

      sendJson(res, 200, {
        success: true,
        fileName: file.fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        truncated: file.truncated,
        content: file.buffer.toString('utf-8')
      });
      return true;
    }

    // 4. DELETE /api/library/file
    if (pathname === '/api/library/file' && req.method === 'DELETE') {
      const scope = parseScope(parsedUrl.searchParams.get('scope'));
      const source = parseSource(parsedUrl.searchParams.get('source'));
      const targetId = parsedUrl.searchParams.get('targetId') || undefined;
      const relativePath = parsedUrl.searchParams.get('path') || '';

      if (!source) {
        sendJson(res, 400, { success: false, error: 'Missing or invalid file source.' });
        return true;
      }

      const deleted = defaultWorkspaceLibraryService.deleteFile({
        workspaceRoot: ctx.workspaceRoot,
        scope,
        targetId,
        source,
        relativePath
      });
      sendJson(res, 200, { success: true, ...deleted });
      return true;
    }

    // 5. DELETE /api/library/browser-cache
    if (pathname === '/api/library/browser-cache' && req.method === 'DELETE') {
      const agentId = parsedUrl.searchParams.get('agentId') || undefined;
      const cleared = defaultWorkspaceLibraryService.clearBrowserCache(ctx.workspaceRoot, agentId);
      sendJson(res, 200, { success: true, ...cleared });
      return true;
    }

    // 6. GET /api/owner/backup/status
    if (pathname === '/api/owner/backup/status' && req.method === 'GET') {
      if (!ctx.ownerBackupService) {
        sendJson(res, 404, { success: false, error: 'Owner backup is not enabled in this edition.' });
        return true;
      }
      ctx.ownerBackupService.assertOwnerAccess({
        requesterUserId: ctx.requesterUserId,
        ownerUserId: ctx.ownerUserId,
        workspaceRole: ctx.workspaceRole
      });
      const status = ctx.ownerBackupService.getBackupStatus(ctx.ownerUserId!);
      sendJson(res, 200, { success: true, status });
      return true;
    }

    // 7. GET /api/owner/backup/download
    if (pathname === '/api/owner/backup/download' && req.method === 'GET') {
      if (!ctx.ownerBackupService) {
        sendJson(res, 404, { success: false, error: 'Owner backup is not enabled in this edition.' });
        return true;
      }
      ctx.ownerBackupService.assertOwnerAccess({
        requesterUserId: ctx.requesterUserId,
        ownerUserId: ctx.ownerUserId,
        workspaceRole: ctx.workspaceRole
      });
      const archive = await ctx.ownerBackupService.createBackupBuffer(ctx.ownerUserId!);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="${archive.fileName}"`);
      res.setHeader('Content-Length', String(archive.buffer.length));
      res.end(archive.buffer);
      return true;
    }

    return false;
  } catch (err) {
    const structuredErr =
      err instanceof LibraryError
        ? err
        : err && typeof err === 'object' && 'statusCode' in err && 'code' in err && err instanceof Error
          ? (err as Error & { statusCode: number; code: string })
          : null;
    if (structuredErr) {
      sendJson(res, structuredErr.statusCode, {
        success: false,
        code: structuredErr.code,
        error: structuredErr.message
      });
      return true;
    }
    sendJson(res, 500, {
      success: false,
      error: err instanceof Error ? err.message : 'Library operation failed.'
    });
    return true;
  }
}
