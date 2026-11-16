import type { ChatMessage } from '../../core/agents/ai-gateway-client';

const BROWSER_SNAPSHOT_TOOL_NAMES = new Set([
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_scroll',
  'browser_press_key'
]);

const BROWSER_SNAPSHOT_TAG_RE = /\[browser_(?:open|navigate|snapshot|click|type|scroll|press_key)\]/;
const SNAPSHOT_PRUNE_MIN_LENGTH = 400;

/**
 * Prunes older browser screenshots and lengthy DOM snapshots from workingMessages
 * so multi-step browser loops do not accumulate stale payloads across turns.
 */
export function pruneStaleBrowserContext(
  messages: ChatMessage[],
  options: { keepRecentSnapshots?: number; keepRecentScreenshots?: number } = {}
): ChatMessage[] {
  const keepRecentScreenshots = Math.max(0, options.keepRecentScreenshots ?? 1);
  const keepRecentSnapshots = Math.max(0, options.keepRecentSnapshots ?? 2);

  const screenshotIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i].content as unknown;
    if (
      Array.isArray(content) &&
      content.some(
        (part) =>
          part &&
          typeof part === 'object' &&
          (part as { type?: unknown }).type === 'image_url'
      )
    ) {
      screenshotIndices.push(i);
    }
  }

  const screenshotsToPrune =
    screenshotIndices.length > keepRecentScreenshots
      ? screenshotIndices.slice(0, screenshotIndices.length - keepRecentScreenshots)
      : [];

  for (const idx of screenshotsToPrune) {
    const parts = messages[idx].content as unknown as Array<{ type?: string; text?: string }>;
    const preservedText = parts
      .filter(
        (p) =>
          p &&
          p.type === 'text' &&
          typeof p.text === 'string' &&
          p.text.trim() !== '' &&
          p.text.trim() !== '[Browser Screenshot]'
      )
      .map((p) => p.text!.trim())
      .join('\n');
    const placeholder = '[Previous browser screenshot omitted to save context]';
    messages[idx].content = preservedText ? `${preservedText}\n${placeholder}` : placeholder;
  }

  const snapshotIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (typeof msg.content !== 'string' || msg.content.length < SNAPSHOT_PRUNE_MIN_LENGTH) {
      continue;
    }
    const isNativeBrowserTool =
      msg.role === 'tool' &&
      typeof msg.name === 'string' &&
      BROWSER_SNAPSHOT_TOOL_NAMES.has(msg.name);
    const isFallbackBrowserObs =
      msg.role === 'user' &&
      msg.content.startsWith('[Tool Observation]') &&
      BROWSER_SNAPSHOT_TAG_RE.test(msg.content);

    if (isNativeBrowserTool || isFallbackBrowserObs) {
      snapshotIndices.push(i);
    }
  }

  const snapshotsToPrune =
    snapshotIndices.length > keepRecentSnapshots
      ? snapshotIndices.slice(0, snapshotIndices.length - keepRecentSnapshots)
      : [];

  for (const idx of snapshotsToPrune) {
    const msg = messages[idx];
    if (msg.role === 'tool' && msg.name) {
      msg.content = `[${msg.name}] [Previous browser snapshot omitted to save context - refer to latest snapshot]`;
    } else {
      msg.content =
        '[Tool Observation]\n[Previous browser snapshot omitted to save context - refer to latest snapshot]';
    }
  }

  return messages;
}
