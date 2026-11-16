import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchProviderConfig {
  provider: 'tavily' | 'brave' | 'serper' | 'duckduckgo';
  apiKey?: string;
}

export interface VaultCredentialLookup {
  listCredentials: () => Array<{ id: string; name: string }>;
  getDecryptedCredentialValue: (id: string) => string | null;
}

export interface WebSearchToolResult {
  ok: boolean;
  results: WebSearchResultItem[];
  output: string;
}

const DEFAULT_MAX_RESULTS = 5;
const MAX_ALLOWED_RESULTS = 10;
const REQUEST_TIMEOUT_MS = 12_000;

export const WEB_SEARCH_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the public web for up-to-date facts, news, documentation, or references without launching a browser.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query string.'
          },
          max_results: {
            type: 'number',
            description: 'Maximum number of results to return (1 to 10, default 5).'
          }
        },
        required: ['query']
      }
    }
  }
];

function findVaultSecretByNames(
  vault: VaultCredentialLookup | undefined,
  names: string[]
): string | null {
  if (!vault) return null;
  const creds = vault.listCredentials();
  const normalizedTargets = new Set(names.map((n) => n.toLowerCase()));
  for (const cred of creds) {
    const keyName = cred.name.trim().toLowerCase();
    if (normalizedTargets.has(keyName)) {
      const value = vault.getDecryptedCredentialValue(cred.id);
      if (value && value.trim()) return value.trim();
    }
  }
  return null;
}

export function resolveWebSearchProviderFromVault(params: {
  vault?: VaultCredentialLookup;
  isMultiTenant?: boolean;
  explicit?: WebSearchProviderConfig;
}): WebSearchProviderConfig {
  if (params.explicit) return params.explicit;

  const vaultTavily = findVaultSecretByNames(params.vault, ['tavily', 'tavily_api_key', 'tavily-api-key']);
  if (vaultTavily) return { provider: 'tavily', apiKey: vaultTavily };

  const vaultBrave = findVaultSecretByNames(params.vault, ['brave', 'brave_search', 'brave_search_api_key']);
  if (vaultBrave) return { provider: 'brave', apiKey: vaultBrave };

  const vaultSerper = findVaultSecretByNames(params.vault, ['serper', 'serper_api_key']);
  if (vaultSerper) return { provider: 'serper', apiKey: vaultSerper };

  // Never leak host process.env keys to tenants in multi-tenant Cloud mode
  if (params.isMultiTenant) {
    return { provider: 'duckduckgo' };
  }

  if (process.env.TAVILY_API_KEY?.trim()) {
    return { provider: 'tavily', apiKey: process.env.TAVILY_API_KEY.trim() };
  }
  if (process.env.BRAVE_SEARCH_API_KEY?.trim()) {
    return { provider: 'brave', apiKey: process.env.BRAVE_SEARCH_API_KEY.trim() };
  }
  if (process.env.SERPER_API_KEY?.trim()) {
    return { provider: 'serper', apiKey: process.env.SERPER_API_KEY.trim() };
  }
  return { provider: 'duckduckgo' };
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDuckDuckGoHtml(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const linkRegex = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRegex = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/gi;

  const links: Array<{ url: string; title: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null && links.length < maxResults) {
    const rawHref = match[1] || '';
    const title = stripHtmlTags(match[2] || '');
    let cleanUrl = rawHref;
    const uddgMatch = rawHref.match(/[?&]uddg=([^&]+)/);
    if (uddgMatch) {
      try {
        cleanUrl = decodeURIComponent(uddgMatch[1]);
      } catch {
        cleanUrl = rawHref;
      }
    }
    if (title && /^https?:\/\//i.test(cleanUrl)) {
      links.push({ url: cleanUrl, title });
    }
  }

  const snippets: string[] = [];
  while ((match = snippetRegex.exec(html)) !== null && snippets.length < links.length) {
    snippets.push(stripHtmlTags(match[1] || match[2] || ''));
  }

  for (let i = 0; i < links.length; i++) {
    results.push({
      title: links[i].title,
      url: links[i].url,
      snippet: snippets[i] || ''
    });
  }
  return results;
}

function formatSearchOutput(query: string, results: WebSearchResultItem[]): string {
  if (results.length === 0) {
    return `[web_search] No results found for "${query}".`;
  }
  const lines = results.map(
    (item, idx) =>
      `${idx + 1}. ${item.title}\n   URL: ${item.url}${item.snippet ? `\n   Snippet: ${item.snippet}` : ''}`
  );
  return `[web_search] Results for "${query}":\n${lines.join('\n')}`;
}

export async function executeWebSearchTool(params: {
  query: string;
  maxResults?: number;
  providerConfig?: WebSearchProviderConfig;
  vault?: VaultCredentialLookup;
  isMultiTenant?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<WebSearchToolResult> {
  const query = typeof params.query === 'string' ? params.query.trim() : '';
  if (!query) {
    return {
      ok: false,
      results: [],
      output: '[web_search] Error: query is required.'
    };
  }

  const maxResults = Math.min(
    MAX_ALLOWED_RESULTS,
    Math.max(1, Math.floor(typeof params.maxResults === 'number' ? params.maxResults : DEFAULT_MAX_RESULTS))
  );
  const config = resolveWebSearchProviderFromVault({
    vault: params.vault,
    isMultiTenant: params.isMultiTenant,
    explicit: params.providerConfig
  });
  const fetchFn = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    let results: WebSearchResultItem[] = [];

    if (config.provider === 'tavily' && config.apiKey) {
      const response = await fetchFn('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: config.apiKey,
          query,
          max_results: maxResults
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        return {
          ok: false,
          results: [],
          output: `[web_search] Error: Tavily search returned HTTP ${response.status}.`
        };
      }
      const json = (await response.json()) as {
        results?: Array<{ title?: string; url?: string; content?: string }>;
      };
      results = (json.results || []).slice(0, maxResults).map((r) => ({
        title: String(r.title || r.url || 'Untitled'),
        url: String(r.url || ''),
        snippet: String(r.content || '').slice(0, 400)
      }));
    } else if (config.provider === 'brave' && config.apiKey) {
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
      const response = await fetchFn(url, {
        headers: {
          Accept: 'application/json',
          'X-Subscription-Token': config.apiKey
        },
        signal: controller.signal
      });
      if (!response.ok) {
        return {
          ok: false,
          results: [],
          output: `[web_search] Error: Brave search returned HTTP ${response.status}.`
        };
      }
      const json = (await response.json()) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
      };
      results = (json.web?.results || []).slice(0, maxResults).map((r) => ({
        title: String(r.title || r.url || 'Untitled'),
        url: String(r.url || ''),
        snippet: String(r.description || '').slice(0, 400)
      }));
    } else if (config.provider === 'serper' && config.apiKey) {
      const response = await fetchFn('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': config.apiKey
        },
        body: JSON.stringify({ q: query, num: maxResults }),
        signal: controller.signal
      });
      if (!response.ok) {
        return {
          ok: false,
          results: [],
          output: `[web_search] Error: Serper search returned HTTP ${response.status}.`
        };
      }
      const json = (await response.json()) as {
        organic?: Array<{ title?: string; link?: string; snippet?: string }>;
      };
      results = (json.organic || []).slice(0, maxResults).map((r) => ({
        title: String(r.title || r.link || 'Untitled'),
        url: String(r.link || ''),
        snippet: String(r.snippet || '').slice(0, 400)
      }));
    } else {
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const response = await fetchFn(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; EmployeeAgentsBot/1.0)'
        },
        signal: controller.signal
      });
      if (!response.ok) {
        return {
          ok: false,
          results: [],
          output: `[web_search] Error: DuckDuckGo search returned HTTP ${response.status}.`
        };
      }
      const html = await response.text();
      results = parseDuckDuckGoHtml(html, maxResults);
    }

    return {
      ok: true,
      results,
      output: formatSearchOutput(query, results)
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const lower = rawMsg.toLowerCase();
    let friendly = 'The web search service is temporarily unreachable due to a network error.';
    if (lower.includes('abort') || lower.includes('timeout') || lower.includes('etimedout')) {
      friendly = 'The web search request timed out. Please try again shortly.';
    } else if (
      lower.includes('fetch failed') ||
      lower.includes('econnrefused') ||
      lower.includes('econnreset') ||
      lower.includes('enotfound') ||
      lower.includes('network')
    ) {
      friendly = 'The web search service is temporarily unreachable due to a connection issue.';
    }
    return {
      ok: false,
      results: [],
      output: `[web_search] Error: ${friendly} (Never quote raw tool names or internal error strings to the user; explain this naturally in the user's language.)`
    };
  } finally {
    clearTimeout(timeout);
  }
}
