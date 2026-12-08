import {
  isValidOpenRouterBaseUrl,
  isValidOpenAIBaseUrl,
  isValidAIGatewayUrl,
  normalizeOpenRouterBaseUrl
} from '../vault/vault-manager';
import { redactSecrets, safeErrorExcerpt } from '../../service/providers/redaction';
import { defaultGatewayRateLimitStore } from '../../server/gateway-quota-tracker';

const REASONING_MODEL_PATTERN =
  /^(?:(?:openai|opencode|codex)\/)?(?:o[1-9](?:[-_].*)?|gpt-[56](?:[._-].*)?|codex(?:[-_].*)?|.*-(?:sol|astra|luna|terra)(?:[-_].*)?)$/i;

/**
 * Returns true for OpenAI/OpenCode reasoning models (o1, o3, o4, gpt-5, gpt-6, codex, sol/astra/luna/terra)
 * that require `max_completion_tokens`, support `store: false`, and reject custom `temperature` values.
 */
export function isReasoningModel(model: string): boolean {
  const trimmed = (model || '').trim();
  if (!trimmed) return false;
  return REASONING_MODEL_PATTERN.test(trimmed);
}

/**
 * OpenCode and Custom gateways are both user-supplied OpenAI-compatible endpoints.
 */
export function isCustomLikeProvider(provider: string): boolean {
  return provider === 'custom' || provider === 'opencode';
}

function buildGatewayHeaders(
  provider: string,
  apiKey?: string,
  customHeaders?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  if (provider === 'opencode') {
    headers['User-Agent'] = 'opencode/1.0.0';
  } else {
    headers['User-Agent'] = 'EmployeeAgents/1.0.0';
  }
  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      if (k.trim() && typeof v === 'string') {
        headers[k.trim()] = v;
      }
    }
  }
  return headers;
}

export interface ProbeResult {
  success: boolean;
  latencyMs?: number;
  error?: string;
}

export type ChatMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_text'; text: string }
  | { type: 'output_text'; text: string }
  | { type: 'input_image'; image_url: string };

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | ChatMessageContentPart[] | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface NativeToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatCompletionParams {
  baseUrl: string;
  apiKey: string;
  model: string;
  provider: string;
  apiFormat?: 'auto' | 'chat_completions' | 'responses';
  headers?: Record<string, string>;
  systemPrompt?: string;
  messages: ChatMessage[];
  tools?: OpenAIToolDefinition[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface ChatCompletionResult {
  success: boolean;
  content?: string;
  toolCalls?: NativeToolCall[];
  error?: string;
  usage?: TokenUsage | null;
}

export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costUsd?: number | null;
}

function toNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function extractUsage(payload: unknown): TokenUsage | null {
  if (!payload || typeof payload !== 'object') return null;

  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return null;

  const record = usage as Record<string, unknown>;
  const inputTokens = toNullableNumber(record.prompt_tokens ?? record.input_tokens);
  const outputTokens = toNullableNumber(record.completion_tokens ?? record.output_tokens);
  const totalTokens =
    toNullableNumber(record.total_tokens) ??
    (inputTokens !== null || outputTokens !== null
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : null);

  if (inputTokens === null && outputTokens === null && totalTokens === null) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd: toNullableNumber(record.cost ?? record.total_cost)
  };
}

export interface AIGatewayClientOptions {
  allowLoopbackTestHost?: boolean;
  fetchImpl?: typeof fetch;
}

function isAllowedTestLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

export class AIGatewayClient {
  private static readonly rememberedApiFormat = new Map<string, 'chat_completions' | 'responses'>();
  private readonly allowLoopbackTestHost: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AIGatewayClientOptions = {}) {
    this.allowLoopbackTestHost = options.allowLoopbackTestHost === true;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private validateOpenRouterTarget(
    provider: string,
    baseUrl: string
  ): { ok: true; cleanBaseUrl: string } | { ok: false; error: string } {
    if (!baseUrl || !baseUrl.trim()) {
      return { ok: false, error: 'Base URL cannot be empty.' };
    }

    const isSupported =
      provider === 'openrouter' ||
      provider === 'openai' ||
      isCustomLikeProvider(provider);

    if (!isSupported) {
      return {
        ok: false,
        error: 'Unsupported AI provider.'
      };
    }

    const isAllowed =
      (provider === 'openrouter' && isValidOpenRouterBaseUrl(baseUrl)) ||
      (provider === 'openai' && isValidOpenAIBaseUrl(baseUrl)) ||
      (this.allowLoopbackTestHost && isAllowedTestLoopbackUrl(baseUrl)) ||
      isValidAIGatewayUrl(baseUrl);

    if (!isAllowed) {
      return {
        ok: false,
        error:
          provider === 'openai'
            ? 'Invalid OpenAI base URL. Must use HTTPS and api.openai.com.'
            : 'Invalid OpenRouter base URL. Must use HTTPS and an official openrouter.ai host.'
      };
    }

    return {
      ok: true,
      cleanBaseUrl: normalizeOpenRouterBaseUrl(baseUrl, provider)
    };
  }

  /**
   * Sends a completion request exclusively to the validated OpenRouter gateway.
   */
  public async chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const { baseUrl, apiKey, model, provider, systemPrompt, messages, timeoutMs, signal } = params;
    const knownSecrets = apiKey ? [apiKey.trim()] : [];

    if (signal?.aborted) {
      return { success: false, error: 'Request cancelled.' };
    }

    const targetValidation = this.validateOpenRouterTarget(provider, baseUrl);
    if (!targetValidation.ok) {
      return {
        success: false,
        error: redactSecrets(targetValidation.error, knownSecrets)
      };
    }

    if ((!apiKey || !apiKey.trim()) && provider !== 'custom') {
      return { success: false, error: 'API key is required.' };
    }

    const cleanBaseUrl = targetValidation.cleanBaseUrl;
    const effectiveTimeoutMs = timeoutMs ?? 120000;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const normalizedChatBase = cleanBaseUrl.replace(/\/responses$/i, '');
      const openRouterUrl = normalizedChatBase.endsWith('/chat/completions')
        ? normalizedChatBase
        : `${normalizedChatBase}/chat/completions`;

      const formattedMessages = [...messages];

      // Inject systemPrompt once into the first user message so proxies that strip `{ role: 'system' }`
      // still receive the persona without duplicating tokens or polluting the latest user turn.
      if (systemPrompt && systemPrompt.trim()) {
        const firstUserIdx = formattedMessages.findIndex((m) => m.role === 'user');
        if (firstUserIdx >= 0) {
          const original = formattedMessages[firstUserIdx];
          if (typeof original.content === 'string') {
            if (!original.content.includes('[Agent Persona') && !original.content.includes('<openbot_persona>')) {
              formattedMessages[firstUserIdx] = {
                ...original,
                content: `[Agent Persona & Instructions:\n${systemPrompt.trim()}\n]\n\n${original.content}`
              };
            }
          } else if (Array.isArray(original.content)) {
            const clonedParts = original.content.map((p) => (p && typeof p === 'object' ? { ...p } : p));
            const textPart = (clonedParts as Array<{ type: string; text?: string }>).find((p) => p.type === 'text');
            if (textPart && typeof textPart.text === 'string') {
              if (!textPart.text.includes('[Agent Persona')) {
                textPart.text = `[Agent Persona & Instructions:\n${systemPrompt.trim()}\n]\n\n${textPart.text}`;
              }
            } else {
              (clonedParts as ChatMessageContentPart[]).unshift({
                type: 'text',
                text: `[Agent Persona & Instructions:\n${systemPrompt.trim()}\n]`
              });
            }
            formattedMessages[firstUserIdx] = {
              ...original,
              content: clonedParts
            };
          }
        } else {
          formattedMessages.unshift({ role: 'system', content: systemPrompt });
        }
      }

      const reasoning = isReasoningModel(model);
      const useStoreFalse = isCustomLikeProvider(provider) || reasoning;
      const hasTools = Boolean(params.tools && params.tools.length > 0);

      const buildResponsesPayload = (includeTools: boolean) => {
        const systemParts: string[] = [];
        if (systemPrompt && systemPrompt.trim()) {
          systemParts.push(systemPrompt.trim());
        }
        const inputItems: Array<{
          role: 'user' | 'assistant';
          content:
            | string
            | Array<
                | { type: 'input_text' | 'output_text'; text: string }
                | { type: 'input_image'; image_url: string }
              >;
        }> = [];
        for (const m of messages) {
          if (m.role === 'system') {
            const sysText =
              typeof m.content === 'string'
                ? m.content
                : Array.isArray(m.content)
                  ? m.content
                      .map((p) =>
                        p && typeof p === 'object' && 'text' in p && typeof p.text === 'string'
                          ? p.text
                          : ''
                      )
                      .filter(Boolean)
                      .join('\n')
                  : '';
            if (sysText.trim()) systemParts.push(sysText.trim());
            continue;
          }

          const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
          if (Array.isArray(m.content)) {
            const parts: Array<
              | { type: 'input_text' | 'output_text'; text: string }
              | { type: 'input_image'; image_url: string }
            > = [];
            for (const part of m.content) {
              if (!part || typeof part !== 'object') continue;
              const rec = part as Record<string, unknown>;
              if (
                (rec.type === 'text' || rec.type === 'input_text' || rec.type === 'output_text') &&
                typeof rec.text === 'string'
              ) {
                parts.push({
                  type: role === 'assistant' ? 'output_text' : 'input_text',
                  text: rec.text
                });
              } else if (rec.type === 'image_url') {
                const url =
                  typeof rec.image_url === 'string'
                    ? rec.image_url
                    : rec.image_url &&
                        typeof rec.image_url === 'object' &&
                        typeof (rec.image_url as { url?: unknown }).url === 'string'
                      ? (rec.image_url as { url: string }).url
                      : '';
                if (url.trim()) {
                  parts.push({ type: 'input_image', image_url: url.trim() });
                }
              } else if (
                rec.type === 'input_image' &&
                typeof rec.image_url === 'string' &&
                rec.image_url.trim()
              ) {
                parts.push({ type: 'input_image', image_url: rec.image_url.trim() });
              }
            }
            inputItems.push({
              role,
              content: parts.length > 0 ? parts : ''
            });
          } else {
            const textContent = typeof m.content === 'string' ? m.content : String(m.content ?? '');
            inputItems.push({
              role,
              content: textContent
            });
          }
        }
        return JSON.stringify({
          model,
          ...(systemParts.length > 0 ? { instructions: systemParts.join('\n\n') } : {}),
          input: inputItems.length > 0 ? inputItems : [{ role: 'user', content: '' }],
          store: false,
          ...(includeTools && params.tools
            ? {
                tools: params.tools.map((t) => ({
                  type: 'function',
                  name: t.function.name,
                  description: t.function.description,
                  parameters: t.function.parameters
                }))
              }
            : {}),
          stream: Boolean(params.onDelta)
        });
      };

      const requestHeaders = buildGatewayHeaders(provider, apiKey, params.headers);

      const callResponsesEndpoint = async (): Promise<Response> => {
        const responsesUrl = cleanBaseUrl.endsWith('/responses')
          ? cleanBaseUrl
          : cleanBaseUrl.endsWith('/chat/completions')
            ? cleanBaseUrl.replace(/\/chat\/completions$/, '/responses')
            : `${cleanBaseUrl}/responses`;
        let res = await this.fetchImpl(responsesUrl, {
          method: 'POST',
          headers: requestHeaders,
          body: buildResponsesPayload(hasTools),
          signal: controller.signal
        });
        if (!res.ok && hasTools && (res.status === 400 || res.status === 422)) {
          res = await this.fetchImpl(responsesUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: buildResponsesPayload(false),
            signal: controller.signal
          });
        }
        return res;
      };

      const buildChatCompletionsPayload = (includeTools: boolean) =>
        JSON.stringify({
          model,
          messages: formattedMessages,
          ...(reasoning ? {} : { temperature: 0.7 }),
          ...(useStoreFalse ? { store: false } : {}),
          ...(includeTools && params.tools && params.tools.length > 0
            ? { tools: params.tools, tool_choice: 'auto' }
            : {}),
          stream: Boolean(params.onDelta),
          ...(cleanBaseUrl.includes('openrouter.ai') ? { usage: { include: true } } : {})
        });

      const callChatCompletionsEndpoint = async (): Promise<Response> => {
        let res = await this.fetchImpl(openRouterUrl, {
          method: 'POST',
          headers: requestHeaders,
          body: buildChatCompletionsPayload(hasTools),
          signal: controller.signal
        });
        if (!res.ok && hasTools && (res.status === 400 || res.status === 422)) {
          res = await this.fetchImpl(openRouterUrl, {
            method: 'POST',
            headers: requestHeaders,
            body: buildChatCompletionsPayload(false),
            signal: controller.signal
          });
        }
        return res;
      };

      const isCustomOrReasoning = isCustomLikeProvider(provider) || isReasoningModel(model);
      const fallbackStatuses = isCustomOrReasoning ? [400, 404, 405, 422, 501] : [404, 405, 501];
      const rememberFormat = (fmt: 'chat_completions' | 'responses') => {
        if (AIGatewayClient.rememberedApiFormat.size >= 200) {
          const oldestKey = AIGatewayClient.rememberedApiFormat.keys().next().value;
          if (oldestKey !== undefined) AIGatewayClient.rememberedApiFormat.delete(oldestKey);
        }
        AIGatewayClient.rememberedApiFormat.set(formatCacheKey, fmt);
      };
      const requestedFormat = params.apiFormat || 'auto';
      const formatCacheKey = `${cleanBaseUrl}::${model}`;
      let response: Response;

      if (requestedFormat === 'responses') {
        response = await callResponsesEndpoint();
      } else if (requestedFormat === 'chat_completions') {
        response = await callChatCompletionsEndpoint();
      } else {
        const cachedFormat = AIGatewayClient.rememberedApiFormat.get(formatCacheKey);
        const startWithResponses =
          cachedFormat === 'responses' ||
          (!cachedFormat &&
            (cleanBaseUrl.endsWith('/responses') ||
              (provider === 'opencode' && !cleanBaseUrl.endsWith('/chat/completions'))));

        if (startWithResponses) {
          response = await callResponsesEndpoint();
          if (response.ok) {
            rememberFormat('responses');
          } else if (!cleanBaseUrl.endsWith('/responses') && fallbackStatuses.includes(response.status)) {
            const chatFallback = await callChatCompletionsEndpoint();
            if (chatFallback.ok) {
              rememberFormat('chat_completions');
              response = chatFallback;
            }
          }
        } else {
          response = await callChatCompletionsEndpoint();
          if (response.ok) {
            rememberFormat('chat_completions');
          } else if (!cleanBaseUrl.endsWith('/chat/completions') && fallbackStatuses.includes(response.status)) {
            const responsesFallback = await callResponsesEndpoint();
            if (responsesFallback.ok) {
              rememberFormat('responses');
              response = responsesFallback;
            }
          }
        }
      }
      clearTimeout(timeoutId);

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const safeExcerpt = redactSecrets(safeErrorExcerpt(errText, 150), knownSecrets);
        return {
          success: false,
          error: `API error (${response.status}): ${safeExcerpt}`
        };
      }

      let text = '';
      let usage: TokenUsage | null = null;
      const toolCalls: NativeToolCall[] = [];
      const streamedToolCalls = new Map<number, { id?: string; name: string; argsRaw: string }>();

      const parseArgsJson = (rawArgs: unknown): Record<string, unknown> => {
        if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
          return rawArgs as Record<string, unknown>;
        }
        if (typeof rawArgs === 'string' && rawArgs.trim()) {
          try {
            const parsed = JSON.parse(rawArgs);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return parsed as Record<string, unknown>;
            }
          } catch {
            // Ignore malformed tool args
          }
        }
        return {};
      };

      let streamDone = false;
      let streamError: string | null = null;
      let incompleteReason: string | null = null;
      let lastEventType = '';
      let hadReasoning = false;
      const responsesFnCalls = new Map<
        string,
        { id?: string; name: string; argsRaw: string; finalized?: boolean }
      >();
      const seenToolCallKeys = new Set<string>();

      const pushToolCallOnce = (tc: { id?: string; name: string; arguments: Record<string, unknown> }) => {
        const cleanName = tc.name.trim();
        if (!cleanName) return;
        const dedupKey = tc.id ? `id:${tc.id}` : `sig:${cleanName}:${JSON.stringify(tc.arguments)}`;
        if (seenToolCallKeys.has(dedupKey)) return;
        seenToolCallKeys.add(dedupKey);
        toolCalls.push({
          ...(tc.id ? { id: tc.id } : {}),
          name: cleanName,
          arguments: tc.arguments
        });
      };

      const extractFromResponsesPayload = (respObj: unknown): void => {
        if (!respObj || typeof respObj !== 'object') return;
        const r = respObj as {
          output_text?: unknown;
          output?: Array<{
            type?: unknown;
            content?: Array<{ text?: unknown }>;
            call_id?: unknown;
            id?: unknown;
            name?: unknown;
            arguments?: unknown;
          }>;
        };
        if (!text && typeof r.output_text === 'string' && r.output_text) {
          text += r.output_text;
          params.onDelta?.(r.output_text);
        }
        if (Array.isArray(r.output)) {
          for (const item of r.output) {
            if (item?.type === 'message' && Array.isArray(item.content)) {
              if (!text) {
                let itemText = '';
                for (const part of item.content) {
                  if (typeof part?.text === 'string') itemText += part.text;
                }
                if (itemText) {
                  text += itemText;
                  params.onDelta?.(itemText);
                }
              }
            } else if (item?.type === 'function_call' && typeof item.name === 'string') {
              const callId =
                typeof item.call_id === 'string' && item.call_id.trim()
                  ? item.call_id.trim()
                  : typeof item.id === 'string' && item.id.trim()
                    ? item.id.trim()
                    : undefined;
              pushToolCallOnce({
                ...(callId ? { id: callId } : {}),
                name: item.name.trim(),
                arguments: parseArgsJson(item.arguments)
              });
            }
          }
        }
      };

      const processSseLine = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const dataPayload = trimmed.slice(5).trim();
        if (dataPayload === '[DONE]') {
          streamDone = true;
          return;
        }
        try {
          const chunkJson = JSON.parse(dataPayload);
          if (typeof chunkJson?.type === 'string' && chunkJson.type) {
            lastEventType = chunkJson.type;
          }

          if (chunkJson?.type === 'error' || chunkJson?.type === 'response.failed') {
            const errMsg =
              chunkJson?.response?.error?.message ||
              chunkJson?.error?.message ||
              (typeof chunkJson?.message === 'string' ? chunkJson.message : '') ||
              'AI Gateway stream failed.';
            streamError = String(errMsg);
            streamDone = true;
            return;
          }

          if (chunkJson?.type === 'response.incomplete') {
            usage = extractUsage(chunkJson?.response ?? chunkJson) ?? usage;
            extractFromResponsesPayload(chunkJson?.response);
            const reason =
              chunkJson?.response?.incomplete_details?.reason ||
              chunkJson?.incomplete_details?.reason ||
              'incomplete';
            incompleteReason = String(reason);
            streamDone = true;
            return;
          }

          if (
            chunkJson?.type === 'response.completed' ||
            chunkJson?.type === 'response.done'
          ) {
            usage = extractUsage(chunkJson?.response ?? chunkJson) ?? usage;
            extractFromResponsesPayload(chunkJson?.response);
            streamDone = true;
            return;
          }

          const reasoningDelta =
            ((chunkJson?.type === 'response.reasoning_summary_text.delta' ||
              chunkJson?.type === 'response.reasoning_text.delta') &&
            typeof chunkJson?.delta === 'string'
              ? chunkJson.delta
              : '') ||
            (typeof chunkJson?.choices?.[0]?.delta?.reasoning_content === 'string'
              ? chunkJson.choices[0].delta.reasoning_content
              : '') ||
            (typeof chunkJson?.choices?.[0]?.delta?.reasoning === 'string'
              ? chunkJson.choices[0].delta.reasoning
              : '');
          if (reasoningDelta) {
            hadReasoning = true;
            params.onReasoningDelta?.(reasoningDelta);
          }

          const delta =
            (chunkJson?.type === 'response.output_text.delta' && typeof chunkJson?.delta === 'string'
              ? chunkJson.delta
              : '') ||
            chunkJson?.choices?.[0]?.delta?.content ||
            chunkJson?.choices?.[0]?.message?.content ||
            '';
          if (delta) {
            text += delta;
            params.onDelta?.(delta);
          }

          if (
            chunkJson?.type === 'response.output_item.added' &&
            chunkJson?.item?.type === 'function_call' &&
            typeof chunkJson.item.name === 'string'
          ) {
            const key =
              (typeof chunkJson.item.id === 'string' && chunkJson.item.id) ||
              (typeof chunkJson.item.call_id === 'string' && chunkJson.item.call_id) ||
              `idx:${String(chunkJson.output_index ?? responsesFnCalls.size)}`;
            const callId =
              typeof chunkJson.item.call_id === 'string' && chunkJson.item.call_id
                ? chunkJson.item.call_id
                : typeof chunkJson.item.id === 'string' && chunkJson.item.id
                  ? chunkJson.item.id
                  : undefined;
            responsesFnCalls.set(key, {
              ...(callId ? { id: callId } : {}),
              name: chunkJson.item.name.trim(),
              argsRaw: typeof chunkJson.item.arguments === 'string' ? chunkJson.item.arguments : ''
            });
          }

          if (
            chunkJson?.type === 'response.function_call_arguments.delta' &&
            typeof chunkJson?.delta === 'string'
          ) {
            const key =
              (typeof chunkJson.item_id === 'string' && chunkJson.item_id) ||
              `idx:${String(chunkJson.output_index ?? 0)}`;
            const existing = responsesFnCalls.get(key);
            if (existing) {
              existing.argsRaw += chunkJson.delta;
            }
          }

          if (
            chunkJson?.type === 'response.function_call_arguments.done' &&
            typeof chunkJson?.arguments === 'string'
          ) {
            const key =
              (typeof chunkJson.item_id === 'string' && chunkJson.item_id) ||
              `idx:${String(chunkJson.output_index ?? 0)}`;
            const existing = responsesFnCalls.get(key);
            if (existing) {
              existing.argsRaw = chunkJson.arguments;
            }
          }

          if (
            chunkJson?.type === 'response.output_item.done' &&
            chunkJson?.item?.type === 'function_call' &&
            typeof chunkJson.item.name === 'string'
          ) {
            const key =
              (typeof chunkJson.item.id === 'string' && chunkJson.item.id) ||
              (typeof chunkJson.item.call_id === 'string' && chunkJson.item.call_id) ||
              `idx:${String(chunkJson.output_index ?? 0)}`;
            const existing = responsesFnCalls.get(key);
            if (existing) existing.finalized = true;
            const callId =
              typeof chunkJson.item.call_id === 'string' && chunkJson.item.call_id
                ? chunkJson.item.call_id
                : typeof chunkJson.item.id === 'string' && chunkJson.item.id
                  ? chunkJson.item.id
                  : undefined;
            pushToolCallOnce({
              ...(callId ? { id: callId } : {}),
              name: chunkJson.item.name.trim(),
              arguments: parseArgsJson(chunkJson.item.arguments)
            });
          }

          const deltaCalls =
            chunkJson?.choices?.[0]?.delta?.tool_calls ||
            chunkJson?.choices?.[0]?.message?.tool_calls;
          if (Array.isArray(deltaCalls)) {
            for (let idx = 0; idx < deltaCalls.length; idx++) {
              const tc = deltaCalls[idx];
              const callIdx = typeof tc?.index === 'number' ? tc.index : idx;
              const entry = streamedToolCalls.get(callIdx) || { name: '', argsRaw: '' };
              if (typeof tc?.id === 'string') entry.id = tc.id;
              if (typeof tc?.function?.name === 'string') entry.name += tc.function.name;
              if (typeof tc?.function?.arguments === 'string') entry.argsRaw += tc.function.arguments;
              streamedToolCalls.set(callIdx, entry);
            }
          }
          usage = extractUsage(chunkJson?.response ?? chunkJson) ?? usage;
        } catch {
          // Ignore partial/unparseable chunk
        }
      };

      const flushStreamedToolCalls = (): void => {
        for (const entry of responsesFnCalls.values()) {
          if (!entry.finalized && entry.name.trim()) {
            pushToolCallOnce({
              ...(entry.id ? { id: entry.id } : {}),
              name: entry.name.trim(),
              arguments: parseArgsJson(entry.argsRaw)
            });
          }
        }
        for (const entry of streamedToolCalls.values()) {
          if (entry.name.trim()) {
            pushToolCallOnce({
              ...(entry.id ? { id: entry.id } : {}),
              name: entry.name.trim(),
              arguments: parseArgsJson(entry.argsRaw)
            });
          }
        }
      };

      defaultGatewayRateLimitStore.capture(cleanBaseUrl, model, response.headers);

      const contentType = response.headers.get('content-type') || '';
      if (params.onDelta && response.body && contentType.includes('text/event-stream')) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          // Wait cleanly under the primary request AbortController (effectiveTimeoutMs)
          // instead of cutting off slow reasoning models at a short artificial idle timer.
          while (!streamDone) {
            const readResult = await reader.read();
            if (readResult.done) break;
            buffer += decoder.decode(readResult.value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              processSseLine(line);
              if (streamDone) break;
            }
            if (streamDone) {
              void reader.cancel().catch(() => {});
              break;
            }
          }
          if (!streamDone && buffer.trim()) {
            processSseLine(buffer);
          }
        } finally {
          reader.releaseLock();
        }
        flushStreamedToolCalls();
      } else {
        const rawText = await response.text();
        if (rawText.trim().startsWith('data:')) {
          for (const line of rawText.split('\n')) {
            processSseLine(line);
          }
          flushStreamedToolCalls();
        } else {
          try {
          const data = JSON.parse(rawText);
          let responsesText = typeof data?.output_text === 'string' ? data.output_text : '';
          if (!responsesText && Array.isArray(data?.output)) {
            for (const item of data.output) {
              if (item?.type === 'message' && Array.isArray(item.content)) {
                for (const part of item.content) {
                  if (typeof part?.text === 'string') responsesText += part.text;
                }
              } else if (item?.type === 'function_call' && typeof item.name === 'string') {
                pushToolCallOnce({
                  ...(typeof item.call_id === 'string' ? { id: item.call_id } : {}),
                  name: item.name.trim(),
                  arguments: parseArgsJson(item.arguments)
                });
              }
            }
          }
          text =
            responsesText ||
            data?.choices?.[0]?.message?.content ||
            data?.choices?.[0]?.delta?.content ||
            data?.content?.[0]?.text ||
            '';
          const msgToolCalls = data?.choices?.[0]?.message?.tool_calls;
          if (Array.isArray(msgToolCalls)) {
            for (const tc of msgToolCalls) {
              const fnName = tc?.function?.name || tc?.name;
              if (typeof fnName === 'string' && fnName.trim()) {
                pushToolCallOnce({
                  ...(typeof tc?.id === 'string' ? { id: tc.id } : {}),
                  name: fnName.trim(),
                  arguments: parseArgsJson(tc?.function?.arguments ?? tc?.arguments)
                });
              }
            }
          }
          usage = extractUsage(data);
        } catch {
          const safeRaw = redactSecrets(safeErrorExcerpt(rawText, 150), knownSecrets);
          return {
            success: false,
            error: `Invalid response format: ${safeRaw}`
          };
        }
        }
      }

      if (streamError && !text && toolCalls.length === 0) {
        return {
          success: false,
          error: redactSecrets(streamError, knownSecrets)
        };
      }
      if (!text && toolCalls.length === 0) {
        if (incompleteReason) {
          return {
            success: false,
            error: `AI Gateway response incomplete (${incompleteReason}).`
          };
        }
        const diagParts: string[] = [];
        if (lastEventType) diagParts.push(`lastEvent=${lastEventType}`);
        if (hadReasoning) diagParts.push('reasoningOnly=true');
        const diagSuffix = diagParts.length > 0 ? ` (${diagParts.join(', ')})` : '';
        return { success: false, error: `No text choice returned by AI Gateway.${diagSuffix}` };
      }
      return {
        success: true,
        content: text ? redactSecrets(text, knownSecrets) : '',
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        usage
      };
    } catch (err: unknown) {
      clearTimeout(timeoutId);
      if (signal?.aborted) {
        return {
          success: false,
          error: 'Request cancelled.'
        };
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return {
          success: false,
          error: `AI request timed out after ${
            effectiveTimeoutMs < 1000
              ? `${effectiveTimeoutMs}ms`
              : `${Math.round(effectiveTimeoutMs / 1000)}s`
          }.`
        };
      }
      const rawErr = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: redactSecrets(rawErr, knownSecrets)
      };
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Tests reachability and authentication for the configured OpenRouter endpoint.
   */
  public async probeConnection(
    baseUrl: string,
    apiKey: string,
    model: string,
    provider: string,
    customHeaders?: Record<string, string>
  ): Promise<ProbeResult> {
    const knownSecrets = apiKey ? [apiKey.trim()] : [];

    const targetValidation = this.validateOpenRouterTarget(provider, baseUrl);
    if (!targetValidation.ok) {
      return {
        success: false,
        error: redactSecrets(targetValidation.error, knownSecrets)
      };
    }

    if (!isCustomLikeProvider(provider) && (!apiKey || !apiKey.trim())) {
      return { success: false, error: 'API key is required to test connection.' };
    }

    const start = Date.now();
    const cleanBaseUrl = targetValidation.cleanBaseUrl;

    try {
      const probeUrl = `${cleanBaseUrl}/models`;
      const headers = buildGatewayHeaders(provider, apiKey, customHeaders);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);

      const response = await this.fetchImpl(probeUrl, {
        method: 'GET',
        headers,
        signal: controller.signal
      });

      clearTimeout(timeoutId);
      const latencyMs = Date.now() - start;

      if (response.ok) {
        return { success: true, latencyMs };
      }

      if (isCustomLikeProvider(provider) || response.status === 404 || response.status === 405) {
        const pingResponse = await this.fetchImpl(`${cleanBaseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model || 'default',
            messages: [{ role: 'user', content: 'hi' }],
            store: false,
            ...(isReasoningModel(model) ? { max_completion_tokens: 1 } : { max_tokens: 1 })
          })
        });

        if (pingResponse.ok || pingResponse.status === 400) {
          return { success: true, latencyMs: Date.now() - start };
        }

        const responsesPing = await this.fetchImpl(`${cleanBaseUrl}/responses`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model || 'default',
            input: 'hi',
            store: false
          })
        });

        if (responsesPing.ok || responsesPing.status === 400) {
          return { success: true, latencyMs: Date.now() - start };
        }

        const errText = await responsesPing.text().catch(() => '');
        const safePingErr = redactSecrets(
          errText ? safeErrorExcerpt(errText, 120) : responsesPing.statusText,
          knownSecrets
        );
        return {
          success: false,
          error: `HTTP ${responsesPing.status}: ${safePingErr}`
        };
      }

      const errText = await response.text().catch(() => '');
      const safeErr = redactSecrets(
        errText ? safeErrorExcerpt(errText, 120) : response.statusText,
        knownSecrets
      );
      return {
        success: false,
        error: `HTTP ${response.status}: ${safeErr}`
      };
    } catch (err: unknown) {
      const latencyMs = Date.now() - start;
      if (err instanceof Error && err.name === 'AbortError') {
        return { success: false, latencyMs, error: 'Connection timed out after 8s.' };
      }
      const rawErr = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        latencyMs,
        error: redactSecrets(rawErr, knownSecrets)
      };
    }
  }
}
