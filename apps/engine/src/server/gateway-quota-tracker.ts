import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CapturedRateLimitSnapshot {
  limitTokens?: number;
  remainingTokens?: number;
  resetTokens?: string;
  limitRequests?: number;
  remainingRequests?: number;
  resetRequests?: string;
  capturedAt: number;
}

export interface OpenRouterCreditSnapshot {
  limitUsd: number | null;
  usedUsd: number;
  remainingUsd: number | null;
  isFreeTier: boolean;
}

export interface CustomRollingWindowItem {
  key: '5h' | '7d' | '30d';
  used: number;
  limit: number | null;
  remaining: number | null;
  percentUsed: number | null;
  resetsInSeconds: number;
}

export function buildCustomRollingWindows(params: {
  used5h: number;
  used7d: number;
  used30d: number;
  limits?: Partial<Record<'5h' | '7d' | '30d', number>>;
}): CustomRollingWindowItem[] {
  const entries: Array<{ key: '5h' | '7d' | '30d'; used: number; windowSec: number }> = [
    { key: '5h', used: Math.max(0, Math.floor(params.used5h)), windowSec: 5 * 3600 },
    { key: '7d', used: Math.max(0, Math.floor(params.used7d)), windowSec: 7 * 86400 },
    { key: '30d', used: Math.max(0, Math.floor(params.used30d)), windowSec: 30 * 86400 }
  ];

  return entries.map(({ key, used, windowSec }) => {
    const rawLimit = params.limits?.[key];
    const hasRealLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0;
    const limit = hasRealLimit ? Math.floor(rawLimit) : null;
    const remaining = limit !== null ? Math.max(0, limit - used) : null;
    const percentUsed =
      limit !== null ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : null;
    return {
      key,
      used,
      limit,
      remaining,
      percentUsed,
      resetsInSeconds: hasRealLimit && used > 0 ? windowSec : 0
    };
  });
}

const nineRouterQuotaCache = new Map<string, { windows: CustomRollingWindowItem[] | null; fetchedAt: number }>();
const NINEROUTER_CACHE_TTL_MS = 60_000;

export function parseNineRouterQuotaPayload(
  payload: unknown,
  modelName?: string
): CustomRollingWindowItem[] | null {
  if (!payload || typeof payload !== 'object') return null;

  const extractWindowsFromObj = (obj: Record<string, unknown>): CustomRollingWindowItem[] | null => {
    const windowsNode =
      (obj.windows && typeof obj.windows === 'object' ? (obj.windows as Record<string, unknown>) : null) ||
      (obj.quota && typeof obj.quota === 'object' ? (obj.quota as Record<string, unknown>) : null) ||
      obj;

    const found: CustomRollingWindowItem[] = [];
    for (const key of ['5h', '7d', '30d'] as const) {
      const entry = windowsNode[key];
      if (entry && typeof entry === 'object') {
        const w = entry as Record<string, unknown>;
        const limit = typeof w.limit === 'number' && w.limit > 0 ? Math.floor(w.limit) : null;
        const used = typeof w.used === 'number' && Number.isFinite(w.used) ? Math.max(0, Math.floor(w.used)) : 0;
        const remaining =
          typeof w.remaining === 'number' && Number.isFinite(w.remaining)
            ? Math.max(0, Math.floor(w.remaining))
            : limit !== null
              ? Math.max(0, limit - used)
              : null;
        const percentUsed =
          typeof w.percentUsed === 'number' && Number.isFinite(w.percentUsed)
            ? Math.min(100, Math.max(0, Math.round(w.percentUsed)))
            : typeof w.percentage === 'number' && Number.isFinite(w.percentage)
              ? Math.min(100, Math.max(0, Math.round(w.percentage)))
              : limit !== null
                ? Math.min(100, Math.max(0, Math.round((used / limit) * 100)))
                : null;
        const resetsInSeconds =
          typeof w.resetsInSeconds === 'number' && Number.isFinite(w.resetsInSeconds)
            ? Math.max(0, Math.floor(w.resetsInSeconds))
            : typeof w.resetAt === 'string'
              ? Math.max(0, Math.floor((Date.parse(w.resetAt) - Date.now()) / 1000))
              : 0;
        if (limit !== null || percentUsed !== null) {
          found.push({ key, used, limit, remaining, percentUsed, resetsInSeconds });
        }
      }
    }
    return found.length > 0 ? found : null;
  };

  const root = payload as Record<string, unknown>;
  const direct = extractWindowsFromObj(root);
  if (direct) return direct;

  // Check list-based responses (e.g. { quotas: [...] } or { connections: [...] } or root array)
  const listCandidate = Array.isArray(payload)
    ? payload
    : Array.isArray(root.quotas)
      ? root.quotas
      : Array.isArray(root.connections)
        ? root.connections
        : Array.isArray(root.data)
          ? root.data
          : null;

  if (listCandidate) {
    const lowerModel = (modelName || '').trim().toLowerCase();
    const matched = lowerModel
      ? listCandidate.find(
          (item) =>
            item &&
            typeof item === 'object' &&
            JSON.stringify(item).toLowerCase().includes(lowerModel)
        )
      : undefined;
    const target = matched || listCandidate[0];
    if (target && typeof target === 'object') {
      return extractWindowsFromObj(target as Record<string, unknown>);
    }
  }

  return null;
}

/**
 * Probes `<origin>/api/quota` for self-hosted routers such as 9Router.
 * Returns null cleanly (and caches negative result for 60s) if unauthorized (401) or unsupported.
 */
export async function fetchNineRouterQuota(
  baseUrl: string,
  apiKey?: string | null,
  modelName?: string
): Promise<CustomRollingWindowItem[] | null> {
  let origin: string;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    // Skip official SaaS endpoints that do not expose a 9Router /api/quota route
    if (
      host === 'api.openai.com' ||
      host === 'api.anthropic.com' ||
      host === 'openrouter.ai' ||
      host.endsWith('.googleapis.com')
    ) {
      return null;
    }
    origin = parsed.origin;
  } catch {
    return null;
  }

  const cacheKey = `${origin}|${(modelName || '').toLowerCase()}`;
  const cached = nineRouterQuotaCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < NINEROUTER_CACHE_TTL_MS) {
    return cached.windows;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey && apiKey.trim()) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    const res = await fetch(`${origin}/api/quota`, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      nineRouterQuotaCache.set(cacheKey, { windows: null, fetchedAt: Date.now() });
      return null;
    }
    const json = await res.json();
    const windows = parseNineRouterQuotaPayload(json, modelName);
    nineRouterQuotaCache.set(cacheKey, { windows, fetchedAt: Date.now() });
    return windows;
  } catch {
    nineRouterQuotaCache.set(cacheKey, { windows: null, fetchedAt: Date.now() });
    return null;
  }
}

const chatGptQuotaCache = new Map<string, { windows: CustomRollingWindowItem[] | null; fetchedAt: number }>();
const CHATGPT_QUOTA_CACHE_TTL_MS = 60_000;

export function parseChatGptWhamUsagePayload(
  payload: unknown,
  localUsed?: { used5h?: number; used7d?: number; used30d?: number }
): CustomRollingWindowItem[] | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const rateLimit =
    (root.rate_limit && typeof root.rate_limit === 'object'
      ? (root.rate_limit as Record<string, unknown>)
      : null) ||
    (root.code_review_rate_limit && typeof root.code_review_rate_limit === 'object'
      ? (root.code_review_rate_limit as Record<string, unknown>)
      : null);

  if (!rateLimit) return null;

  const parseWindow = (
    raw: unknown,
    fallbackKey: '5h' | '7d'
  ): CustomRollingWindowItem | null => {
    if (!raw || typeof raw !== 'object') return null;
    const w = raw as Record<string, unknown>;
    const usedPercent =
      typeof w.used_percent === 'number' && Number.isFinite(w.used_percent)
        ? Math.min(100, Math.max(0, Math.round(w.used_percent)))
        : null;
    if (usedPercent === null) return null;

    const winSec =
      typeof w.limit_window_seconds === 'number' && Number.isFinite(w.limit_window_seconds)
        ? w.limit_window_seconds
        : fallbackKey === '5h'
          ? 18_000
          : 604_800;
    const key: '5h' | '7d' = winSec <= 86_400 ? '5h' : '7d';
    const resetsInSeconds =
      typeof w.reset_after_seconds === 'number' && Number.isFinite(w.reset_after_seconds)
        ? Math.max(0, Math.floor(w.reset_after_seconds))
        : typeof w.reset_at === 'number' && Number.isFinite(w.reset_at)
          ? Math.max(0, Math.floor(w.reset_at - Date.now() / 1000))
          : 0;
    const usedTokens =
      key === '5h' ? Math.max(0, Math.floor(localUsed?.used5h ?? 0)) : Math.max(0, Math.floor(localUsed?.used7d ?? 0));

    return {
      key,
      used: usedTokens,
      limit: null,
      remaining: Math.max(0, 100 - usedPercent),
      percentUsed: usedPercent,
      resetsInSeconds
    };
  };

  const windows: CustomRollingWindowItem[] = [];
  const primary = parseWindow(rateLimit.primary_window, '5h');
  if (primary) windows.push(primary);
  const secondary = parseWindow(rateLimit.secondary_window, '7d');
  if (secondary && !windows.some((item) => item.key === secondary.key)) {
    windows.push(secondary);
  }

  return windows.length > 0 ? windows : null;
}

/**
 * Fetches live subscription quota (`5h` primary_window & `7d` secondary_window)
 * from ChatGPT's official Codex usage endpoint (`GET https://chatgpt.com/backend-api/wham/usage`)
 * using the OAuth access_token stored in `<codexHome>/auth.json`.
 */
export async function fetchChatGptCodexQuota(
  codexHomeDir: string,
  localUsed?: { used5h?: number; used7d?: number; used30d?: number }
): Promise<CustomRollingWindowItem[] | null> {
  const authPath = join(codexHomeDir, 'auth.json');
  if (!existsSync(authPath)) return null;

  let accessToken = '';
  let accountId = '';
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf-8')) as {
      tokens?: { access_token?: string; account_id?: string };
    };
    accessToken = typeof parsed?.tokens?.access_token === 'string' ? parsed.tokens.access_token.trim() : '';
    accountId = typeof parsed?.tokens?.account_id === 'string' ? parsed.tokens.account_id.trim() : '';
  } catch {
    return null;
  }

  if (!accessToken) return null;

  const cacheKey = `${authPath}|${accountId}`;
  const cached = chatGptQuotaCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CHATGPT_QUOTA_CACHE_TTL_MS) {
    return cached.windows;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'codex-cli/1.0'
    };
    if (accountId) {
      headers['ChatGPT-Account-Id'] = accountId;
    }

    const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      chatGptQuotaCache.set(cacheKey, { windows: null, fetchedAt: Date.now() });
      return null;
    }

    const json = await res.json();
    const windows = parseChatGptWhamUsagePayload(json, localUsed);
    chatGptQuotaCache.set(cacheKey, { windows, fetchedAt: Date.now() });
    return windows;
  } catch {
    chatGptQuotaCache.set(cacheKey, { windows: null, fetchedAt: Date.now() });
    return null;
  }
}

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.floor(num);
}

/**
 * Extracts rate-limit headers from standard OpenAI-compatible (OpenAI, Groq, Together, custom proxies)
 * and Anthropic HTTP responses. Returns null if no recognizable rate-limit headers are present.
 */
export function parseRateLimitHeaders(
  headers: Headers,
  now = Date.now()
): CapturedRateLimitSnapshot | null {
  const limitTokens =
    parsePositiveInt(headers.get('x-ratelimit-limit-tokens')) ??
    parsePositiveInt(headers.get('anthropic-ratelimit-tokens-limit'));
  const remainingTokens =
    parsePositiveInt(headers.get('x-ratelimit-remaining-tokens')) ??
    parsePositiveInt(headers.get('anthropic-ratelimit-tokens-remaining'));
  const resetTokens =
    headers.get('x-ratelimit-reset-tokens')?.trim() ||
    headers.get('anthropic-ratelimit-tokens-reset')?.trim() ||
    undefined;

  const limitRequests =
    parsePositiveInt(headers.get('x-ratelimit-limit-requests')) ??
    parsePositiveInt(headers.get('anthropic-ratelimit-requests-limit'));
  const remainingRequests =
    parsePositiveInt(headers.get('x-ratelimit-remaining-requests')) ??
    parsePositiveInt(headers.get('anthropic-ratelimit-requests-remaining'));
  const resetRequests =
    headers.get('x-ratelimit-reset-requests')?.trim() ||
    headers.get('anthropic-ratelimit-requests-reset')?.trim() ||
    undefined;

  if (
    limitTokens === undefined &&
    remainingTokens === undefined &&
    limitRequests === undefined &&
    remainingRequests === undefined
  ) {
    return null;
  }

  return {
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetTokens ? { resetTokens } : {}),
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(resetRequests ? { resetRequests } : {}),
    capturedAt: now
  };
}

function normalizeGatewayKey(baseUrl: string, model: string): string {
  const cleanUrl = (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  const cleanModel = (model || '').trim().toLowerCase();
  return `${cleanUrl}|${cleanModel}`;
}

export class GatewayRateLimitStore {
  private readonly snapshots = new Map<string, CapturedRateLimitSnapshot>();

  public capture(baseUrl: string, model: string, headers: Headers, now = Date.now()): void {
    const parsed = parseRateLimitHeaders(headers, now);
    if (!parsed) return;
    this.snapshots.set(normalizeGatewayKey(baseUrl, model), parsed);
    // Also index by baseUrl alone as fallback when model IDs differ slightly across aliases
    this.snapshots.set(normalizeGatewayKey(baseUrl, '*'), parsed);
  }

  public get(baseUrl: string, model: string, maxAgeMs = 60 * 60 * 1000): CapturedRateLimitSnapshot | null {
    const now = Date.now();
    const exact = this.snapshots.get(normalizeGatewayKey(baseUrl, model));
    if (exact && now - exact.capturedAt <= maxAgeMs) {
      return exact;
    }
    const fallback = this.snapshots.get(normalizeGatewayKey(baseUrl, '*'));
    if (fallback && now - fallback.capturedAt <= maxAgeMs) {
      return fallback;
    }
    return null;
  }
}

export const defaultGatewayRateLimitStore = new GatewayRateLimitStore();

const openRouterQuotaCache = new Map<string, { value: OpenRouterCreditSnapshot; fetchedAt: number }>();
const OPENROUTER_CACHE_TTL_MS = 60_000;

/**
 * Queries OpenRouter's official GET /api/v1/key endpoint for credit limits and usage.
 * Cached for 60s per key prefix to avoid unnecessary upstream traffic.
 */
export async function fetchOpenRouterKeyQuota(
  apiKey: string,
  baseUrl = 'https://openrouter.ai/api/v1'
): Promise<OpenRouterCreditSnapshot | null> {
  const trimmedKey = (apiKey || '').trim();
  if (!trimmedKey) return null;

  const cacheKey = `${baseUrl}|${trimmedKey.slice(0, 12)}:${trimmedKey.slice(-6)}`;
  const cached = openRouterQuotaCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < OPENROUTER_CACHE_TTL_MS) {
    return cached.value;
  }

  try {
    const keyUrl = baseUrl.replace(/\/+$/, '').endsWith('/api/v1')
      ? `${baseUrl.replace(/\/+$/, '')}/key`
      : 'https://openrouter.ai/api/v1/key';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = await fetch(keyUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${trimmedKey}` },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) return null;
    const payload = (await res.json()) as {
      data?: {
        limit?: number | null;
        usage?: number;
        limit_remaining?: number | null;
        is_free_tier?: boolean;
      };
    };
    const data = payload?.data;
    if (!data) return null;

    const limitUsd = typeof data.limit === 'number' && Number.isFinite(data.limit) ? data.limit : null;
    const usedUsd = typeof data.usage === 'number' && Number.isFinite(data.usage) ? Math.max(0, data.usage) : 0;
    const remainingUsd =
      typeof data.limit_remaining === 'number' && Number.isFinite(data.limit_remaining)
        ? Math.max(0, data.limit_remaining)
        : limitUsd !== null
          ? Math.max(0, limitUsd - usedUsd)
          : null;

    const snapshot: OpenRouterCreditSnapshot = {
      limitUsd,
      usedUsd,
      remainingUsd,
      isFreeTier: Boolean(data.is_free_tier)
    };
    openRouterQuotaCache.set(cacheKey, { value: snapshot, fetchedAt: Date.now() });
    return snapshot;
  } catch {
    return null;
  }
}

const oneApiBillingCache = new Map<string, { value: OpenRouterCreditSnapshot | null; fetchedAt: number }>();
const ONEAPI_CACHE_TTL_MS = 60_000;

export function parseOneApiBillingPayloads(
  subscriptionPayload: unknown,
  usagePayload?: unknown
): OpenRouterCreditSnapshot | null {
  if (!subscriptionPayload || typeof subscriptionPayload !== 'object') return null;
  const sub = subscriptionPayload as Record<string, unknown>;
  const hardLimit =
    typeof sub.hard_limit_usd === 'number' && Number.isFinite(sub.hard_limit_usd)
      ? sub.hard_limit_usd
      : typeof sub.system_hard_limit_usd === 'number' && Number.isFinite(sub.system_hard_limit_usd)
        ? sub.system_hard_limit_usd
        : null;
  if (hardLimit === null || hardLimit <= 0) return null;

  let usedUsd = 0;
  if (usagePayload && typeof usagePayload === 'object') {
    const usage = usagePayload as Record<string, unknown>;
    if (typeof usage.total_usage === 'number' && Number.isFinite(usage.total_usage)) {
      // OneAPI / NewAPI / OpenAI legacy billing returns total_usage in US cents
      usedUsd = Math.max(0, usage.total_usage / 100);
    }
  }

  return {
    limitUsd: hardLimit,
    usedUsd,
    remainingUsd: Math.max(0, hardLimit - usedUsd),
    isFreeTier: false
  };
}

/**
 * Probes OneAPI / NewAPI compatible relays (e.g. api.xingchiapi.com/v1) using OpenAI's legacy
 * `/v1/dashboard/billing/subscription` and `/v1/dashboard/billing/usage` endpoints.
 */
export async function fetchOneApiBillingQuota(
  baseUrl: string,
  apiKey?: string | null
): Promise<OpenRouterCreditSnapshot | null> {
  const trimmedKey = (apiKey || '').trim();
  if (!trimmedKey) return null;

  let origin: string;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'api.openai.com' ||
      host === 'api.anthropic.com' ||
      host === 'openrouter.ai' ||
      host.endsWith('.googleapis.com')
    ) {
      return null;
    }
    origin = parsed.origin;
  } catch {
    return null;
  }

  const cacheKey = `${origin}|${trimmedKey.slice(0, 12)}:${trimmedKey.slice(-6)}`;
  const cached = oneApiBillingCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < ONEAPI_CACHE_TTL_MS) {
    return cached.value;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_500);
    const headers = {
      Authorization: `Bearer ${trimmedKey}`,
      Accept: 'application/json'
    };

    const subRes = await fetch(`${origin}/v1/dashboard/billing/subscription`, {
      method: 'GET',
      headers,
      signal: controller.signal
    });
    if (!subRes.ok) {
      clearTimeout(timer);
      oneApiBillingCache.set(cacheKey, { value: null, fetchedAt: Date.now() });
      return null;
    }
    const subJson = await subRes.json();

    const now = new Date();
    const startDate = new Date(now.getTime() - 99 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const endDate = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    let usageJson: unknown = null;
    try {
      const usageRes = await fetch(
        `${origin}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
        { method: 'GET', headers, signal: controller.signal }
      );
      if (usageRes.ok) {
        usageJson = await usageRes.json();
      }
    } catch {
      // Subscription limit alone is still useful if usage endpoint is disabled
    } finally {
      clearTimeout(timer);
    }

    const snapshot = parseOneApiBillingPayloads(subJson, usageJson);
    oneApiBillingCache.set(cacheKey, { value: snapshot, fetchedAt: Date.now() });
    return snapshot;
  } catch {
    oneApiBillingCache.set(cacheKey, { value: null, fetchedAt: Date.now() });
    return null;
  }
}
