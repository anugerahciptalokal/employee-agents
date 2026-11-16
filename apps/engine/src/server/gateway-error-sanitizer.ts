import { randomBytes } from 'node:crypto';
import { isEnterpriseSecurityGuardEnabled } from '../core/browser/outbound-url-guard';

export type DefaultGatewayErrorReporter = (
  payload: GatewayErrorLogPayload,
  dataRoot?: string
) => Promise<void> | void;

let defaultGatewayErrorReporter: DefaultGatewayErrorReporter | null = null;

export function registerDefaultGatewayErrorReporter(
  reporter: DefaultGatewayErrorReporter | null
): void {
  defaultGatewayErrorReporter = reporter;
}

export type GatewayErrorSource =
  | 'turn_dm'
  | 'turn_channel'
  | 'ai_chat'
  | 'gateway_probe'
  | 'private_chat'
  | 'desktop_ipc'
  | 'unknown';

export type GatewayErrorCategory =
  | 'business'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'authentication'
  | 'provider_unavailable'
  | 'malformed_response'
  | 'upstream_error';

export interface GatewayErrorLogPayload {
  refId: string;
  userId?: string;
  source: GatewayErrorSource;
  provider?: string;
  model?: string;
  upstreamStatus?: number | null;
  errorCategory: GatewayErrorCategory;
  rawResponse: string;
  userMessage: string;
  latencyMs?: number | null;
  conversationId?: string | null;
}

export interface SanitizedGatewayError {
  refId: string;
  isBusinessError: boolean;
  category: GatewayErrorCategory;
  upstreamStatus: number | null;
  userMessage: string;
}

export interface SanitizeGatewayErrorOptions {
  source?: GatewayErrorSource;
  refId?: string;
}

export interface HandleGatewayFailureParams {
  rawError: string;
  source: GatewayErrorSource;
  provider?: string;
  model?: string;
  userId?: string;
  conversationId?: string | null;
  latencyMs?: number | null;
  dataRoot?: string;
  redact?: (text: string) => string;
  reporter?: (payload: GatewayErrorLogPayload) => Promise<void> | void;
}

const NO_API_KEY_USER_MESSAGE =
  'No API key configured. Please configure your model and API key in Settings > AI Models & Gateway.';

export function generateGatewayRefId(): string {
  return `GW-${randomBytes(3).toString('hex').toUpperCase()}`;
}

export function extractUpstreamHttpStatus(rawError: string): number | null {
  const match = rawError.match(/\b(?:API error|HTTP)\s*\(?(\d{3})\)?/i);
  if (!match) return null;
  const code = Number(match[1]);
  return Number.isFinite(code) && code >= 100 && code <= 599 ? code : null;
}

const UPSTREAM_VENDOR_PATTERN =
  /\b(?:anthropic|claude(?:\s*[\d.]+\s*(?:opus|sonnet|haiku))?|openai|chatgpt|gpt-\d[\w.-]*|openrouter|google\s*ai|gemini(?:\s*[\d.]+\s*(?:pro|flash|ultra))?|deepseek|codebuddy|xai|grok(?:-\d[\w.-]*)?|groq|mistral|cohere|perplexity|together\.ai|fireworks\.ai)\b/gi;

export function scrubUpstreamVendorNames(text: string): string {
  if (!isEnterpriseSecurityGuardEnabled()) return text || '';
  return (text || '').replace(UPSTREAM_VENDOR_PATTERN, 'Employee Agents AI');
}

function detectActionableBusinessError(rawError: string): string | null {
  const trimmed = (rawError || '').trim();
  if (!trimmed) return null;

  if (
    trimmed === 'NO_API_KEY' ||
    /no api key (?:configured|provided)/i.test(trimmed) ||
    /api key is required/i.test(trimmed)
  ) {
    return NO_API_KEY_USER_MESSAGE;
  }

  if (
    trimmed === 'TOKEN_QUOTA_EXCEEDED' ||
    /token quota exceeded|rolling token quota exceeded|quota limit reached/i.test(trimmed)
  ) {
    return trimmed === 'TOKEN_QUOTA_EXCEEDED'
      ? 'Token quota exceeded. Please try again after your quota resets.'
      : scrubUpstreamVendorNames(trimmed);
  }

  if (
    /selected employee agents model is unavailable or disabled by administrator/i.test(trimmed) ||
    /employee agents (?:managed )?ai is not configured/i.test(trimmed)
  ) {
    return scrubUpstreamVendorNames(trimmed);
  }

  if (/^(?:request|private chat request) (?:was )?cancelled\.?$/i.test(trimmed)) {
    return 'Request cancelled.';
  }

  return null;
}

export function classifyGatewayErrorCategory(
  rawError: string,
  upstreamStatus: number | null
): GatewayErrorCategory {
  const lower = (rawError || '').toLowerCase();

  if (upstreamStatus === 429 || /\b429\b|rate.?limit|too many requests/.test(lower)) {
    return 'rate_limit';
  }
  if (
    upstreamStatus === 408 ||
    upstreamStatus === 504 ||
    /timed out|timeout|etimedout|aborterror/.test(lower)
  ) {
    return 'timeout';
  }
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return 'authentication';
  }
  if (
    (upstreamStatus !== null && upstreamStatus >= 500) ||
    /\b50[0234]\b|\b52[0-6]\b|bad gateway|service unavailable|overloaded|cloudflare/.test(lower)
  ) {
    return 'provider_unavailable';
  }
  if (/invalid response format|malformed|unexpected token|no text choice returned/.test(lower)) {
    return 'malformed_response';
  }
  if (/econnreset|econnrefused|enotfound|fetch failed|network|socket hang up/.test(lower)) {
    return 'network';
  }
  return 'upstream_error';
}

export function sanitizeGatewayError(
  rawError: string,
  options: SanitizeGatewayErrorOptions = {}
): SanitizedGatewayError {
  const source = options.source ?? 'unknown';
  const businessMsg = detectActionableBusinessError(rawError);
  if (businessMsg) {
    return {
      refId: '',
      isBusinessError: true,
      category: 'business',
      upstreamStatus: null,
      userMessage: businessMsg
    };
  }

  const refId = options.refId || generateGatewayRefId();
  const upstreamStatus = extractUpstreamHttpStatus(rawError);
  const category = classifyGatewayErrorCategory(rawError, upstreamStatus);

  let userMessage: string;
  if (source === 'gateway_probe') {
    userMessage = `Unable to connect to the gateway. Please check your configuration or contact an administrator. (Ref: ${refId})`;
  } else if (category === 'rate_limit') {
    userMessage = `The AI service is temporarily busy. Please try again shortly. (Ref: ${refId})`;
  } else if (category === 'timeout') {
    userMessage = `The AI service took too long to respond. Please try again. (Ref: ${refId})`;
  } else {
    userMessage = `The AI service is currently unavailable. Please try again in a moment. (Ref: ${refId})`;
  }

  return {
    refId,
    isBusinessError: false,
    category,
    upstreamStatus,
    userMessage
  };
}

export function handleGatewayFailure(params: HandleGatewayFailureParams): SanitizedGatewayError {
  const rawStr = String(params.rawError || '').trim() || 'Unknown gateway error';
  const redactedRaw = params.redact ? params.redact(rawStr) : rawStr;
  const sanitized = sanitizeGatewayError(redactedRaw, { source: params.source });

  if (!sanitized.isBusinessError) {
    const payload: GatewayErrorLogPayload = {
      refId: sanitized.refId,
      userId: params.userId || 'owner-local',
      source: params.source,
      provider: params.provider || 'unknown',
      model: params.model || 'unknown',
      upstreamStatus: sanitized.upstreamStatus,
      errorCategory: sanitized.category,
      rawResponse: redactedRaw.slice(0, 4000),
      userMessage: sanitized.userMessage,
      latencyMs: typeof params.latencyMs === 'number' && Number.isFinite(params.latencyMs)
        ? Math.max(0, Math.round(params.latencyMs))
        : null,
      conversationId: params.conversationId || null
    };

    const dispatch = params.reporter
      ? () => params.reporter!(payload)
      : defaultGatewayErrorReporter
        ? () => defaultGatewayErrorReporter!(payload, params.dataRoot)
        : null;

    if (dispatch) {
      try {
        const maybePromise = dispatch();
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
          void (maybePromise as Promise<void>).catch(() => {
            // Non-blocking: never fail or hang user turn when reporter is unreachable
          });
        }
      } catch {
        // Non-blocking
      }
    }
  }

  return sanitized;
}
