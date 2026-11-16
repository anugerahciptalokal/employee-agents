import { mkdirSync, writeFileSync } from 'fs';
import { extname, resolve } from 'path';
import type { BrowserPageSnapshot, HeadlessChromeRemoteManager } from '../../core/browser/headless-chrome-remote';
import {
  extractReadableTextFromHtml,
  isPrivateOrLoopbackHost,
  validateScrapeUrl
} from '../../core/browser/scraper';
import { getDataLayoutPaths } from '../../core/data-root';

export interface SavedMediaAttachment {
  relativePath: string;
  apiUrl: string;
  fileName: string;
  mimeType: string;
  size: number;
}

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function paginateTextSlice(
  text: string,
  offsetRaw?: unknown,
  maxCharsRaw?: unknown,
  defaultMaxChars = 6000
): { slice: string; footer: string } {
  const offset =
    typeof offsetRaw === 'number' && Number.isFinite(offsetRaw) && offsetRaw > 0
      ? Math.floor(offsetRaw)
      : 0;
  const maxChars =
    typeof maxCharsRaw === 'number' && Number.isFinite(maxCharsRaw) && maxCharsRaw > 0
      ? Math.min(15_000, Math.max(500, Math.floor(maxCharsRaw)))
      : defaultMaxChars;

  if (offset >= text.length) {
    return {
      slice: '',
      footer: `\n[End of text: total ${text.length} chars, requested offset ${offset}]`
    };
  }

  const end = Math.min(text.length, offset + maxChars);
  const slice = text.slice(offset, end);
  const footer =
    end < text.length
      ? `\n[Truncated: showing chars ${offset}-${end} of ${text.length}. Pass {"offset": ${end}} to read the next section.]`
      : offset > 0
      ? `\n[Showing chars ${offset}-${end} of ${text.length} (end of page).]`
      : '';
  return { slice, footer };
}

export function formatSnapshotObservation(
  snap: BrowserPageSnapshot | null,
  options?: { offset?: unknown; maxChars?: unknown }
): string {
  if (!snap) return 'Browser snapshot unavailable.';
  const lines: string[] = [`URL: ${snap.url}`, `Title: ${snap.title}`];
  if (snap.ogDescription) {
    lines.push(`Description: ${snap.ogDescription}`);
  }
  if (snap.mediaUrls && snap.mediaUrls.length > 0) {
    lines.push(`Media URLs on page:\n${snap.mediaUrls.map((u, i) => `  [${i + 1}] ${u}`).join('\n')}`);
  }
  if (snap.interactiveElements && snap.interactiveElements.length > 0) {
    const elems = snap.interactiveElements
      .slice(0, 40)
      .map((el) => `  [${el.index}] <${el.tag}> "${el.text}" (${el.x}, ${el.y})${el.href ? ` -> ${el.href}` : ''}`)
      .join('\n');
    lines.push(`Interactive elements:\n${elems}`);
  }
  if (snap.text) {
    const { slice, footer } = paginateTextSlice(snap.text, options?.offset, options?.maxChars, 6000);
    lines.push(`Visible page text:\n${slice}${footer}`);
  }
  return lines.join('\n');
}

function guessExtensionFromMime(mimeType: string, sourceUrl: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('gif')) return '.gif';
  if (lower.includes('mp4')) return '.mp4';
  if (lower.includes('pdf')) return '.pdf';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  try {
    const urlExt = extname(new URL(sourceUrl).pathname).toLowerCase();
    if (urlExt && urlExt.length <= 5) return urlExt;
  } catch {
    // Ignore
  }
  return '.jpg';
}

export function resolveBrowserAttachmentDir(conversationId: string, dataRoot?: string): string {
  const safeConv = (conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return resolve(getDataLayoutPaths(dataRoot).attachmentsDir, safeConv);
}

export async function downloadMediaWithBrowserSession(options: {
  manager: HeadlessChromeRemoteManager;
  targetUrl?: string;
  filename?: string;
  conversationId: string;
  dataRoot?: string;
}): Promise<{ ok: boolean; message: string; attachment?: SavedMediaAttachment }> {
  let candidateUrl = options.targetUrl?.trim();
  const status = options.manager.getStatus();

  if (!candidateUrl) {
    const snap = await options.manager.snapshot();
    candidateUrl = snap?.mediaUrls?.[0] || snap?.ogImage;
  }

  if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) {
    return {
      ok: false,
      message:
        'No downloadable media URL found on the current browser page. Open the target post/page first or provide a direct media URL.'
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(candidateUrl);
  } catch {
    return { ok: false, message: `Invalid media URL: ${candidateUrl}` };
  }

  if (isPrivateOrLoopbackHost(parsedUrl.hostname)) {
    return { ok: false, message: `Blocked private/loopback host: ${parsedUrl.hostname}` };
  }

  try {
    const cookies = await options.manager.getCookies([candidateUrl, status.currentUrl].filter(Boolean));
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    const headers: Record<string, string> = {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'image/avif,image/webp,image/apng,image/*,video/*,*/*;q=0.8'
    };
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    if (status.currentUrl && /^https?:\/\//i.test(status.currentUrl)) {
      headers.Referer = status.currentUrl;
    }

    const res = await fetch(candidateUrl, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000)
    });

    if (!res.ok) {
      return {
        ok: false,
        message: `Download failed with HTTP ${res.status} (${res.statusText}) for ${candidateUrl}.`
      };
    }

    const contentType = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.byteLength === 0 || buffer.byteLength > 20 * 1024 * 1024) {
      return {
        ok: false,
        message: `Downloaded file size (${buffer.byteLength} bytes) is empty or exceeds 20MB limit.`
      };
    }

    const safeConv = options.conversationId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const targetDir = resolveBrowserAttachmentDir(options.conversationId, options.dataRoot);
    mkdirSync(targetDir, { recursive: true });

    const ext = guessExtensionFromMime(contentType, candidateUrl);
    const rawName = options.filename?.trim().replace(/[^a-zA-Z0-9._-]/g, '_') || `media_${Date.now()}${ext}`;
    const fileName = extname(rawName) ? rawName : `${rawName}${ext}`;
    const filePath = resolve(targetDir, fileName);
    writeFileSync(filePath, buffer);

    const relativePath = `attachments/${safeConv}/${fileName}`;
    const attachment: SavedMediaAttachment = {
      relativePath,
      apiUrl: `/api/attachments/${safeConv}/${fileName}`,
      fileName,
      mimeType: contentType,
      size: buffer.byteLength
    };

    return {
      ok: true,
      message: `Downloaded and saved ${fileName} (${contentType}, ${buffer.byteLength} bytes) to ${relativePath}.`,
      attachment
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Failed to download media.'
    };
  }
}

export async function fetchDocumentationUrl(options: {
  url: string;
  offset?: unknown;
  maxChars?: unknown;
}): Promise<string> {
  let safeUrl: string;
  try {
    safeUrl = validateScrapeUrl(options.url);
  } catch (err) {
    return `[web_fetch_doc] Invalid URL: ${err instanceof Error ? err.message : String(err)}`;
  }

  const parsed = new URL(safeUrl);
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return `[web_fetch_doc] Blocked private/loopback host: ${parsed.hostname}`;
  }

  try {
    const res = await fetch(safeUrl, {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/markdown, text/plain, application/json, application/yaml, text/html;q=0.9, */*;q=0.5'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000)
    });

    if (!res.ok) {
      return `[web_fetch_doc] HTTP ${res.status} (${res.statusText}) for ${safeUrl}`;
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawBody = await res.text();

    let title = safeUrl;
    let bodyText = rawBody;

    if (contentType.includes('application/json') || safeUrl.toLowerCase().endsWith('.json')) {
      try {
        bodyText = JSON.stringify(JSON.parse(rawBody), null, 2);
      } catch {
        bodyText = rawBody;
      }
    } else if (contentType.includes('text/html') || /^\s*<!doctype\s+html|^\s*<html/i.test(rawBody)) {
      const extracted = extractReadableTextFromHtml(rawBody);
      title = extracted.title || safeUrl;
      bodyText = extracted.text;
    }

    const { slice, footer } = paginateTextSlice(bodyText, options.offset, options.maxChars, 8000);
    const jsHint =
      bodyText.trim().length < 150
        ? '\n[Note: Static HTTP fetch returned very little readable text (likely JS-rendered/SPA or auth-gated). Use browser_open + browser_snapshot instead.]'
        : '';

    return `[web_fetch_doc]\nURL: ${res.url || safeUrl}\nTitle: ${title}\nContent-Type: ${contentType || 'unknown'}\n\n${slice}${footer}${jsHint}`;
  } catch (err) {
    return `[web_fetch_doc] Fetch failed for ${safeUrl}: ${err instanceof Error ? err.message : String(err)}`;
  }
}
