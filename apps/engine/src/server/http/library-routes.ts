import type http from 'http';
import {
  defaultWorkspaceLibraryService,
  LibraryError,
  type LibraryFileSource,
  type LibraryScope
} from '../workspace-library-service';

export interface LibraryRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  parsedUrl: URL;
  workspaceRoot: string;
  globalDataDir: string;
  beforeRead?: () => Promise<void>;
  getConversationAttachmentPaths?: (conversationId: string) => string[];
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

export async function handleLibraryApiRequest(
  ctx: LibraryRouteContext
): Promise<boolean> {
  const { req, res, parsedUrl } = ctx;
  const pathname = parsedUrl.pathname;

  if (!pathname.startsWith('/api/library')) {
    return false;
  }

  try {
    // Let the host refresh externally managed limits before summary/list requests (best effort)
    if (ctx.beforeRead && (pathname === '/api/library/summary' || pathname === '/api/library/files')) {
      await ctx.beforeRead().catch(() => {});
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

      const referencedAttachmentPaths =
        (scope === 'agent' || scope === 'channel') && targetId && ctx.getConversationAttachmentPaths
          ? ctx.getConversationAttachmentPaths(targetId)
          : undefined;

      const result = defaultWorkspaceLibraryService.listFiles({
        workspaceRoot: ctx.workspaceRoot,
        scope,
        targetId,
        sourceFilter,
        query,
        referencedAttachmentPaths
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
        res.setHeader('Cache-Control', 'private, max-age=3600');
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
