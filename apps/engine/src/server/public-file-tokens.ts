import { createHmac, timingSafeEqual } from 'crypto';

const ATTACHMENTS_PREFIX = 'attachments/';

function normalizeAttachmentRelativePath(rawPath: string): string | null {
  let cleaned = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (cleaned.startsWith('.data/')) {
    cleaned = cleaned.slice('.data/'.length);
  }
  if (cleaned.startsWith('storage/')) {
    cleaned = cleaned.slice('storage/'.length);
  }
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    return null;
  }
  if (!cleaned.startsWith(ATTACHMENTS_PREFIX)) {
    return null;
  }
  const rest = cleaned.slice(ATTACHMENTS_PREFIX.length);
  if (!rest) return null;
  return cleaned;
}

export function signPublicAttachmentToken(
  workspaceId: string,
  relativePath: string,
  secret: string
): string | null {
  const ws = String(workspaceId || '').trim();
  const normalized = normalizeAttachmentRelativePath(relativePath);
  if (!ws || !normalized || !secret) return null;
  return createHmac('sha256', secret)
    .update(`${ws}:${normalized}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyPublicAttachmentToken(
  workspaceId: string,
  relativePath: string,
  token: string,
  secret: string
): boolean {
  const expected = signPublicAttachmentToken(workspaceId, relativePath, secret);
  if (!expected) return false;
  const candidate = String(token || '').trim().toLowerCase();
  if (candidate.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(candidate, 'utf8'));
  } catch {
    return false;
  }
}

export function buildPublicAttachmentUrl(input: {
  baseUrl: string;
  workspaceId: string;
  relativePath: string;
  secret: string;
}): string | null {
  const normalized = normalizeAttachmentRelativePath(input.relativePath);
  if (!normalized) return null;
  const token = signPublicAttachmentToken(input.workspaceId, normalized, input.secret);
  if (!token) return null;
  const base = String(input.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  const restSegments = normalized
    .slice(ATTACHMENTS_PREFIX.length)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${base}/files/${encodeURIComponent(input.workspaceId.trim())}/${token}/${restSegments}`;
}

export interface ParsedPublicFileRoute {
  workspaceId: string;
  token: string;
  relativePath: string;
}

export function parsePublicFileRoute(pathname: string): ParsedPublicFileRoute | null {
  const clean = String(pathname || '').trim();
  if (!clean.startsWith('/files/')) return null;
  const parts = clean.slice('/files/'.length).split('/').filter(Boolean);
  if (parts.length < 3) return null;
  try {
    const workspaceId = decodeURIComponent(parts[0]).trim();
    const token = decodeURIComponent(parts[1]).trim();
    const restParts = parts.slice(2).map((seg) => decodeURIComponent(seg));
    if (!workspaceId || !token || restParts.some((s) => !s || s === '.' || s === '..')) {
      return null;
    }
    const relativePath = `${ATTACHMENTS_PREFIX}${restParts.join('/')}`;
    const normalized = normalizeAttachmentRelativePath(relativePath);
    if (!normalized) return null;
    return { workspaceId, token, relativePath: normalized };
  } catch {
    return null;
  }
}
