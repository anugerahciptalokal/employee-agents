import { shouldIncludeBrowserTools } from './browser-tool-definitions';

export type CapabilityPackId = 'core' | 'browser' | 'creative_media' | 'code_sandbox';

const CREATIVE_MEDIA_INTENT_PATTERN =
  /\b(?:generate\s+(?:an?\s+)?image|create\s+(?:an?\s+)?image|buat(?:kan)?\s+gambar|bikin(?:in)?\s+gambar|poster|banner|thumbnail|illustration|ilustrasi|voiceover|text[\s-]to[\s-]speech|\btts\b|read\s+aloud|bacakan\s+suara|analyze\s+(?:this\s+)?image|analisa\s+gambar|inspect\s+image)\b/i;

const CODE_SANDBOX_INTENT_PATTERN =
  /\b(?:run\s+(?:a\s+)?(?:script|code|command|test|tests|python|node|npm|bash|shell)|execute\s+(?:code|script|command)|jalankan\s+(?:script|kode|perintah|test)|python\s+script|node\s+script|csv|excel|dataframe|pandas|npm\s+test|pytest|vitest|git\s+(?:status|diff|log)|sandbox_exec)\b/i;

const BROWSER_TOOL_NAMES = new Set([
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_scroll',
  'browser_press_key',
  'browser_download_media',
  'browser_vault_login',
  'web_fetch_doc'
]);

const CREATIVE_MEDIA_TOOL_NAMES = new Set([
  'image_generate',
  'vision_analyze',
  'text_to_speech'
]);

const CODE_SANDBOX_TOOL_NAMES = new Set(['sandbox_exec']);

function extractLatestUserText(messages: Array<{ role: string; content: unknown }>): string {
  const latestUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!latestUser) return '';
  if (typeof latestUser.content === 'string') return latestUser.content;
  if (Array.isArray(latestUser.content)) {
    return (latestUser.content as Array<{ type?: string; text?: string }>)
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join(' ');
  }
  return '';
}

export function shouldIncludeCreativeMediaPack(params: {
  messages: Array<{ role: string; content: unknown }>;
  usedTools: ReadonlySet<string>;
  explicitlyEnabled?: boolean;
}): boolean {
  if (params.explicitlyEnabled) return true;
  for (const name of CREATIVE_MEDIA_TOOL_NAMES) {
    if (params.usedTools.has(name)) return true;
  }
  const text = extractLatestUserText(params.messages);
  return CREATIVE_MEDIA_INTENT_PATTERN.test(text);
}

export function shouldIncludeCodeSandboxPack(params: {
  messages: Array<{ role: string; content: unknown }>;
  usedTools: ReadonlySet<string>;
  explicitlyEnabled?: boolean;
}): boolean {
  if (params.explicitlyEnabled) return true;
  for (const name of CODE_SANDBOX_TOOL_NAMES) {
    if (params.usedTools.has(name)) return true;
  }
  const text = extractLatestUserText(params.messages);
  return CODE_SANDBOX_INTENT_PATTERN.test(text);
}

export function resolveActiveCapabilityPacks(params: {
  messages: Array<{ role: string; content: unknown }>;
  browserIsRunning: boolean;
  usedTools: ReadonlySet<string>;
  allowAutoOpenBrowserUi: boolean;
  enabledPacks?: CapabilityPackId[];
  disabledPacks?: CapabilityPackId[];
}): Set<CapabilityPackId> {
  const enabledSet = new Set(params.enabledPacks ?? []);
  const disabledSet = new Set(params.disabledPacks ?? []);
  const active = new Set<CapabilityPackId>(['core']);

  let usedBrowserTool = false;
  for (const name of BROWSER_TOOL_NAMES) {
    if (params.usedTools.has(name)) {
      usedBrowserTool = true;
      break;
    }
  }

  if (
    !disabledSet.has('browser') &&
    (enabledSet.has('browser') ||
      shouldIncludeBrowserTools({
        messages: params.messages,
        browserIsRunning: params.browserIsRunning,
        usedBrowserTool,
        allowAutoOpenUi: params.allowAutoOpenBrowserUi
      }))
  ) {
    active.add('browser');
  }

  if (
    !disabledSet.has('creative_media') &&
    shouldIncludeCreativeMediaPack({
      messages: params.messages,
      usedTools: params.usedTools,
      explicitlyEnabled: enabledSet.has('creative_media')
    })
  ) {
    active.add('creative_media');
  }

  if (
    !disabledSet.has('code_sandbox') &&
    shouldIncludeCodeSandboxPack({
      messages: params.messages,
      usedTools: params.usedTools,
      explicitlyEnabled: enabledSet.has('code_sandbox')
    })
  ) {
    active.add('code_sandbox');
  }

  return active;
}
