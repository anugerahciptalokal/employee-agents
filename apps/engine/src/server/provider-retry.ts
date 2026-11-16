import type { ProviderError } from '@employee-agents/contracts/contracts/provider';
import type { ChatCompletionResult } from '../core/agents/ai-gateway-client';
import { shouldRetry, type RetryPolicyOptions } from '../service/providers/retry-policy';

/**
 * Classifies a gateway error string into a typed ProviderError for RetryPolicy evaluation.
 */
export function classifyGatewayFailure(errorMessage: string): ProviderError {
  const msg = (errorMessage || '').toLowerCase();
  if (/429|rate.?limit|too many requests/.test(msg)) {
    return { code: 'rate_limit', message: errorMessage, retryable: true };
  }
  if (/timeout|timed out|etimedout|aborterror/.test(msg)) {
    return { code: 'timeout', message: errorMessage, retryable: true };
  }
  if (/econnreset|econnrefused|enotfound|fetch failed|network/.test(msg)) {
    return { code: 'network', message: errorMessage, retryable: true };
  }
  if (/502|503|504|500|520|521|522|523|524|525|526|bad gateway|service unavailable|overloaded|cloudflare/.test(msg)) {
    return { code: 'provider_unavailable', message: errorMessage, retryable: true };
  }
  return { code: 'unknown', message: errorMessage, retryable: false };
}

/**
 * Executes a gateway completion function with bounded retry backoff on transient errors.
 */
export async function runCompletionWithRetry(
  fn: () => Promise<ChatCompletionResult>,
  options: RetryPolicyOptions = {},
  signal?: AbortSignal
): Promise<ChatCompletionResult> {
  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      return { success: false, error: 'Request cancelled.' };
    }
    const res = await fn();
    if (res.success || signal?.aborted) {
      return res;
    }
    const decision = shouldRetry({
      attempt,
      error: classifyGatewayFailure(res.error || ''),
      streamStarted: false,
      options
    });
    if (!decision.retry) {
      return res;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, decision.delayMs));
    attempt += 1;
  }
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

/**
 * Tracks consecutive provider failures and temporarily opens the circuit
 * to avoid hammering an unhealthy gateway/model.
 */
export class ProviderCircuitBreaker {
  private readonly states = new Map<string, { failures: number; openUntil: number }>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 30_000);
  }

  public isOpen(providerId: string, now = Date.now()): boolean {
    const state = this.states.get(providerId);
    if (!state) return false;
    if (state.openUntil > now) return true;
    return false;
  }

  public recordSuccess(providerId: string): void {
    this.states.delete(providerId);
  }

  public recordFailure(providerId: string, now = Date.now()): void {
    const prev = this.states.get(providerId) ?? { failures: 0, openUntil: 0 };
    const failures = prev.failures + 1;
    const openUntil = failures >= this.failureThreshold ? now + this.cooldownMs : 0;
    this.states.set(providerId, { failures, openUntil });
  }
}

export interface FailoverCandidate {
  id: string;
  run: () => Promise<ChatCompletionResult>;
}

/**
 * Executes completion across an ordered list of provider candidates with retry and circuit breaking.
 */
export async function runCompletionWithFailover(
  candidates: FailoverCandidate[],
  options: {
    retryOptions?: RetryPolicyOptions;
    circuitBreaker?: ProviderCircuitBreaker;
    signal?: AbortSignal;
  } = {}
): Promise<ChatCompletionResult> {
  let lastResult: ChatCompletionResult = {
    success: false,
    error: 'No provider candidates available.'
  };

  for (const candidate of candidates) {
    if (options.signal?.aborted) {
      return { success: false, error: 'Request cancelled.' };
    }
    if (options.circuitBreaker?.isOpen(candidate.id)) {
      continue;
    }

    const res = await runCompletionWithRetry(
      candidate.run,
      options.retryOptions,
      options.signal
    );
    if (res.success) {
      options.circuitBreaker?.recordSuccess(candidate.id);
      return res;
    }

    options.circuitBreaker?.recordFailure(candidate.id);
    lastResult = res;
  }

  return lastResult;
}
