import type { ChatMessage, OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';

export const BROWSER_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'browser_open',
      description: 'Open or navigate the live visible Chromium browser to a public http(s) URL.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The full http(s) URL to open.' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_snapshot',
      description:
        'Capture and inspect the current live browser page (URL, visible text with optional pagination, interactive elements, media URLs, screenshot).',
      parameters: {
        type: 'object',
        properties: {
          offset: { type: 'number', description: 'Optional character offset for reading long documentation pages.' },
          maxChars: {
            type: 'number',
            description: 'Optional max characters of visible text to return (default 6000, max 15000).'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_click',
      description: 'Click an element on the current live browser page by CSS selector, visible text, or coordinates.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string' },
          text: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_type',
      description: 'Type text into an input field on the current live browser page and optionally press Enter.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string' },
          text: { type: 'string' },
          submit: { type: 'boolean' }
        },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_scroll',
      description: 'Scroll the current live browser page up or down.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down'] },
          amount: { type: 'number' }
        },
        required: ['direction']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_press_key',
      description:
        'Press a keyboard key on the current live browser page (e.g. Escape to dismiss modals/overlays, Enter, Tab, ArrowDown, ArrowUp).',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Keyboard key name such as Escape, Enter, Tab, ArrowDown, ArrowUp.'
          }
        },
        required: ['key']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_download_media',
      description:
        'Download an image, poster, or media file using the live browser cookies/session and attach it to the chat.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Optional direct media URL. Omit to auto-pick from current page.' },
          filename: { type: 'string', description: 'Optional target filename.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'browser_vault_login',
      description:
        'Log into the current website using encrypted username and password stored in the user Vault (by Vault label or target domain). Never exposes password to chat.',
      parameters: {
        type: 'object',
        properties: {
          label: { type: 'string', description: 'Vault label/key name (e.g. ig_entarsaja).' },
          domain: { type: 'string', description: 'Optional target domain. Defaults to current browser hostname.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch_doc',
      description:
        'Fetch a public documentation page, llms.txt, Markdown file, or OpenAPI/Swagger JSON spec directly and return readable text with pagination.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http(s) URL of the documentation, llms.txt, or OpenAPI spec.' },
          offset: { type: 'number', description: 'Optional character offset for reading long docs (default 0).' },
          maxChars: { type: 'number', description: 'Optional max characters to return (default 8000, max 15000).' }
        },
        required: ['url']
      }
    }
  }
];

export function buildBrowserToolsSystemPrompt(
  browserStatus: {
    isRunning: boolean;
    currentUrl: string;
  },
  vaultEntries?: Array<{ name: string; category: string; serviceDomain?: string }>
): string {
  const statusLine = browserStatus.isRunning
    ? `Live Browser Status: OPEN at ${browserStatus.currentUrl}`
    : 'Live Browser Status: Not open yet (calling browser_open will launch it and show it live to the user).';

  const vaultSummaryLine =
    vaultEntries && vaultEntries.length > 0
      ? `Available Vault Labels (no secrets shown): ${vaultEntries
          .map((v) => `${v.name}${v.serviceDomain ? ` (domain: ${v.serviceDomain})` : ''}`)
          .join(', ')}`
      : 'Available Vault Labels: none saved yet.';

  return [
    statusLine,
    vaultSummaryLine,
    'Use `ask_user_question` when offering choices or asking confirmation. Use `browser_download_media` for media downloads. Only dismiss modals/overlays (popups, cookie banners, optional login prompts) when you need to interact with or read content blocked behind them; if the user only asked to open a URL, reply immediately once the page is open. On a hard login wall or when login is required: call `browser_vault_login`. On CAPTCHA/2FA: stop and ask user to complete it in Live Browser.'
  ].join('\n');
}

export function shouldAutoOpenBrowserForRequest(messages: ChatMessage[]): boolean {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return false;
  const text =
    typeof lastUser.content === 'string'
      ? lastUser.content
      : Array.isArray(lastUser.content)
      ? (lastUser.content as Array<{ type?: string; text?: string }>)
          .filter((p) => p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join(' ')
      : '';
  return /\b(?:buka|open|tampilkan|lihat|show)\b[\s\S]{0,30}browser\b|\b(?:di\s*|live\s*)browser\b/i.test(text);
}

const EXPLICIT_BROWSER_INTENT_PATTERN = /https?:\/\/|\b(?:web|browser)\b/i;

/**
 * Determines whether browser tool schemas and instructions should be injected
 * for the current step, avoiding false-positive bloat on non-browser prompts
 * such as "landing page" or "web developer".
 */
export function shouldIncludeBrowserTools(params: {
  messages: Array<{ role: string; content: unknown }>;
  browserIsRunning: boolean;
  usedBrowserTool: boolean;
  allowAutoOpenUi: boolean;
}): boolean {
  if (params.browserIsRunning || params.usedBrowserTool || params.allowAutoOpenUi) {
    return true;
  }
  const latestUserMessage = [...params.messages].reverse().find((m) => m.role === 'user');
  const text = typeof latestUserMessage?.content === 'string' ? latestUserMessage.content : '';
  return EXPLICIT_BROWSER_INTENT_PATTERN.test(text);
}
