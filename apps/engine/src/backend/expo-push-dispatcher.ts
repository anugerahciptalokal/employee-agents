export interface ExpoPushPayload {
  tokens: string[];
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: 'default' | null;
  priority?: 'default' | 'normal' | 'high';
  channelId?: string;
}

const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';

export function isValidExpoPushToken(token: string): boolean {
  const trimmed = (token || '').trim();
  return (
    /^ExponentPushToken\[[^\]]+\]$/.test(trimmed) ||
    /^ExpoPushToken\[[^\]]+\]$/.test(trimmed)
  );
}

export async function sendExpoPushNotifications(
  payload: ExpoPushPayload,
  fetchImpl: typeof fetch = fetch
): Promise<{ sent: number; skipped: number }> {
  const uniqueValidTokens = Array.from(
    new Set((payload.tokens || []).map((t) => t.trim()).filter(isValidExpoPushToken))
  );
  const skipped = Math.max(0, (payload.tokens || []).length - uniqueValidTokens.length);
  if (uniqueValidTokens.length === 0) {
    return { sent: 0, skipped };
  }

  const messages = uniqueValidTokens.map((to) => ({
    to,
    title: payload.title,
    body: payload.body,
    data: payload.data || {},
    sound: payload.sound === undefined ? 'default' : payload.sound,
    priority: payload.priority || 'high',
    ...(payload.channelId ? { channelId: payload.channelId } : {})
  }));

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetchImpl(EXPO_PUSH_ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(messages),
        signal: controller.signal
      });
      if (!res.ok) {
        console.warn(`[PUSH] Expo push API returned HTTP ${res.status}`);
        return { sent: 0, skipped };
      }
      return { sent: uniqueValidTokens.length, skipped };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.warn('[PUSH] Expo push dispatch failed:', err instanceof Error ? err.message : String(err));
    return { sent: 0, skipped };
  }
}
