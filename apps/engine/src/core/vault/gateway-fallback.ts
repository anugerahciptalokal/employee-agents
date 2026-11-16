import type { AIGatewayPublic } from '@employee-agents/contracts/types';

const QUOTA_OR_RATE_LIMIT_PATTERN =
  /\b429\b|\b402\b|rate[\s_-]?limit|too many requests|quota[\s_-]?exceeded|insufficient[\s_-]?quota|exceeded your current quota|credit balance|out of credits|billing hard limit|token quota/i;

/**
 * Returns true when an error message indicates token quota exhaustion,
 * billing/credit exhaustion, or provider rate limiting (safe trigger for fallback).
 */
export function isQuotaOrRateLimitError(errorMessage?: string): boolean {
  const msg = (errorMessage || '').trim();
  if (!msg) return false;
  if (/request cancelled|aborted/i.test(msg)) return false;
  return QUOTA_OR_RATE_LIMIT_PATTERN.test(msg);
}

/**
 * Resolves the ordered, cycle-safe gateway execution chain starting from `primary`,
 * following optional user-configured `fallbackGatewayId` links up to `maxHops`.
 */
export function resolveGatewayFallbackChain<
  T extends Pick<AIGatewayPublic, 'id' | 'fallbackGatewayId' | 'disabled'>
>(primary: T, allGateways: T[], maxHops = 2): T[] {
  const byId = new Map(allGateways.map((g) => [g.id, g]));
  const chain: T[] = primary.disabled ? [] : [primary];
  const visited = new Set<string>([primary.id]);

  let current: T = primary;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const nextId = (current.fallbackGatewayId || '').trim();
    if (!nextId || visited.has(nextId)) break;
    const nextGw = byId.get(nextId);
    if (!nextGw) break;
    visited.add(nextGw.id);
    if (!nextGw.disabled) {
      chain.push(nextGw);
    }
    current = nextGw;
  }

  return chain;
}
