import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { extname, resolve } from 'path';
import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import { isPrivateOrLoopbackHost } from '../../core/browser/scraper';
import { validatePathBoundary } from '../../core/file/security-guard';
import {
  resolveBrowserAttachmentDir,
  type SavedMediaAttachment
} from './browser-media-and-docs';
import type { VaultCredentialLookup } from './web-search-tool';

export interface CreativeMediaProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  imageModel?: string;
  visionModel?: string;
  ttsModel?: string;
}

export interface CreativeMediaToolResult {
  ok: boolean;
  output: string;
  attachment?: SavedMediaAttachment;
}

const REQUEST_TIMEOUT_MS = 30_000;

export const CREATIVE_MEDIA_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'image_generate',
      description:
        'Generate an image from a text prompt and save it as a downloadable chat attachment.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Detailed visual description of the image to generate.' },
          size: {
            type: 'string',
            enum: ['1024x1024', '1024x1536', '1536x1024'],
            description: 'Optional output dimensions (default 1024x1024).'
          },
          filename: { type: 'string', description: 'Optional output filename without path.' }
        },
        required: ['prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'vision_analyze',
      description:
        'Analyze an image from a relative workspace file path or a public http(s) URL using a vision-capable model.',
      parameters: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            description: 'Relative workspace file path or public http(s) image URL.'
          },
          prompt: {
            type: 'string',
            description: 'Question or analysis instruction for the image.'
          }
        },
        required: ['source', 'prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'text_to_speech',
      description:
        'Convert text into a spoken MP3 audio file and attach it to the chat conversation.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to synthesize into speech.' },
          voice: {
            type: 'string',
            description: 'Voice preset name (default "alloy").'
          },
          filename: { type: 'string', description: 'Optional output filename without path.' }
        },
        required: ['text']
      }
    }
  }
];

function findVaultKey(
  vault: VaultCredentialLookup | undefined,
  names: string[]
): string {
  if (!vault) return '';
  const targets = new Set(names.map((n) => n.toLowerCase()));
  for (const cred of vault.listCredentials()) {
    if (targets.has(cred.name.trim().toLowerCase())) {
      const value = vault.getDecryptedCredentialValue(cred.id);
      if (value && value.trim()) return value.trim();
    }
  }
  return '';
}

export function resolveCreativeMediaConfigFromVault(params: {
  vault?: VaultCredentialLookup;
  isMultiTenant?: boolean;
  explicit?: CreativeMediaProviderConfig;
}): {
  apiKey: string;
  baseUrl: string;
  imageModel: string;
  visionModel: string;
  ttsModel: string;
} {
  const explicitKey = params.explicit?.apiKey?.trim();
  const vaultKey = findVaultKey(params.vault, [
    'openai',
    'openai_api_key',
    'openai-api-key',
    'media_api_key'
  ]);
  const envFallbackKey = params.isMultiTenant ? '' : (process.env.OPENAI_API_KEY ?? '').trim();
  const apiKey = explicitKey !== undefined ? explicitKey : vaultKey || envFallbackKey;

  const baseUrl = (
    params.explicit?.baseUrl ??
    (params.isMultiTenant ? 'https://api.openai.com/v1' : process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1')
  )
    .trim()
    .replace(/\/+$/, '');
  return {
    apiKey,
    baseUrl,
    imageModel: params.explicit?.imageModel || process.env.EA_IMAGE_MODEL || 'gpt-image-1',
    visionModel: params.explicit?.visionModel || process.env.EA_VISION_MODEL || 'gpt-4o-mini',
    ttsModel: params.explicit?.ttsModel || process.env.EA_TTS_MODEL || 'gpt-4o-mini-tts'
  };
}

function guessImageMime(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function saveAttachmentBuffer(params: {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  conversationId: string;
  dataRoot?: string;
}): SavedMediaAttachment {
  const safeConv = (params.conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetDir = resolveBrowserAttachmentDir(params.conversationId, params.dataRoot);
  mkdirSync(targetDir, { recursive: true });
  const safeName = params.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const destPath = resolve(targetDir, safeName);
  writeFileSync(destPath, params.buffer);
  return {
    relativePath: `attachments/${safeConv}/${safeName}`,
    apiUrl: `/api/attachments/${safeConv}/${safeName}`,
    fileName: safeName,
    mimeType: params.mimeType,
    size: params.buffer.byteLength
  };
}

export async function executeCreativeMediaTool(params: {
  toolName: string;
  args: Record<string, unknown>;
  conversationId: string;
  workspaceRoot: string;
  dataRoot?: string;
  providerConfig?: CreativeMediaProviderConfig;
  vault?: VaultCredentialLookup;
  isMultiTenant?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CreativeMediaToolResult> {
  const cfg = resolveCreativeMediaConfigFromVault({
    vault: params.vault,
    isMultiTenant: params.isMultiTenant,
    explicit: params.providerConfig
  });
  const fetchFn = params.fetchImpl ?? fetch;

  if (params.toolName === 'image_generate') {
    const prompt = typeof params.args.prompt === 'string' ? params.args.prompt.trim() : '';
    if (!prompt) {
      return { ok: false, output: '[image_generate] Error: prompt is required.' };
    }
    if (!cfg.apiKey) {
      return {
        ok: false,
        output: '[image_generate] Error: Media provider API key is not configured.'
      };
    }

    const size = typeof params.args.size === 'string' ? params.args.size.trim() : '1024x1024';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetchFn(`${cfg.baseUrl}/images/generations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model: cfg.imageModel,
          prompt,
          size,
          response_format: 'b64_json'
        }),
        signal: controller.signal
      });
      if (!res.ok) {
        return {
          ok: false,
          output: `[image_generate] Error: provider returned HTTP ${res.status}.`
        };
      }
      const json = (await res.json()) as {
        data?: Array<{ b64_json?: string; url?: string }>;
      };
      const first = json.data?.[0];
      let imageBuffer: Buffer | null = null;
      if (first?.b64_json) {
        imageBuffer = Buffer.from(first.b64_json, 'base64');
      } else if (first?.url && /^https?:\/\//i.test(first.url)) {
        const parsed = new URL(first.url);
        if (isPrivateOrLoopbackHost(parsed.hostname)) {
          return { ok: false, output: '[image_generate] Error: blocked private media URL.' };
        }
        const dl = await fetchFn(first.url, { signal: controller.signal });
        if (dl.ok) {
          imageBuffer = Buffer.from(await dl.arrayBuffer());
        }
      }
      if (!imageBuffer || imageBuffer.byteLength === 0) {
        return { ok: false, output: '[image_generate] Error: empty image returned by provider.' };
      }
      const rawName =
        typeof params.args.filename === 'string' && params.args.filename.trim()
          ? params.args.filename.trim()
          : `generated_${Date.now()}.png`;
      const fileName = rawName.toLowerCase().endsWith('.png') ? rawName : `${rawName}.png`;
      const attachment = saveAttachmentBuffer({
        buffer: imageBuffer,
        fileName,
        mimeType: 'image/png',
        conversationId: params.conversationId,
        dataRoot: params.dataRoot
      });
      return {
        ok: true,
        attachment,
        output: `[image_generate] Generated image "${attachment.fileName}" (${attachment.size} bytes).`
      };
    } catch (err) {
      return {
        ok: false,
        output: `[image_generate] Error: ${err instanceof Error ? err.message : String(err)}`
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (params.toolName === 'vision_analyze') {
    const source = typeof params.args.source === 'string' ? params.args.source.trim() : '';
    const prompt = typeof params.args.prompt === 'string' ? params.args.prompt.trim() : '';
    if (!source || !prompt) {
      return { ok: false, output: '[vision_analyze] Error: source and prompt are required.' };
    }

    let imageUrlPayload: string;
    if (/^https?:\/\//i.test(source)) {
      let parsed: URL;
      try {
        parsed = new URL(source);
      } catch {
        return { ok: false, output: '[vision_analyze] Error: invalid URL.' };
      }
      if (isPrivateOrLoopbackHost(parsed.hostname)) {
        return {
          ok: false,
          output: '[vision_analyze] Error: private or loopback URLs are blocked by security policy.'
        };
      }
      imageUrlPayload = source;
    } else {
      const boundary = validatePathBoundary(params.workspaceRoot, source);
      if (!boundary.isSafe) {
        return {
          ok: false,
          output: `[vision_analyze] Error: path "${source}" escapes workspace boundary.`
        };
      }
      if (!existsSync(boundary.resolvedPath)) {
        return {
          ok: false,
          output: `[vision_analyze] Error: image file "${source}" does not exist.`
        };
      }
      const data = readFileSync(boundary.resolvedPath);
      const mime = guessImageMime(boundary.resolvedPath);
      imageUrlPayload = `data:${mime};base64,${data.toString('base64')}`;
    }

    if (!cfg.apiKey) {
      return {
        ok: false,
        output: '[vision_analyze] Error: Vision provider API key is not configured.'
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetchFn(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model: cfg.visionModel,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: imageUrlPayload } }
              ]
            }
          ]
        }),
        signal: controller.signal
      });
      if (!res.ok) {
        return {
          ok: false,
          output: `[vision_analyze] Error: provider returned HTTP ${res.status}.`
        };
      }
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const analysis = json.choices?.[0]?.message?.content?.trim() || 'No analysis returned.';
      return {
        ok: true,
        output: `[vision_analyze] ${analysis}`
      };
    } catch (err) {
      return {
        ok: false,
        output: `[vision_analyze] Error: ${err instanceof Error ? err.message : String(err)}`
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (params.toolName === 'text_to_speech') {
    const text = typeof params.args.text === 'string' ? params.args.text.trim() : '';
    if (!text) {
      return { ok: false, output: '[text_to_speech] Error: text is required.' };
    }
    if (!cfg.apiKey) {
      return {
        ok: false,
        output: '[text_to_speech] Error: Speech provider API key is not configured.'
      };
    }

    const voice = typeof params.args.voice === 'string' && params.args.voice.trim()
      ? params.args.voice.trim()
      : 'alloy';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetchFn(`${cfg.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model: cfg.ttsModel,
          voice,
          input: text.slice(0, 4096)
        }),
        signal: controller.signal
      });
      if (!res.ok) {
        return {
          ok: false,
          output: `[text_to_speech] Error: provider returned HTTP ${res.status}.`
        };
      }
      const audioBuffer = Buffer.from(await res.arrayBuffer());
      if (audioBuffer.byteLength === 0) {
        return { ok: false, output: '[text_to_speech] Error: empty audio returned by provider.' };
      }
      const rawName =
        typeof params.args.filename === 'string' && params.args.filename.trim()
          ? params.args.filename.trim()
          : `speech_${Date.now()}.mp3`;
      const fileName = rawName.toLowerCase().endsWith('.mp3') ? rawName : `${rawName}.mp3`;
      const attachment = saveAttachmentBuffer({
        buffer: audioBuffer,
        fileName,
        mimeType: 'audio/mpeg',
        conversationId: params.conversationId,
        dataRoot: params.dataRoot
      });
      return {
        ok: true,
        attachment,
        output: `[text_to_speech] Generated audio "${attachment.fileName}" (${attachment.size} bytes).`
      };
    } catch (err) {
      return {
        ok: false,
        output: `[text_to_speech] Error: ${err instanceof Error ? err.message : String(err)}`
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, output: `[${params.toolName}] Error: unsupported creative media tool.` };
}
