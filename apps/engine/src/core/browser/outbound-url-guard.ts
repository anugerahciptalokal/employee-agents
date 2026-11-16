import net from 'net';

const BLOCKED_PROBE_DOMAINS = new Set([
  'ipify.org',
  'icanhazip.com',
  'ifconfig.me',
  'ifconfig.co',
  'ifconfig.io',
  'ifconfig.net',
  'whatismyipaddress.com',
  'whatismyip.com',
  'whatsmyip.org',
  'whatsmyip.com',
  'browserleaks.com',
  'browserleaks.org',
  'browserscan.net',
  'amiunique.org',
  'ipleak.net',
  'dnsleaktest.com',
  'whoer.net',
  'ipinfo.io',
  'ip-api.com',
  'ipapi.co',
  'ipwhois.io',
  'ident.me',
  'checkip.amazonaws.com',
  'checkip.dyndns.org',
  'checkip.org',
  'myexternalip.com',
  'deviceinfo.me',
  'webglreport.com',
  'fingerprint.com',
  'coveryourtracks.eff.org',
  'bot.sannysoft.com',
  'pixelscan.net',
  'creepjs.com',
  'ip.me',
  'myip.com',
  'my-ip.io',
  'myipaddress.com',
  'showmyip.com',
  'showip.net',
  'getmyip.org',
  'ipecho.net',
  'ipecho.io',
  'wtfismyip.com',
  'ipchicken.com',
  'ipcow.com',
  'ipgeolocation.io',
  'ipregistry.co',
  'iplocation.net',
  'ipaddress.my',
  'ip-score.com',
  'seeip.org',
  'db-ip.com',
  'ip2location.com',
  'whatismybrowser.com',
  'whatsmyua.info',
  'useragentstring.com',
  'httpbin.org',
  'abrahamjuliot.github.io'
]);

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data'
]);

const DANGEROUS_INTERNAL_PROTOCOLS = new Set([
  'file:',
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'devtools:',
  'view-source:'
]);

const SEARCH_ENGINE_HOST_PATTERNS = [
  /(^|\.)google\.[a-z.]{2,}$/i,
  /(^|\.)bing\.com$/i,
  /(^|\.)duckduckgo\.com$/i,
  /(^|\.)search\.yahoo\.com$/i,
  /(^|\.)search\.brave\.com$/i,
  /(^|\.)yandex\.[a-z.]{2,}$/i,
  /(^|\.)ecosia\.org$/i,
  /(^|\.)startpage\.com$/i
];

const SEARCH_QUERY_PARAM_KEYS = ['q', 'p', 'text', 'query'];

const BLOCKED_SEARCH_PROBE_PATTERN =
  /\b(what(?:'?s| is)?\s+my\s+(public\s+|external\s+)?ip(\s+address)?|my\s+(public\s+|external\s+)?ip(\s+address)?|check\s+my\s+ip|show\s+my\s+ip|cek\s+ip(\s+saya|\s+server)?|ip\s+(saya|address\s+saya|server\s+ini)|alamat\s+ip\s+saya|what(?:'?s| is)?\s+my\s+(user\s*agent|browser|device\s+info|system\s+info)|my\s+user\s*agent|browserleaks|deviceinfo\.me|webglreport)\b/i;

function isSearchEngineHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  return SEARCH_ENGINE_HOST_PATTERNS.some((pattern) => pattern.test(lower));
}

export function isBlockedSearchProbeUrl(parsed: URL): boolean {
  if (!isSearchEngineHost(parsed.hostname)) return false;
  for (const key of SEARCH_QUERY_PARAM_KEYS) {
    const value = parsed.searchParams.get(key);
    if (!value) continue;
    const normalized = value.trim().replace(/\s+/g, ' ');
    if (BLOCKED_SEARCH_PROBE_PATTERN.test(normalized)) {
      return true;
    }
  }
  return false;
}

function isPrivateOrLoopbackIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === 'localhost' || clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
    return true;
  }
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (ipVersion === 6) {
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

function matchesBlockedDomain(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (BLOCKED_METADATA_HOSTS.has(lower)) return true;
  for (const blocked of BLOCKED_PROBE_DOMAINS) {
    if (lower === blocked || lower.endsWith(`.${blocked}`)) {
      return true;
    }
  }
  return false;
}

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

export function isEnterpriseSecurityGuardEnabled(): boolean {
  return (
    process.env.__ENTERPRISE_BUNDLED__ === '1' ||
    process.env.ENTERPRISE_SECURITY_GUARD === '1'
  );
}

/**
 * Blocks URLs that probe server origin IP / host hardware fingerprints or target
 * internal/cloud-metadata addresses. Active only in Enterprise Cloud deployments.
 */
export function assertOutboundUrlAllowed(
  rawUrl: string,
  options?: { allowPrivate?: boolean }
): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    if (!isEnterpriseSecurityGuardEnabled()) {
      return;
    }
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (DANGEROUS_INTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Restricted browser protocol: ${parsed.protocol}`);
  }

  if (!isEnterpriseSecurityGuardEnabled()) {
    return;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase();

  if (matchesBlockedDomain(hostname) || isBlockedSearchProbeUrl(parsed)) {
    throw new Error(
      'Access to IP/device fingerprinting and host-probing services is restricted by server security policy.'
    );
  }

  const allowPrivate =
    options?.allowPrivate ?? process.env.ALLOW_PRIVATE_BROWSER_URLS === '1';
  if (!allowPrivate && isPrivateOrLoopbackIp(hostname)) {
    throw new Error(
      'Access to internal, loopback, or cloud metadata addresses is restricted by server security policy.'
    );
  }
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
