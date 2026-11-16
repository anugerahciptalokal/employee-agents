export const SIDEBAR_PREVIEW_MAX_CHARS = 140;

export interface SidebarLastMessagePreview {
  id: string;
  content: string;
  senderName: string;
  senderType: 'user' | 'agent';
  createdAt: number;
}

/**
 * Builds a single lightweight sidebar preview object (max 140 chars) for `/api/workspace`.
 */
export function toSidebarLastMessagePreview(
  msg:
    | {
        id: string;
        content?: string;
        senderName?: string;
        senderType?: string;
        createdAt: number;
      }
    | undefined,
  maxChars = SIDEBAR_PREVIEW_MAX_CHARS
): SidebarLastMessagePreview | null {
  if (!msg || !msg.id) return null;
  const raw = typeof msg.content === 'string' ? msg.content : '';
  const content =
    raw.length <= maxChars ? raw : `${raw.slice(0, maxChars).trimEnd()}...`;
  return {
    id: msg.id,
    content,
    senderName: msg.senderName || (msg.senderType === 'user' ? 'You' : 'AI Agent'),
    senderType: msg.senderType === 'user' ? 'user' : 'agent',
    createdAt: msg.createdAt
  };
}

/**
 * Produces lightweight sidebar preview message objects:
 * caps `content` length to avoid transferring multi-kilobyte payloads on initial list load.
 */
export function toSidebarPreviewMessages<T extends { content?: string }>(
  messages: T[],
  maxChars = SIDEBAR_PREVIEW_MAX_CHARS
): Array<T & { previewTruncated?: boolean }> {
  return messages.map((msg) => {
    const raw = typeof msg.content === 'string' ? msg.content : '';
    if (raw.length <= maxChars) {
      return msg;
    }
    return {
      ...msg,
      content: `${raw.slice(0, maxChars).trimEnd()}...`,
      previewTruncated: true
    };
  });
}
