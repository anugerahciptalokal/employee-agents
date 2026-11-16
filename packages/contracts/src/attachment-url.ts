export interface ParsedWorkspaceFilePath {
  workspaceId: string;
  conversationId: string;
  filename: string;
  relativePath: string;
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

let activeWorkspaceId = 'default';

export function setActiveFileWorkspaceId(workspaceId?: string | null): void {
  const cleaned = (workspaceId || '').trim();
  activeWorkspaceId = cleaned && SAFE_SEGMENT_RE.test(cleaned) ? cleaned : 'default';
}

export function getActiveFileWorkspaceId(): string {
  return activeWorkspaceId;
}

export function buildWorkspaceFileUrl(params: {
  relativePath: string;
  workspaceId?: string | null;
  conversationId?: string | null;
  download?: boolean;
}): string {
  const cleanRel = params.relativePath.trim().replace(/^\/+/, '').replace(/^\.data\//, '');
  const withoutPrefix = cleanRel.startsWith('attachments/')
    ? cleanRel.slice('attachments/'.length)
    : cleanRel;
  const parts = withoutPrefix.split('/').filter(Boolean);

  const wsId =
    (params.workspaceId || '').trim() && SAFE_SEGMENT_RE.test((params.workspaceId || '').trim())
      ? (params.workspaceId || '').trim()
      : activeWorkspaceId || 'default';

  let convId = (params.conversationId || '').trim();
  let fileSegments: string[];

  if (parts.length >= 2) {
    convId = convId || parts[0];
    fileSegments = parts.slice(1);
  } else {
    convId = convId || 'shared';
    fileSegments = parts;
  }

  const encodedFile = fileSegments.map((seg) => encodeURIComponent(seg)).join('/');
  const baseUrl = `/files/${encodeURIComponent(wsId)}/${encodeURIComponent(convId)}/${encodedFile}`;
  return params.download ? `${baseUrl}?download=1` : baseUrl;
}

export function parseWorkspaceFilePath(pathname: string): ParsedWorkspaceFilePath | null {
  if (!pathname.startsWith('/files/')) return null;
  const rawRest = pathname.slice('/files/'.length);
  const rawSegments = rawRest.split('/').filter((seg) => seg.length > 0);
  if (rawSegments.length < 3) return null;

  let decodedSegments: string[];
  try {
    decodedSegments = rawSegments.map((seg) => decodeURIComponent(seg));
  } catch {
    return null;
  }

  for (const seg of decodedSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
  }

  const [workspaceId, conversationId, ...fileParts] = decodedSegments;
  if (!SAFE_SEGMENT_RE.test(workspaceId) || !SAFE_SEGMENT_RE.test(conversationId)) {
    return null;
  }

  const filename = fileParts.join('/');
  return {
    workspaceId,
    conversationId,
    filename,
    relativePath: `attachments/${conversationId}/${filename}`
  };
}
