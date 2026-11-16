import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';

export interface TurnAttachmentDescriptor {
  id?: string;
  name?: string;
  originalName?: string;
  mimeType?: string;
  size?: number;
  relativePath?: string;
  dataUrl?: string;
}

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.jfif',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.heic',
  '.heif',
  '.tif',
  '.tiff'
]);

const READABLE_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.tsv',
  '.xml',
  '.svg',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.sql',
  '.graphql',
  '.gql',
  '.log',
  '.env',
  '.dockerfile',
  '.gitignore'
]);

const MAX_CHARS_PER_DOCUMENT = 24_000;
const MAX_TOTAL_DOCUMENT_CHARS = 48_000;

export function isImageAttachment(pathOrMime?: string): boolean {
  if (!pathOrMime || typeof pathOrMime !== 'string') return false;
  const trimmed = pathOrMime.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('data:image/svg') || trimmed.startsWith('image/svg')) {
    return false;
  }
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('image/')) {
    return true;
  }
  const withoutQuery = trimmed.split(/[?#]/)[0];
  return IMAGE_EXTENSIONS.has(extname(withoutQuery));
}

export function isReadableTextDocument(filenameOrPath?: string, mimeType?: string): boolean {
  const mime = (mimeType || '').trim().toLowerCase();
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/typescript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/yaml' ||
    mime === 'application/sql' ||
    mime === 'application/csv'
  ) {
    return true;
  }
  if (!filenameOrPath) return false;
  const withoutQuery = filenameOrPath.trim().toLowerCase().split(/[?#]/)[0];
  return READABLE_TEXT_EXTENSIONS.has(extname(withoutQuery));
}

function decodeTextDataUrl(dataUrl?: string): string | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return null;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  const payload = dataUrl.slice(commaIdx + 1);
  try {
    if (header.includes(';base64')) {
      return Buffer.from(payload, 'base64').toString('utf-8');
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

function resolvePersistedAttachmentFile(dataDir: string, relativePath?: string): string | null {
  if (!relativePath || typeof relativePath !== 'string') return null;
  const cleanRel = relativePath.trim().replace(/^\.data\//, '');
  if (!cleanRel || cleanRel.includes('..')) return null;

  const storageFullPath = resolve(dataDir, 'storage', cleanRel);
  if (existsSync(storageFullPath)) return storageFullPath;

  const directFullPath = resolve(dataDir, cleanRel);
  if (existsSync(directFullPath)) return directFullPath;

  return null;
}

export function resolveDocumentAttachmentContext(params: {
  attachments?: TurnAttachmentDescriptor[];
  attachmentPath?: string;
  dataUrl?: string;
  dataDir: string;
}): { contextBlock: string; documentNames: string[] } {
  const candidates: TurnAttachmentDescriptor[] = [];
  const seenKeys = new Set<string>();

  if (Array.isArray(params.attachments)) {
    for (const att of params.attachments) {
      if (!att) continue;
      const key = (att.relativePath || att.id || att.name || '').trim();
      if (key && seenKeys.has(key)) continue;
      if (key) seenKeys.add(key);
      candidates.push(att);
    }
  }

  if (params.attachmentPath && !seenKeys.has(params.attachmentPath.trim())) {
    seenKeys.add(params.attachmentPath.trim());
    candidates.push({
      relativePath: params.attachmentPath.trim(),
      name: basename(params.attachmentPath.trim()),
      dataUrl: params.dataUrl
    });
  } else if (candidates.length === 0 && params.dataUrl && !isImageAttachment(params.dataUrl)) {
    candidates.push({
      name: 'attached-document.txt',
      dataUrl: params.dataUrl
    });
  }

  const blocks: string[] = [];
  const documentNames: string[] = [];
  let remainingTotalChars = MAX_TOTAL_DOCUMENT_CHARS;

  for (const att of candidates) {
    const refPath = att.relativePath?.trim();
    const displayName =
      att.originalName?.trim() ||
      att.name?.trim() ||
      (refPath ? basename(refPath) : 'document');

    if (
      isImageAttachment(att.mimeType) ||
      isImageAttachment(refPath) ||
      isImageAttachment(att.dataUrl) ||
      isImageAttachment(displayName)
    ) {
      continue;
    }

    documentNames.push(displayName);
    const fullPath = resolvePersistedAttachmentFile(params.dataDir, refPath);
    const readable = isReadableTextDocument(displayName, att.mimeType) || isReadableTextDocument(refPath, att.mimeType);

    if (readable && remainingTotalChars > 0) {
      let textContent: string | null = null;
      if (fullPath) {
        try {
          textContent = readFileSync(fullPath, 'utf-8');
        } catch {
          textContent = null;
        }
      }
      if (textContent === null && att.dataUrl) {
        textContent = decodeTextDataUrl(att.dataUrl);
      }

      if (textContent !== null) {
        const maxForThis = Math.min(MAX_CHARS_PER_DOCUMENT, remainingTotalChars);
        const truncated = textContent.length > maxForThis;
        const body = truncated
          ? `${textContent.slice(0, maxForThis)}\n...[truncated ${textContent.length - maxForThis} characters]`
          : textContent;
        remainingTotalChars = Math.max(0, remainingTotalChars - body.length);
        const pathNote = refPath ? ` (${refPath})` : '';
        blocks.push(`[Attached Document: ${displayName}${pathNote}]\n${body}\n[/Attached Document]`);
        continue;
      }
    }

    let byteSize = typeof att.size === 'number' && att.size > 0 ? att.size : undefined;
    if (!byteSize && fullPath) {
      try {
        byteSize = statSync(fullPath).size;
      } catch {
        // Ignore stat error
      }
    }
    const metaParts = [
      att.mimeType ? `type: ${att.mimeType}` : null,
      refPath ? `path: ${refPath}` : null,
      byteSize ? `size: ${byteSize} bytes` : null
    ].filter(Boolean);
    blocks.push(
      `[Attached Document: ${displayName}${metaParts.length > 0 ? ` | ${metaParts.join(' | ')}` : ''}]`
    );
  }

  return {
    contextBlock: blocks.join('\n\n'),
    documentNames
  };
}
