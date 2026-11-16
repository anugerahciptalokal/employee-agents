import type { Message } from '@employee-agents/contracts/types';
import type { ChatMessage } from '../../core/agents/ai-gateway-client';
import { isImageAttachment } from '../attachment-context';

const TRANSIENT_GATEWAY_ERROR_PREFIX = /^⚠️\s*/;

function isPersistedGatewayErrorNotice(m: Message): boolean {
  if (m.senderType === 'user') return false;
  const text = (m.content || '').trim();
  if (!TRANSIENT_GATEWAY_ERROR_PREFIX.test(text)) return false;
  return /token quota|quota exceeded|quota resets|quota verification|ai service is|unable to connect|no api key|request cancelled|unavailable or disabled|model is unavailable|managed ai is not configured|is not configured|rate limit|gateway error|ref:\s*gw-/i.test(
    text
  );
}

/**
 * Converts recent persisted messages into LLM chat history without embedding
 * `[Offered choices: ...]` or transient gateway/quota error notices (`⚠️ ...`)
 * inside assistant turns (which models otherwise imitate or paraphrase as stale errors).
 */
export function buildRecentChatMessages(history: Message[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  const startSystemNoteIdx = Math.max(0, history.length - 4);
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (isPersistedGatewayErrorNotice(m)) {
      continue;
    }
    const cleanContent = (m.content || '').replace(/\n*\[Offered choices:[^\]]*\]/gi, '').trim();
    const firstAtt = m.attachments?.[0];
    const attName = firstAtt?.name || m.attachmentPath?.split('/').pop();
    const attLabel = isImageAttachment(firstAtt?.mimeType || m.attachmentPath || attName)
      ? 'Attached image'
      : 'Attached document';
    const attNote = attName ? `[${attLabel}: ${attName}]` : '';
    const baseText = cleanContent || m.content || '';
    const finalContent = baseText && attNote ? `${baseText}\n${attNote}` : baseText || attNote;
    result.push({
      role: m.senderType === 'user' ? 'user' : 'assistant',
      content: finalContent
    });
    const iqOptions = m.interactiveQuestion?.options;
    if (
      i >= startSystemNoteIdx &&
      m.senderType === 'agent' &&
      Array.isArray(iqOptions) &&
      iqOptions.length > 0
    ) {
      const labels = iqOptions.map((o, idx) => `${idx + 1}. ${o.label}`).join(' | ');
      result.push({
        role: 'system',
        content: `(UI context: the user was shown clickable buttons via ask_user_question: ${labels}. Never write bracketed choice lists in plain text; always call the ask_user_question tool when offering choices.)`
      });
    }
  }
  return result;
}
