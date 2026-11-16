/**
 * Shared HTTP utilities, MIME table, and vision message formatting for StandaloneServer.
 */
export function buildVisionChatMessages<
  T extends { role: string; content: unknown }
>(messages: T[], imageUrl?: string): T[] {
  if (!imageUrl || messages.length === 0) {
    return messages;
  }

  const lastUserIndex = messages.map((m) => m.role).lastIndexOf('user');
  if (lastUserIndex < 0) {
    return messages;
  }

  const next = [...messages];
  const userMessage = next[lastUserIndex];
  const textContent = typeof userMessage.content === 'string' ? userMessage.content : '';

  next[lastUserIndex] = {
    ...userMessage,
    content: [
      { type: 'text', text: textContent },
      { type: 'image_url', image_url: { url: imageUrl } }
    ]
  } as unknown as T;

  return next;
}

export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp'
};
