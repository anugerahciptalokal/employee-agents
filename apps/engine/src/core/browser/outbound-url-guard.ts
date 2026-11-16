export type OutboundUrlPolicy = (parsed: URL, options?: { allowPrivate?: boolean }) => void;

let registeredPolicy: OutboundUrlPolicy | null = null;

/**
 * Installs an additional outbound URL policy applied after the built-in protocol checks.
 * Pass null to remove it.
 */
export function registerOutboundUrlPolicy(policy: OutboundUrlPolicy | null): void {
  registeredPolicy = policy;
}

const DANGEROUS_INTERNAL_PROTOCOLS = new Set([
  'file:',
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'devtools:',
  'view-source:'
]);

export function getOutboundProxyUrl(): string | null {
  const raw = (process.env.OUTBOUND_PROXY_URL || process.env.BROWSER_PROXY_URL || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'socks5:' ||
      parsed.protocol === 'socks4:'
    ) {
      return raw;
    }
  } catch {
    // Ignore malformed proxy URL
  }
  return null;
}

/**
 * Blocks dangerous internal browser protocols and applies the registered outbound policy, if any.
 */
export function assertOutboundUrlAllowed(
  rawUrl: string,
  options?: { allowPrivate?: boolean }
): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    if (!registeredPolicy) {
      return;
    }
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (DANGEROUS_INTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Restricted browser protocol: ${parsed.protocol}`);
  }

  registeredPolicy?.(parsed, options);
}

/**
 * Validates any URL intercepted via CDP Fetch.requestPaused (including link clicks,
 * 302 redirects, iframes, and XHR/fetch requests).
 */
export function checkInterceptedRequestUrl(rawUrl: string): { allowed: boolean; reason?: string } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed === 'about:blank' || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return { allowed: true };
  }
  try {
    assertOutboundUrlAllowed(trimmed);
    return { allowed: true };
  } catch (err) {
    return {
      allowed: false,
      reason: err instanceof Error ? err.message : 'Request blocked by server security policy.'
    };
  }
}
