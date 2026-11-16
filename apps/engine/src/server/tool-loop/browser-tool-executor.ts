import type {
  BrowserPageSnapshot,
  HeadlessChromeRemoteManager
} from '../../core/browser/headless-chrome-remote';
import { isPrivateOrLoopbackHost } from '../../core/browser/scraper';
import type { ChatMessage } from '../../core/agents/ai-gateway-client';
import type { VaultManager } from '../../core/vault/vault-manager';
import {
  downloadMediaWithBrowserSession,
  formatSnapshotObservation
} from './browser-media-and-docs';
import { detectCaptchaOr2FA } from './tool-call-parser';
import type { BrowserSyncEvent, SavedMediaAttachment } from './types';

export interface BrowserToolExecutionInput {
  toolName: string;
  args: Record<string, unknown>;
  manager: HeadlessChromeRemoteManager;
  profileDir: string;
  scopeKey: string;
  conversationId: string;
  dataRoot?: string;
  allowAutoOpenUi: boolean;
  messages: ChatMessage[];
  vault?: VaultManager;
  savedAttachments: SavedMediaAttachment[];
  onBrowserEvent?: (event: BrowserSyncEvent) => void;
  signal?: AbortSignal;
}

export interface BrowserToolExecutionOutcome {
  handled: boolean;
  observation?: string;
  screenshotDataUrl?: string;
}

const VISUAL_OR_INTERACTION_INTENT_RE =
  /\b(screenshot|tampilan|visual|gambar|foto|desain|layout|klik|click|login|masuk|isi|ketik|type|scroll|cari|search|download|unduh|ringkas|summarize|baca|read|cek|check|analisa|analyze|inspect|ambil|extract|scrape|tombol|button|form)\b/i;

function isSimpleOpenBrowserRequest(messages: ChatMessage[], allowAutoOpenUi: boolean): boolean {
  if (!allowAutoOpenUi) return false;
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
  if (!text.trim()) return false;
  return !VISUAL_OR_INTERACTION_INTENT_RE.test(text);
}

export async function executeBrowserTool(
  input: BrowserToolExecutionInput
): Promise<BrowserToolExecutionOutcome> {
  const {
    toolName,
    args,
    manager,
    profileDir,
    scopeKey,
    conversationId,
    dataRoot,
    allowAutoOpenUi,
    messages,
    vault,
    savedAttachments,
    onBrowserEvent,
    signal
  } = input;

  if (!toolName.startsWith('browser_')) {
    return { handled: false };
  }

  if (signal?.aborted) {
    return { handled: true, observation: `[${toolName}] Cancelled.` };
  }

  const handleSnapshotChallenge = (snap: BrowserPageSnapshot | null): string => {
    if (signal?.aborted) return '';
    const challenge = snap?.text ? detectCaptchaOr2FA(snap.text) : null;
    if (!challenge || !snap) return '';
    onBrowserEvent?.({
      action: 'open',
      url: snap.url,
      title: snap.title,
      conversationId
    });
    return `\n[HANDOFF REQUIRED — ${challenge}]: STOP calling tools now. The Live Browser has been opened on this page so the user can complete the CAPTCHA/2FA manually. Ask the user to complete it in the Live Browser panel and reply "lanjut".`;
  };

  switch (toolName) {
    case 'browser_open':
    case 'browser_navigate': {
      const url = typeof args.url === 'string' ? args.url.trim() : '';
      if (!url || !/^https?:\/\//i.test(url)) {
        return { handled: true, observation: `[${toolName}] Error: invalid or missing http(s) URL.` };
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { handled: true, observation: `[${toolName}] Error: malformed URL "${url}".` };
      }
      if (isPrivateOrLoopbackHost(parsed.hostname)) {
        return {
          handled: true,
          observation: `[${toolName}] Error: blocked private/loopback host "${parsed.hostname}".`
        };
      }

      const snap = await manager.navigateAndCapture(url, profileDir, scopeKey, signal);
      if (signal?.aborted) {
        return { handled: true, observation: `[${toolName}] Cancelled.` };
      }
      if (allowAutoOpenUi || args.show_ui === true) {
        onBrowserEvent?.({
          action: 'open',
          url: snap?.url || url,
          title: snap?.title,
          conversationId
        });
      }
      const challengeNote = handleSnapshotChallenge(snap);
      const skipVisionPayload = isSimpleOpenBrowserRequest(messages, allowAutoOpenUi) && !challengeNote;
      return {
        handled: true,
        screenshotDataUrl: skipVisionPayload ? undefined : snap?.screenshotDataUrl,
        observation: `[${toolName}] Opened live browser.\n${formatSnapshotObservation(
          snap,
          skipVisionPayload ? { maxChars: 2000 } : undefined
        )}${challengeNote}`
      };
    }
    case 'browser_snapshot': {
      const snap = await manager.snapshot(profileDir, scopeKey);
      const challengeNote = handleSnapshotChallenge(snap);
      return {
        handled: true,
        screenshotDataUrl: snap?.screenshotDataUrl,
        observation: `[browser_snapshot]\n${formatSnapshotObservation(snap, {
          offset: args.offset,
          maxChars: args.maxChars
        })}${challengeNote}`
      };
    }
    case 'browser_click': {
      const res = await manager.clickElement({
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        text: typeof args.text === 'string' ? args.text : undefined,
        x: typeof args.x === 'number' ? args.x : undefined,
        y: typeof args.y === 'number' ? args.y : undefined
      });
      const challengeNote = handleSnapshotChallenge(res.snapshot);
      return {
        handled: true,
        screenshotDataUrl: res.snapshot?.screenshotDataUrl,
        observation: `[browser_click] ${res.ok ? 'OK' : 'FAILED'}: ${res.message}\n${formatSnapshotObservation(res.snapshot)}${challengeNote}`
      };
    }
    case 'browser_type': {
      const res = await manager.typeText({
        selector: typeof args.selector === 'string' ? args.selector : undefined,
        text: typeof args.text === 'string' ? args.text : '',
        submit: Boolean(args.submit)
      });
      const challengeNote = handleSnapshotChallenge(res.snapshot);
      return {
        handled: true,
        screenshotDataUrl: res.snapshot?.screenshotDataUrl,
        observation: `[browser_type] ${res.ok ? 'OK' : 'FAILED'}: ${res.message}\n${formatSnapshotObservation(res.snapshot)}${challengeNote}`
      };
    }
    case 'browser_scroll': {
      const dir = args.direction === 'up' ? 'up' : 'down';
      const res = await manager.scrollPage({
        direction: dir,
        amount: typeof args.amount === 'number' ? args.amount : undefined
      });
      return {
        handled: true,
        screenshotDataUrl: res.snapshot?.screenshotDataUrl,
        observation: `[browser_scroll] ${res.ok ? 'OK' : 'FAILED'}: ${res.message}\n${formatSnapshotObservation(res.snapshot)}`
      };
    }
    case 'browser_press_key': {
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      const res = await manager.pressKey(key);
      const challengeNote = handleSnapshotChallenge(res.snapshot);
      return {
        handled: true,
        screenshotDataUrl: res.snapshot?.screenshotDataUrl,
        observation: `[browser_press_key] ${res.ok ? 'OK' : 'FAILED'}: ${res.message}\n${formatSnapshotObservation(res.snapshot)}${challengeNote}`
      };
    }
    case 'browser_download_media': {
      const dl = await downloadMediaWithBrowserSession({
        manager,
        targetUrl: typeof args.url === 'string' ? args.url : undefined,
        filename: typeof args.filename === 'string' ? args.filename : undefined,
        conversationId,
        dataRoot
      });
      if (dl.attachment) {
        savedAttachments.push(dl.attachment);
      }
      return {
        handled: true,
        observation: `[browser_download_media] ${dl.ok ? 'OK' : 'FAILED'}: ${dl.message}`
      };
    }
    case 'browser_vault_login': {
      const currentUrl = manager.getStatus().currentUrl;
      const requestedLabel =
        (typeof args.label === 'string' && args.label.trim()) ||
        (typeof args.vault_label === 'string' && args.vault_label.trim()) ||
        (typeof args.key === 'string' && args.key.trim()) ||
        '';
      const targetDomain = (typeof args.domain === 'string' && args.domain.trim()) || currentUrl;

      let cred =
        (requestedLabel ? vault?.findSiteLoginCredential(requestedLabel) : null) ||
        vault?.findSiteLoginCredential(targetDomain) ||
        null;

      if (!cred && vault) {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        const userText =
          typeof lastUser?.content === 'string' ? lastUser.content.toLowerCase() : '';
        if (userText) {
          const allEntries = vault.listCredentials?.() ?? [];
          const mentioned = allEntries.find((c) => userText.includes(c.name.toLowerCase()));
          if (mentioned) {
            cred = vault.findSiteLoginCredential(mentioned.name);
          }
        }
      }

      if (!cred) {
        return {
          handled: true,
          observation: `[browser_vault_login] NO_CREDENTIAL: No login credential found in Vault for "${requestedLabel || targetDomain}". Tell the user to add username and password in Settings -> Vault, then reply "lanjut".`
        };
      }
      const fillRes = await manager.fillVisibleLoginForm({
        username: cred.username,
        password: cred.password
      });
      const challengeNote = handleSnapshotChallenge(fillRes.snapshot);
      return {
        handled: true,
        screenshotDataUrl: fillRes.snapshot?.screenshotDataUrl,
        observation: `[browser_vault_login] ${fillRes.ok ? 'SUBMITTED' : 'FAILED'} using Vault credential "${cred.name}": ${fillRes.message}\n${formatSnapshotObservation(fillRes.snapshot)}${challengeNote}`
      };
    }
    default:
      return { handled: false };
  }
}
