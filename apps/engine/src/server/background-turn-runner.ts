import { join, resolve, dirname } from 'path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import type { WorkspaceDatabase } from '../core/db';
import type { VaultManager } from '../core/vault/vault-manager';
import {
  isQuotaOrRateLimitError,
  resolveGatewayFallbackChain
} from '../core/vault/gateway-fallback';
import type { AIGatewayClient, ChatMessage, OpenAIToolDefinition } from '../core/agents/ai-gateway-client';
import { CodexClient } from '../core/agents/codex-client';
import type { FileManager } from '../core/file/file-manager';
import type { Agent, Message } from '@employee-agents/contracts/types';
import { LOCAL_USER_SENDER_UUID, isValidUuid } from '@employee-agents/contracts/uuid';
import {
  sanitizeAssistantReplyText,
  extractLeakedAskUserQuestionXml
} from '../core/chat/private-chat-service';
import {
  routeChannelMessageOwners,
  buildChannelSquadPromptBlock,
  parseSendToChannelDirective,
  stripSendToChannelDirectives,
  executeSendToChannelHandoff,
  AgentMailboxQueue,
  ChannelCollaborationCoordinator,
  CHANNEL_PARALLEL_LIMIT
} from './channel-orchestrator';
import {
  buildChannelContextPacket,
  ChannelSummaryStore
} from './channel-context';
import {
  loadAgentInstructionsMarkdown,
  loadChannelInstructionsMarkdown,
  composeTurnSystemPrompt
} from './markdown-instructions';
import { enrichMessagesWithUrlContext } from './url-context-enrichment';
import { runAgentToolLoop, type BrowserSyncEvent } from './agent-tool-loop';
import { handleGatewayFailure } from './gateway-error-sanitizer';
import {
  AgentMemoryStore,
  compactMessages,
  formatCompactedContext,
  shouldCompact
} from '../backend/agent-memory-store';
import { MemoryReviewScheduler, parseExtractedMemoriesJson } from './memory-review';
import {
  parseAskAgentDirective,
  stripAskAgentDirectives,
  executeAskAgentRelay,
  type ParsedAskAgentDirective
} from './inter-agent-relay';
import { TurnTraceRecorder } from './turn-telemetry';

import { buildRecentChatMessages } from './tool-loop/chat-history-builder';
import {
  isImageAttachment,
  resolveDocumentAttachmentContext
} from './attachment-context';

export { buildRecentChatMessages };
import {
  discoverAgentSkills,
  extractExplicitSkillTriggers,
  loadAgentSkillsMarkdown
} from './agent-skills';
import { ArtifactStore } from './artifact-store';
import { runCompletionWithRetry } from './provider-retry';
import type { RunEngine } from '../service/runtime/run-engine';
import type { McpClientManager } from './mcp-client';
import type { ConnectorManager } from './connector-manager';
import type { IdeBridgeHub } from './ide-bridge';
import {
  getManagedProvider,
  getSharedMemoryBlock,
  isManagedGateway,
  type ManagedCompletionReport,
  type ManagedUpstreamTarget
} from './engine-hooks';
import { resolveToolStepKind } from './tool-policy-guard';
import {
  buildInterruptedCheckpointPromptBlock,
  clearTurnCheckpoint,
  flushInterruptedTurnToMemory,
  getInterruptedTurnCheckpoint,
  markTurnCheckpointInterrupted,
  saveTurnCheckpoint
} from './turn-checkpoint';

export function filterActiveExecutionGateways<
  T extends { provider: string; model: string; baseUrl?: string; disabled?: boolean }
>(gateways: T[], activeCatalogIds: Set<string> | null): T[] {
  const enabled = gateways.filter((g) => !g.disabled);
  if (!activeCatalogIds) {
    return enabled;
  }
  return enabled.filter(
    (g) => !isManagedGateway(g) || activeCatalogIds.has(g.model)
  );
}

export function resolvePrimaryGatewayForModel<
  T extends { id: string; name?: string; provider: string; model: string; disabled?: boolean }
>(
  gateways: T[],
  activeGateway: T | undefined,
  targetModel: string
): { gateway: T | undefined; effectiveModel: string } {
  const trimmedTarget = (targetModel || '').trim();
  const normalizedTarget = trimmedTarget.toLowerCase();
  const enabledGateways = gateways.filter((g) => !g.disabled);
  const pool = enabledGateways.length > 0 ? enabledGateways : gateways;
  // Prefer user-owned BYOK gateways over managed gateways when model names collide.
  const orderedPool = [
    ...pool.filter((g) => !isManagedGateway(g)),
    ...pool.filter((g) => isManagedGateway(g))
  ];

  if (normalizedTarget && normalizedTarget !== 'default') {
    const exactMatch = orderedPool.find((g) => g.model === trimmedTarget);
    if (exactMatch) {
      return { gateway: exactMatch, effectiveModel: exactMatch.model };
    }
    const caseInsensitiveMatch = orderedPool.find(
      (g) => (g.model || '').trim().toLowerCase() === normalizedTarget
    );
    if (caseInsensitiveMatch) {
      return { gateway: caseInsensitiveMatch, effectiveModel: caseInsensitiveMatch.model };
    }
    const idOrNameMatch = orderedPool.find(
      (g) =>
        g.id === trimmedTarget ||
        (typeof g.name === 'string' && g.name.trim().toLowerCase() === normalizedTarget)
    );
    if (idOrNameMatch) {
      return { gateway: idOrNameMatch, effectiveModel: idOrNameMatch.model };
    }
  }

  const fallbackGw =
    activeGateway && !activeGateway.disabled ? activeGateway : orderedPool[0] || activeGateway;

  if (!fallbackGw) {
    return { gateway: undefined, effectiveModel: trimmedTarget || targetModel };
  }

  // Never forward an unmatched or stale model name into a managed catalog gateway;
  // always use the fallback gateway's own configured model slug.
  const useFallbackSlug =
    !normalizedTarget ||
    normalizedTarget === 'default' ||
    isManagedGateway(fallbackGw);

  return {
    gateway: fallbackGw,
    effectiveModel: useFallbackSlug ? fallbackGw.model : trimmedTarget
  };
}

export { parseAskAgentDirective, stripAskAgentDirectives, type ParsedAskAgentDirective };

import type {
  BackgroundTurnIntent,
  BackgroundTurnResult,
  ToolApprovalRequestHook,
  TurnActivityHookEvent
} from './turn-runner/turn-runner-types';

export type {
  BackgroundTurnIntent,
  BackgroundTurnResult,
  ToolApprovalRequestHook,
  TurnActivityHookEvent
};

export interface ActiveThinkingSnapshot {
  turnId: string;
  agentId?: string;
  agentName: string;
  status: 'streaming' | 'done';
  steps: string[];
  reasoningText?: string;
}

export interface ActiveAssignSnapshot {
  targetAgentId: string;
  targetAgentName: string;
  status: 'asked' | 'working' | 'replied' | 'failed';
  preview?: string;
}

export interface QueuedMessageSnapshot {
  messageId: string;
  targetAgentId: string;
  targetAgentName: string;
  conversationId?: string;
  conversationType?: 'channel' | 'agent';
  content?: string;
  senderId?: string;
  createdAt?: number;
}

export interface CancelTurnOptions {
  agentId?: string;
  turnId?: string;
  clearQueue?: boolean;
}

export function isCancelledTurnError(rawError?: string | null, aborted?: boolean): boolean {
  if (aborted) return true;
  const clean = String(rawError || '').trim();
  if (!clean) return false;
  return /^(turn cancelled|request cancelled|aborted)\.?$/i.test(clean);
}

export class BackgroundTurnRunner {
  private readonly activeTurns = new Map<string, Map<string, AbortController>>();
  private readonly activeTurnMeta = new Map<
    string,
    Map<string, { turnId: string; agentId?: string; agentName: string; startedAt: number }>
  >();
  private readonly activeThinking = new Map<string, ActiveThinkingSnapshot>();
  private readonly activeThinkingEntries = new Map<string, Map<string, ActiveThinkingSnapshot>>();
  private readonly activeAssigns = new Map<string, ActiveAssignSnapshot[]>();
  private readonly queuedMessages = new Map<string, QueuedMessageSnapshot[]>();
  private readonly inFlightRequests = new Map<string, Promise<BackgroundTurnResult>>();
  private readonly summaryStore: ChannelSummaryStore;
  private readonly mailbox = new AgentMailboxQueue();
  private readonly channelCoordinator = new ChannelCollaborationCoordinator();
  private readonly memoryReviewSchedulers = new WeakMap<WorkspaceDatabase, MemoryReviewScheduler>();
  private readonly onTurnActivity: (event: TurnActivityHookEvent) => void;
  private readonly queueFilePath: string;

  constructor(
    private readonly getDb: () => WorkspaceDatabase,
    private readonly getVault: () => VaultManager,
    private readonly getAiClient: () => AIGatewayClient,
    private readonly dataDir: string,
    private readonly getFileManager?: () => FileManager,
    private readonly onWorkspaceChanged?: (reason: string) => void,
    private readonly onBrowserEvent?: (event: BrowserSyncEvent) => void,
    private readonly onTurnActivityCallback?: (event: TurnActivityHookEvent) => void,
    private readonly onRequestApproval?: ToolApprovalRequestHook,
    private readonly getRunEngine?: () => RunEngine | undefined,
    private readonly getMcpManager?: () => McpClientManager | undefined,
    private readonly getConnectorManager?: () => ConnectorManager | undefined,
    private readonly getActiveOwnerUserId?: () => string | undefined,
    private readonly getIdeBridgeHub?: () => IdeBridgeHub | undefined,
    private readonly getActiveWorkspaceId?: () => string | undefined,
    private readonly resolvePublicAttachmentUrl?: (relativePath: string) => string | null
  ) {
    this.summaryStore = new ChannelSummaryStore(() => this.getDb());
    this.queueFilePath = join(this.dataDir, 'state', 'queued-turns.json');
    this.loadPersistedQueue();
    this.onTurnActivity = (event: TurnActivityHookEvent) => {
      this.recordTurnActivity(event);
      this.onTurnActivityCallback?.(event);
    };
  }

  private loadPersistedQueue(): void {
    try {
      if (!existsSync(this.queueFilePath)) return;
      const raw = readFileSync(this.queueFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, QueuedMessageSnapshot[]>;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [convId, list] of Object.entries(parsed)) {
        if (!Array.isArray(list) || list.length === 0) continue;
        const key = convId.trim().toLowerCase();
        const valid = list.filter((item) => item && typeof item.messageId === 'string' && item.messageId.trim());
        if (valid.length > 0) {
          this.queuedMessages.set(key, valid);
        }
      }
    } catch {
      // Ignore malformed persisted queue files
    }
  }

  private persistQueue(): void {
    try {
      const dir = dirname(this.queueFilePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const payload: Record<string, QueuedMessageSnapshot[]> = {};
      for (const [convId, list] of this.queuedMessages.entries()) {
        if (list.length > 0) {
          payload[convId] = list;
        }
      }
      writeFileSync(this.queueFilePath, JSON.stringify(payload, null, 2), 'utf-8');
    } catch {
      // Best-effort durable queue persistence
    }
  }

  public registerActiveTurn(
    conversationId: string,
    turnId: string,
    controller: AbortController,
    agentId?: string,
    agentName = 'AI Agent'
  ): void {
    const activeTurnKey = conversationId.trim().toLowerCase();
    const convTurns = this.activeTurns.get(activeTurnKey) || new Map<string, AbortController>();
    convTurns.set(turnId, controller);
    this.activeTurns.set(activeTurnKey, convTurns);

    const metaMap = this.activeTurnMeta.get(activeTurnKey) || new Map();
    metaMap.set(turnId, { turnId, agentId, agentName, startedAt: Date.now() });
    this.activeTurnMeta.set(activeTurnKey, metaMap);
  }

  public recordTurnActivity(event: TurnActivityHookEvent): void {
    const convId = event.conversationId?.trim().toLowerCase();
    if (!convId) return;

    if (event.kind === 'turn:done') {
      const entries = this.activeThinkingEntries.get(convId);
      if (entries) {
        entries.delete(event.turnId);
        if (entries.size === 0) {
          this.activeThinkingEntries.delete(convId);
          this.activeThinking.delete(convId);
          this.activeAssigns.delete(convId);
        } else {
          const remaining = Array.from(entries.values());
          const latest = remaining[remaining.length - 1];
          if (latest) {
            this.activeThinking.set(convId, latest);
          }
        }
      } else {
        this.activeThinking.delete(convId);
        this.activeAssigns.delete(convId);
      }
      return;
    }

    if (event.kind === 'turn:start' || event.kind === 'turn:step' || event.kind === 'turn:reasoning') {
      const entries = this.activeThinkingEntries.get(convId) || new Map<string, ActiveThinkingSnapshot>();
      const prev = entries.get(event.turnId);
      const isNewTurn = !prev;
      const steps = isNewTurn ? [] : [...prev.steps];
      if (event.kind === 'turn:step' && event.step && !steps.includes(event.step)) {
        steps.push(event.step);
      }
      const prevReasoning = isNewTurn ? '' : prev?.reasoningText || '';
      const reasoningText =
        event.kind === 'turn:reasoning' && event.delta
          ? `${prevReasoning}${event.delta}`.slice(-4000)
          : prevReasoning;
      const snapshot: ActiveThinkingSnapshot = {
        turnId: event.turnId,
        ...(event.agentId || prev?.agentId ? { agentId: event.agentId || prev?.agentId } : {}),
        agentName: event.agentName || prev?.agentName || 'AI Agent',
        status: 'streaming',
        steps,
        ...(reasoningText ? { reasoningText } : {})
      };
      entries.set(event.turnId, snapshot);
      this.activeThinkingEntries.set(convId, entries);
      this.activeThinking.set(convId, snapshot);

      if (event.agentId || event.agentName) {
        const metaMap = this.activeTurnMeta.get(convId) || new Map();
        const existingMeta = metaMap.get(event.turnId);
        metaMap.set(event.turnId, {
          turnId: event.turnId,
          agentId: event.agentId || existingMeta?.agentId,
          agentName: event.agentName || existingMeta?.agentName || 'AI Agent',
          startedAt: existingMeta?.startedAt || Date.now()
        });
        this.activeTurnMeta.set(convId, metaMap);
      }
      if (isNewTurn && entries.size === 1) {
        this.activeAssigns.delete(convId);
      }
      return;
    }

    if (event.kind === 'assign') {
      const targetId = event.targetAgentId?.trim();
      if (!targetId) return;
      const existing = this.activeAssigns.get(convId) || [];
      const nextItem: ActiveAssignSnapshot = {
        targetAgentId: targetId,
        targetAgentName: event.targetAgentName || 'Teammate',
        status: event.status || 'asked',
        ...(event.preview ? { preview: event.preview } : {})
      };
      const idx = existing.findIndex((item) => item.targetAgentId === targetId);
      const nextList =
        idx >= 0 ? existing.map((item, i) => (i === idx ? nextItem : item)) : [...existing, nextItem];
      this.activeAssigns.set(convId, nextList);
      if (nextItem.status === 'working' || nextItem.status === 'asked') {
        const entries = this.activeThinkingEntries.get(convId) || new Map<string, ActiveThinkingSnapshot>();
        const prevThinking = entries.get(event.turnId) || this.activeThinking.get(convId);
        const updated: ActiveThinkingSnapshot = {
          turnId: prevThinking?.turnId || event.turnId,
          ...(prevThinking?.agentId ? { agentId: prevThinking.agentId } : {}),
          agentName: nextItem.targetAgentName,
          status: 'streaming',
          steps: prevThinking?.steps || [],
          ...(prevThinking?.reasoningText ? { reasoningText: prevThinking.reasoningText } : {})
        };
        entries.set(updated.turnId, updated);
        this.activeThinkingEntries.set(convId, entries);
        this.activeThinking.set(convId, updated);
      }
    }
  }

  public isGenerating(conversationId: string): boolean {
    if (!conversationId) return false;
    const turns = this.activeTurns.get(conversationId.trim().toLowerCase());
    return Boolean(turns && turns.size > 0);
  }

  public cancelTurn(conversationId: string, options?: CancelTurnOptions): boolean {
    if (!conversationId) return false;
    const key = conversationId.trim().toLowerCase();
    const turns = this.activeTurns.get(key);
    const metaMap = this.activeTurnMeta.get(key);
    const thinkingEntries = this.activeThinkingEntries.get(key);
    const targetTurnId = options?.turnId?.trim();
    const targetAgentId = options?.agentId?.trim();
    const shouldClearQueue = options?.clearQueue === true;

    if (!turns || turns.size === 0) {
      if (shouldClearQueue) {
        if (targetAgentId) {
          this.mailbox.clearQueued(targetAgentId, key);
          this.clearQueuedMessagesForAgent(key, targetAgentId);
        } else {
          const queued = this.queuedMessages.get(key) || [];
          for (const q of queued) {
            if (q.targetAgentId) this.mailbox.clearQueued(q.targetAgentId, key);
          }
          this.queuedMessages.delete(key);
          this.persistQueue();
        }
      }
      return false;
    }

    // Scoped cancel by specific turnId or agentId (race-condition safe)
    if (targetTurnId || targetAgentId) {
      const matchedTurnIds: string[] = [];
      if (targetTurnId) {
        if (turns.has(targetTurnId)) {
          matchedTurnIds.push(targetTurnId);
        } else {
          // Turn already finished — idempotent safe no-op
          return false;
        }
      } else if (targetAgentId && metaMap) {
        for (const [tid, meta] of metaMap.entries()) {
          if (meta.agentId === targetAgentId && turns.has(tid)) {
            matchedTurnIds.push(tid);
          }
        }
        if (matchedTurnIds.length === 0) {
          return false;
        }
      }

      const affectedAgentIds = new Set<string>();
      if (targetAgentId) affectedAgentIds.add(targetAgentId);

      for (const tid of matchedTurnIds) {
        const controller = turns.get(tid);
        const meta = metaMap?.get(tid);
        if (meta?.agentId) affectedAgentIds.add(meta.agentId);
        controller?.abort();
        turns.delete(tid);
        metaMap?.delete(tid);
        thinkingEntries?.delete(tid);
      }

      if (turns.size === 0) {
        this.activeTurns.delete(key);
        this.activeTurnMeta.delete(key);
        this.activeThinkingEntries.delete(key);
        this.activeThinking.delete(key);
        this.activeAssigns.delete(key);
      } else if (thinkingEntries && thinkingEntries.size > 0) {
        const remaining = Array.from(thinkingEntries.values());
        this.activeThinking.set(key, remaining[remaining.length - 1]);
      }

      if (shouldClearQueue) {
        for (const aid of affectedAgentIds) {
          this.mailbox.clearQueued(aid, key);
          this.clearQueuedMessagesForAgent(key, aid);
        }
      }
      this.onWorkspaceChanged?.('turn:cancelled');
      return true;
    }

    // Unscoped Stop All for this conversation
    const affectedAgentIds = new Set<string>();
    if (metaMap) {
      for (const meta of metaMap.values()) {
        if (meta.agentId) affectedAgentIds.add(meta.agentId);
      }
    }
    for (const controller of turns.values()) {
      controller.abort();
    }
    this.activeTurns.delete(key);
    this.activeTurnMeta.delete(key);
    this.activeThinkingEntries.delete(key);
    this.activeThinking.delete(key);
    this.activeAssigns.delete(key);

    if (shouldClearQueue) {
      for (const aid of affectedAgentIds) {
        this.mailbox.clearQueued(aid, key);
      }
      const queued = this.queuedMessages.get(key) || [];
      for (const q of queued) {
        if (q.targetAgentId) this.mailbox.clearQueued(q.targetAgentId, key);
      }
      this.queuedMessages.delete(key);
      this.persistQueue();
    }
    this.onWorkspaceChanged?.('turn:cancelled');
    return true;
  }

  public cancelQueuedMessage(conversationId: string, messageId: string): boolean {
    const key = conversationId.trim().toLowerCase();
    const targetMsgId = messageId.trim();
    if (!key || !targetMsgId) return false;
    const existing = this.queuedMessages.get(key);
    if (!existing || existing.length === 0) return false;
    const found = existing.find((q) => q.messageId === targetMsgId);
    if (!found) return false;
    if (found.targetAgentId) {
      this.mailbox.removeQueuedByMessageId(found.targetAgentId, targetMsgId, key);
    }
    const remaining = existing.filter((q) => q.messageId !== targetMsgId);
    if (remaining.length === 0) {
      this.queuedMessages.delete(key);
    } else {
      this.queuedMessages.set(key, remaining);
    }
    this.persistQueue();
    this.onWorkspaceChanged?.('turn:queued');
    return true;
  }

  public trackQueuedMessage(conversationId: string, item: QueuedMessageSnapshot): void {
    const key = conversationId.trim().toLowerCase();
    if (!key || !item.messageId) return;
    const existing = this.queuedMessages.get(key) || [];
    if (!existing.some((q) => q.messageId === item.messageId && q.targetAgentId === item.targetAgentId)) {
      this.queuedMessages.set(key, [...existing, { ...item }]);
      this.persistQueue();
    }
  }

  public clearQueuedMessagesForAgent(conversationId: string, targetAgentId: string): void {
    const key = conversationId.trim().toLowerCase();
    const existing = this.queuedMessages.get(key);
    if (!existing) return;
    const remaining = existing.filter((q) => q.targetAgentId !== targetAgentId);
    if (remaining.length === 0) {
      this.queuedMessages.delete(key);
    } else {
      this.queuedMessages.set(key, remaining);
    }
    this.persistQueue();
  }

  public getQueuedMessagesMap(): Record<string, QueuedMessageSnapshot[]> {
    const map: Record<string, QueuedMessageSnapshot[]> = {};
    for (const [id, list] of this.queuedMessages.entries()) {
      if (list.length > 0) {
        map[id] = list.map((item) => ({ ...item }));
      }
    }
    return map;
  }

  public willQueueMessage(intent: BackgroundTurnIntent): {
    queued: boolean;
    targetAgentId?: string;
    targetAgentName?: string;
  } {
    const rawConvId = typeof intent.conversationId === 'string' ? intent.conversationId.trim() : '';
    if (!rawConvId) return { queued: false };
    try {
      const db = this.getDb();
      const convId = rawConvId.toLowerCase();
      const channel = db.getAllChannels().find((c) => c.id.toLowerCase() === convId);
      const agents = db.getAllAgents();
      if (channel) {
        const members = agents.filter((a) => (channel.agentIds || []).includes(a.id));
        const contentLower = (intent.content || '').toLowerCase();
        const mentioned = members.filter((m) =>
          contentLower.includes(`@${m.name.toLowerCase()}`)
        );
        const targets =
          mentioned.length > 0
            ? mentioned
            : [members.find((m) => m.id === channel.leaderAgentId) || members[0]].filter(Boolean);
        for (const target of targets) {
          if (target && this.mailbox.isTurnActive(target.id, convId)) {
            return { queued: true, targetAgentId: target.id, targetAgentName: target.name };
          }
        }
        return { queued: false };
      }
      const dmAgent = agents.find((a) => a.id.toLowerCase() === convId);
      if (dmAgent && (this.mailbox.isTurnActive(dmAgent.id, convId) || this.isGenerating(convId))) {
        return { queued: true, targetAgentId: dmAgent.id, targetAgentName: dmAgent.name };
      }
    } catch {
      // Best-effort queue detection
    }
    return { queued: false };
  }

  private getOrCreateMemoryReviewScheduler(
    db: WorkspaceDatabase,
    memoryStore: AgentMemoryStore,
    model: string,
    runCompletion: (
      targetModel: string,
      targetSystemPrompt: string,
      targetMessages: ChatMessage[]
    ) => Promise<{ success: boolean; content?: string }>
  ): MemoryReviewScheduler {
    const existing = this.memoryReviewSchedulers.get(db);
    if (existing) {
      return existing;
    }
    const scheduler = new MemoryReviewScheduler({
      turnInterval: 10,
      memoryStore,
      cursorFilePath: join(this.dataDir, 'state', 'memory-review-cursors.json'),
      extractMemories: async ({ recentMessages, existingMemories }) => {
        if (recentMessages.length === 0) return [];
        const existingLines = existingMemories.map((m) => `- ${m.text}`).join('\n') || '(none)';
        const transcript = recentMessages
          .map((m) => `${m.senderName}: ${m.content}`)
          .join('\n')
          .slice(0, 12_000);
        const res = await runCompletion(
          model,
          'Extract only durable user preferences, facts, or standing instructions from the conversation. Return a JSON array of {"category":"preference"|"fact"|"instruction"|"context","text":"..."} items. Omit temporary chatter and duplicates.',
          [
            {
              role: 'user',
              content: `Existing memories:\n${existingLines}\n\nRecent conversation:\n${transcript}`
            }
          ]
        );
        return res.success && res.content ? parseExtractedMemoriesJson(res.content) : [];
      }
    });
    this.memoryReviewSchedulers.set(db, scheduler);
    return scheduler;
  }

  public getGeneratingMap(): Record<string, boolean> {
    const map: Record<string, boolean> = {};
    for (const [id, turns] of this.activeTurns.entries()) {
      if (turns.size > 0) {
        map[id] = true;
      }
    }
    return map;
  }

  public getActiveThinkingMap(): Record<string, ActiveThinkingSnapshot> {
    const map: Record<string, ActiveThinkingSnapshot> = {};
    for (const [id, snapshot] of this.activeThinking.entries()) {
      map[id] = {
        ...snapshot,
        steps: [...snapshot.steps]
      };
    }
    return map;
  }

  public getActiveThinkingListMap(): Record<string, ActiveThinkingSnapshot[]> {
    const map: Record<string, ActiveThinkingSnapshot[]> = {};
    for (const [id, entries] of this.activeThinkingEntries.entries()) {
      const list = Array.from(entries.values())
        .filter((item) => item.status === 'streaming')
        .map((snapshot) => ({
          ...snapshot,
          steps: [...snapshot.steps]
        }));
      if (list.length > 0) {
        map[id] = list;
      }
    }
    return map;
  }

  public getActiveAssignsMap(): Record<string, ActiveAssignSnapshot[]> {
    const map: Record<string, ActiveAssignSnapshot[]> = {};
    for (const [id, list] of this.activeAssigns.entries()) {
      map[id] = list.map((item) => ({ ...item }));
    }
    return map;
  }

  public async executeTurn(intent: BackgroundTurnIntent): Promise<BackgroundTurnResult> {
    const rawConvId = typeof intent.conversationId === 'string' ? intent.conversationId.trim() : '';
    const rawContent = typeof intent.content === 'string' ? intent.content.trim() : '';
    if (!rawConvId || (!rawContent && !intent.attachmentPath && !intent.dataUrl)) {
      return {
        success: false,
        error: 'Invalid conversationId or empty message content.',
        errorCode: 'INVALID_INPUT'
      };
    }

    const conversationId = rawConvId.toLowerCase();
    const hasExplicitRequestId = Boolean(intent.requestId && isValidUuid(intent.requestId));
    const requestId = hasExplicitRequestId
      ? intent.requestId!.trim().toLowerCase()
      : randomUUID().toLowerCase();

    if (hasExplicitRequestId) {
      const inflightKey = `${conversationId}:${requestId}`;
      const existingInFlight = this.inFlightRequests.get(inflightKey);
      if (existingInFlight) {
        return existingInFlight;
      }
      const promise = this.executeTurnInternal(intent, conversationId, requestId).finally(() => {
        this.inFlightRequests.delete(inflightKey);
      });
      this.inFlightRequests.set(inflightKey, promise);
      return promise;
    }

    return this.executeTurnInternal(intent, conversationId, requestId);
  }

  private async executeTurnInternal(
    intent: BackgroundTurnIntent,
    conversationId: string,
    requestId: string
  ): Promise<BackgroundTurnResult> {
    const rawContent = typeof intent.content === 'string' ? intent.content.trim() : '';

    const db = this.getDb();
    const vault = this.getVault();
    const aiClient = this.getAiClient();

    // 1. Determine conversation type and entity
    const existingAgent = db.getAgentById(conversationId);
    const existingChannel = db.getChannelById(conversationId);
    const conversationType = intent.conversationType || (existingAgent ? 'agent' : 'channel');

    // 2. Instant Write-Ahead: Persist active conversation and user message to SQLite
    db.setActiveConversation(conversationId, conversationType);

    const clientMsgId =
      intent.messageId && isValidUuid(intent.messageId)
        ? intent.messageId.trim().toLowerCase()
        : undefined;

    const existingById = clientMsgId ? db.getMessageById(conversationId, clientMsgId) : null;
    const existingByReq = requestId ? db.getMessagesByRequestId(conversationId, requestId) : [];
    const existingUser = existingById || existingByReq.find((m) => m.senderType === 'user');

    if (existingUser && !existingUser.replyTo && intent.replyTo) {
      try {
        (db as any).db
          .prepare('UPDATE messages SET reply_to_json = ? WHERE id = ?')
          .run(JSON.stringify(intent.replyTo), existingUser.id);
        existingUser.replyTo = intent.replyTo;
      } catch {}
    }

    const userMessage =
      existingUser ||
      (intent.skipUserMessagePersist
        ? ({
            id: clientMsgId || requestId,
            channelId: conversationId,
            senderId: intent.senderId || LOCAL_USER_SENDER_UUID,
            senderName: intent.senderName || 'You',
            senderType: 'user',
            content: rawContent,
            createdAt: Date.now()
          } as Message)
        : db.addMessage(
            conversationId,
            rawContent,
            'user',
            intent.senderName || 'You',
            intent.senderId || LOCAL_USER_SENDER_UUID,
            intent.replyTo,
            requestId,
            intent.attachmentPath,
            clientMsgId
          ));

    // 3. Mark conversation as actively generating in background with an AbortController
    const turnController = new AbortController();
    const activeTurnKey = conversationId.trim().toLowerCase();
    const convTurns = this.activeTurns.get(activeTurnKey) || new Map<string, AbortController>();
    convTurns.set(requestId, turnController);
    this.activeTurns.set(activeTurnKey, convTurns);
    this.onWorkspaceChanged?.('turn:started');

    const runEngine = this.getRunEngine?.();
    let activeRunId: string | null = null;
    let activePlanId: string | null = null;
    if (runEngine) {
      try {
        if (intent.resumeRunId) {
          const existingRun = runEngine.getRun(intent.resumeRunId);
          if (existingRun) {
            activeRunId = existingRun.id;
            activePlanId = existingRun.currentPlanId;
          }
        } else {
          const created = runEngine.createRun(`[${conversationType}:${conversationId}] ${rawContent.slice(0, 200)}`);
          if (created.ok) {
            activeRunId = created.value.id;
            const bootstrapped = runEngine.bootstrapRun(activeRunId);
            if (bootstrapped.ok) {
              activePlanId = bootstrapped.value.plan.id;
            }
          }
        }
      } catch {
        activeRunId = null;
        activePlanId = null;
      }
    }
    const stepHooks =
      runEngine && activeRunId && activePlanId
        ? {
            onStepStart: (toolName: string) =>
              runEngine.recordStepStart(activeRunId!, activePlanId!, toolName, resolveToolStepKind(toolName)) || undefined,
            onStepComplete: (stepId: string | void, status: 'completed' | 'failed') => {
              if (stepId) runEngine.recordStepComplete(activeRunId!, stepId, status);
            }
          }
        : {};
    const createAskUserQuestionHandler =
      (targetConvId: string) =>
      (q: {
        question: string;
        options: Array<{ label: string; description?: string; recommended?: boolean }>;
        recommendedLabel?: string;
        optionPrefix?: string;
        customInputLabel?: string;
      }) => {
        this.onTurnActivity?.({
          kind: 'question',
          conversationId: targetConvId,
          turnId: requestId,
          questionId: randomUUID(),
          question: q.question,
          options: q.options,
          ...(q.recommendedLabel ? { recommendedLabel: q.recommendedLabel } : {}),
          ...(q.optionPrefix ? { optionPrefix: q.optionPrefix } : {}),
          ...(q.customInputLabel ? { customInputLabel: q.customInputLabel } : {})
        });
      };

    // 4. Decoupled execution in background Node process
    const runWorker = async (): Promise<BackgroundTurnResult> => {
      let resolvedAgentName = 'AI Agent';
      let acquiredDmMailbox = false;
      try {
        const targetAgent = existingAgent || (existingChannel?.leaderAgentId ? db.getAgentById(existingChannel.leaderAgentId) : null) || db.getAllAgents()[0];
        const agentName = targetAgent ? targetAgent.name : 'AI Agent';
        const agentId = targetAgent ? targetAgent.id : conversationId;

        // Resolve Gateway credentials (skip user-disabled gateways and dead/removed managed catalog gateways)
        const rawEnabledGateways = vault.listAIGateways().filter((g) => !g.disabled);
        let activeCatalogIds: Set<string> | null = null;
        const managedProvider = getManagedProvider();
        if (managedProvider && rawEnabledGateways.some((g) => managedProvider.isManagedGateway(g))) {
          const ownerUserId = this.getActiveOwnerUserId?.() || intent.senderId || 'owner-local';
          try {
            const availableIds = await managedProvider.listAvailableModelIds(ownerUserId);
            activeCatalogIds = availableIds.size > 0 ? availableIds : null;
          } catch {
            activeCatalogIds = null;
          }
        }
        const gateways = filterActiveExecutionGateways(rawEnabledGateways, activeCatalogIds);
        const defaultGateway = gateways.find((g) => g.isDefault) || gateways[0];
        const initialResolved = resolvePrimaryGatewayForModel(
          gateways,
          defaultGateway,
          intent.model || targetAgent?.model || ''
        );
        const activeGateway = initialResolved.gateway || defaultGateway;

        const defaultStatus = vault.getOpenRouterCredentialStatus();
        const baseUrl =
          activeGateway?.baseUrl || defaultStatus.baseUrl || 'https://openrouter.ai/api/v1';
        const model =
          initialResolved.effectiveModel ||
          activeGateway?.model ||
          intent.model ||
          defaultStatus.model ||
          'gemini/gemini-2.5-flash';
        const provider =
          activeGateway?.provider ||
          (isManagedGateway({ provider: '', baseUrl }) ? getManagedProvider()!.providerId : undefined) ||
          defaultStatus.provider ||
          'openrouter';
        console.info(
          `[turn-gateway] conv=${conversationId} intentModel=${intent.model || '(none)'} agentModel=${targetAgent?.model || '(none)'} chosenId=${activeGateway?.id || '(none)'} chosenProvider=${provider} chosenModel=${model} poolSize=${gateways.length}`
        );

        const rawKey =
          (activeGateway && vault.getDecryptedGatewayKey(activeGateway.id)) ||
          vault.getDecryptedAIGatewayKey();

        if (provider !== 'chatgpt' && !isManagedGateway({ provider, baseUrl }) && !rawKey) {
          const errNotice = db.addMessage(
            conversationId,
            '⚠️ No API key configured. Please configure your model and API key in Settings > AI Models & Gateway.',
            'agent',
            agentName,
            agentId,
            undefined,
            requestId
          );
          return {
            success: false,
            userMessage,
            agentMessage: errNotice,
            errorCode: 'NO_API_KEY',
            error: 'No API key configured.'
          };
        }

        // DM (1-on-1 agent) mailbox queuing: if this DM agent is already executing a turn in this DM,
        // enqueue the follow-up message durably so it runs automatically after the current turn finishes.
        if (!existingChannel && existingAgent && this.mailbox.isTurnActive(agentId, activeTurnKey)) {
          this.mailbox.enqueue({
            fromAgentId: conversationId,
            toAgentId: agentId,
            conversationId: activeTurnKey,
            content: rawContent,
            expectsReply: true,
            clientMessageId: userMessage.id
          });
          this.trackQueuedMessage(activeTurnKey, {
            messageId: userMessage.id,
            targetAgentId: agentId,
            targetAgentName: agentName,
            conversationId,
            conversationType: 'agent',
            content: rawContent,
            senderId: userMessage.senderId
          });
          this.onWorkspaceChanged?.('turn:queued');
          return {
            success: true,
            userMessage
          };
        }
        if (!existingChannel && existingAgent) {
          this.mailbox.setActiveTurn(agentId, true, activeTurnKey);
          acquiredDmMailbox = true;
        }

        if (!existingChannel) {
          this.onTurnActivity?.({
            kind: 'turn:start',
            conversationId,
            turnId: requestId,
            agentId,
            agentName: (resolvedAgentName = agentName)
          });
          this.onTurnActivity?.({
            kind: 'turn:step',
            conversationId,
            turnId: requestId,
            agentId,
            agentName,
            step: 'Reading instructions...'
          });
        }

        // Multimodal image resolution (strictly guarded to real images only)
        const candidateDataUrl = intent.visionDataUrl || intent.dataUrl;
        let imageUrl: string | undefined =
          candidateDataUrl && isImageAttachment(candidateDataUrl) ? candidateDataUrl : undefined;
        const rawVisionPath = intent.visionAttachmentPath || intent.attachmentPath;
        const targetVisionPath =
          rawVisionPath && isImageAttachment(rawVisionPath) ? rawVisionPath : undefined;
        if (!imageUrl && targetVisionPath) {
          try {
            if (this.getFileManager) {
              const fm = this.getFileManager();
              let cleanPath = targetVisionPath;
              if (cleanPath.startsWith('.data/')) {
                cleanPath = cleanPath.slice('.data/'.length);
              }
              const readRes = await fm.readAttachment(cleanPath);
              if (readRes?.data && readRes.data.startsWith('data:image/')) {
                imageUrl = readRes.data;
              }
            }
          } catch {
            // Fallback to local fs read
          }

          if (!imageUrl && isImageAttachment(targetVisionPath)) {
            try {
              const cleanRel = targetVisionPath.replace(/^\.data\//, '');
              const storageFullPath = resolve(this.dataDir, 'storage', cleanRel);
              const directFullPath = resolve(this.dataDir, cleanRel);
              const fullPath = existsSync(storageFullPath) ? storageFullPath : directFullPath;
              if (existsSync(fullPath)) {
                const lower = targetVisionPath.toLowerCase();
                const mimeType = lower.endsWith('.png')
                  ? 'image/png'
                  : lower.endsWith('.webp')
                  ? 'image/webp'
                  : lower.endsWith('.gif')
                  ? 'image/gif'
                  : lower.endsWith('.svg')
                  ? 'image/svg+xml'
                  : 'image/jpeg';
                const b64 = readFileSync(fullPath).toString('base64');
                imageUrl = `data:${mimeType};base64,${b64}`;
              }
            } catch {
              // Ignore
            }
          }
        }

        // Non-image document attachment resolution (applies to both Direct Agent and Channel turns)
        const { contextBlock: documentContextBlock, documentNames } =
          resolveDocumentAttachmentContext({
            attachments: intent.attachments,
            attachmentPath: intent.attachmentPath,
            dataUrl: intent.dataUrl,
            dataDir: this.dataDir
          });

        // Prepare context messages
        let chatMessages: ChatMessage[] = [];
        if (Array.isArray(intent.contextMessages) && intent.contextMessages.length > 0) {
          chatMessages = intent.contextMessages.map((m) => ({
            role: m.role,
            content: m.content
          }));
        } else {
          // Reconstruct from SQLite message history (last 12 messages) + persisted/auto compaction summary
          const allMessages = db.getMessages(conversationId);
          if (allMessages.length > 16 && shouldCompact(allMessages, 6_000)) {
            const compactedPlan = compactMessages(allMessages, { preserveRecentCount: 6 });
            const lastCompactedIdx = allMessages.length - compactedPlan.remainingMessages.length - 1;
            const lastCompactedId = lastCompactedIdx >= 0 ? allMessages[lastCompactedIdx]?.id : undefined;
            if (compactedPlan.compactedCount > 0 && lastCompactedId) {
              db.saveConversationSummary(
                conversationId,
                compactedPlan.summary,
                lastCompactedId,
                compactedPlan.compactedCount
              );
            }
          }
          const history = allMessages.slice(-12);
          const recentMessages: ChatMessage[] = buildRecentChatMessages(history);
          const savedSummary = db.getConversationSummary(conversationId);
          if (savedSummary?.summary) {
            const compacted = formatCompactedContext(savedSummary.summary, recentMessages);
            chatMessages = compacted.systemSummaryPrompt
              ? [{ role: 'system', content: compacted.systemSummaryPrompt }, ...compacted.activeMessages]
              : compacted.activeMessages;
          } else {
            chatMessages = recentMessages;
          }
        }

        if (documentContextBlock && chatMessages.length > 0) {
          const lastIdx = chatMessages.map((m) => m.role).lastIndexOf('user');
          if (lastIdx >= 0) {
            const u = chatMessages[lastIdx];
            if (typeof u.content === 'string') {
              const base = u.content.trim();
              chatMessages[lastIdx] = {
                ...u,
                content: base ? `${base}\n\n${documentContextBlock}` : documentContextBlock
              };
            } else if (Array.isArray(u.content)) {
              chatMessages[lastIdx] = {
                ...u,
                content: [...u.content, { type: 'text', text: documentContextBlock }]
              };
            }
          }
        }

        if (imageUrl && chatMessages.length > 0) {
          const lastIdx = chatMessages.map((m) => m.role).lastIndexOf('user');
          if (lastIdx >= 0) {
            const u = chatMessages[lastIdx];
            const textContent = (typeof u.content === 'string' ? u.content : '').trim() || '[Attached image]';
            chatMessages[lastIdx] = {
              ...u,
              content: [
                { type: 'text', text: textContent },
                { type: 'image_url', image_url: { url: imageUrl } }
              ]
            };
          }
        }

        const enriched = await enrichMessagesWithUrlContext({
          messages: chatMessages,
          imageUrl,
          conversationId,
          conversationType,
          signal: turnController.signal
        });
        if (turnController.signal.aborted) {
          return {
            success: false,
            userMessage,
            error: 'Turn cancelled.'
          };
        }
        chatMessages = enriched.messages;
        imageUrl = enriched.imageUrl;
        const urlContextBlock = enriched.urlContextBlock;

        if (imageUrl && chatMessages.length > 0) {
          const lastIdx = chatMessages.map((m) => m.role).lastIndexOf('user');
          if (lastIdx >= 0) {
            const u = chatMessages[lastIdx];
            if (typeof u.content === 'string') {
              chatMessages[lastIdx] = {
                ...u,
                content: [
                  { type: 'text', text: u.content.trim() || '[Attached image]' },
                  { type: 'image_url', image_url: { url: imageUrl } }
                ]
              };
            }
          }
        }

        const memoryStore = new AgentMemoryStore(db);
        const artifactStore = new ArtifactStore(db, this.dataDir);
        const baseSystemPrompt = intent.systemPrompt || (targetAgent?.systemPrompt ? targetAgent.systemPrompt : undefined);
        const discoveredSkills = discoverAgentSkills(agentId, this.dataDir);
        const enabledSkills = discoveredSkills.filter((s) => s.enabled && s.validationErrors.length === 0);
        const explicitSkillNames = extractExplicitSkillTriggers(
          rawContent,
          discoveredSkills
        ).map((s) => s.name);
        const memoryBlock = this.buildCombinedMemoryBlock(memoryStore, agentId, rawContent);

        if (imageUrl) {
          this.onTurnActivity?.({
            kind: 'turn:step',
            conversationId,
            turnId: requestId,
            agentName,
            step: 'Analyzing attached image...'
          });
        }
        if (documentNames.length > 0) {
          this.onTurnActivity?.({
            kind: 'turn:step',
            conversationId,
            turnId: requestId,
            agentName,
            step:
              documentNames.length === 1
                ? `Reading attached document (${documentNames[0]})...`
                : `Reading ${documentNames.length} attached documents...`
          });
        }
        if (urlContextBlock && urlContextBlock.trim()) {
          this.onTurnActivity?.({
            kind: 'turn:step',
            conversationId,
            turnId: requestId,
            agentName,
            step: 'Reading link context...'
          });
        }
        if (enabledSkills.length > 0) {
          const skillList = enabledSkills.map((s) => s.name).join(', ');
          this.onTurnActivity?.({
            kind: 'turn:step',
            conversationId,
            turnId: requestId,
            agentName,
            step: `Loaded ${enabledSkills.length} skill${enabledSkills.length === 1 ? '' : 's'}: ${skillList}`
          });
        }
        if (memoryBlock.trim()) {
          this.onTurnActivity?.({
            kind: 'turn:step',
            conversationId,
            turnId: requestId,
            agentName,
            step: 'Recalled agent memory'
          });
        }

        const finalSystemPrompt = composeTurnSystemPrompt({
          agentName,
          baseSystemPrompt,
          agentMarkdown: loadAgentInstructionsMarkdown(agentId, this.dataDir),
          memoryBlock,
          skillsBlock: loadAgentSkillsMarkdown(agentId, this.dataDir, { explicitSkillNames })
        });

        const workspaceSandboxRoot =
          conversationType === 'channel'
            ? join(this.dataDir, 'state', 'channels', conversationId, 'workspace')
            : join(this.dataDir, 'state', 'agents', agentId, 'workspace');
        mkdirSync(workspaceSandboxRoot, { recursive: true });

        const runCompletion = async (
          targetModel: string,
          targetSystemPrompt: string,
          targetMessages: ChatMessage[],
          tools?: OpenAIToolDefinition[],
          completionOptions?: { stream?: boolean }
        ) => {
          const { gateway: primaryGw, effectiveModel: primaryModel } =
            resolvePrimaryGatewayForModel(gateways, activeGateway, targetModel);
          const candidateChain: Array<(typeof gateways)[number] | undefined> = primaryGw
            ? resolveGatewayFallbackChain(primaryGw, gateways, 2)
            : [undefined];

          const executeWithGateway = async (
            gw: (typeof gateways)[number] | undefined,
            candidateModel: string
          ) => {
            const gwBaseUrl = gw?.baseUrl || baseUrl;
            const gwProvider = gw?.provider || provider;
            const gwKey =
              (gw && vault.getDecryptedGatewayKey(gw.id)) ||
              rawKey;

            let resolvedBaseUrl = gwBaseUrl;
            let resolvedProvider: string = gwProvider;
            let resolvedModel = candidateModel;
            let resolvedKey = gwKey || '';
            let resolvedApiFormat: 'auto' | 'chat_completions' | 'responses' = 'auto';
            const managed = getManagedProvider();
            const isManagedGw = Boolean(managed && managed.isManagedGateway({ provider: gwProvider, baseUrl: gwBaseUrl }));
            const ownerUserId = this.getActiveOwnerUserId?.() || intent.senderId || 'owner-local';
            let managedSettle: ((report: ManagedCompletionReport) => void) | null = null;
            let managedPromptGuard = '';
            let adminUpstreamFallbacks: ManagedUpstreamTarget[] = [];

            const callStartMs = Date.now();
            let resolveMs = 0;
            if (isManagedGw && managed) {
              const resolveStartMs = Date.now();
              const managedResolved = await managed.resolve({
                model: candidateModel,
                ownerUserId,
                mode: 'turn'
              });
              resolveMs = Date.now() - resolveStartMs;
              if (!managedResolved.ok) {
                return { success: false, error: managedResolved.error };
              }
              resolvedBaseUrl = managedResolved.target.baseUrl;
              resolvedProvider = managedResolved.target.upstreamProvider;
              resolvedModel = managedResolved.target.upstreamModel;
              resolvedKey = managedResolved.target.apiKey;
              resolvedApiFormat = managedResolved.target.apiFormat || 'auto';
              adminUpstreamFallbacks = managedResolved.fallbacks;
              managedSettle = managedResolved.settle;
              managedPromptGuard = managedResolved.promptGuard;
            }

            this.onTurnActivity?.({
              kind: 'turn:step',
              conversationId,
              turnId: requestId,
              agentName: resolvedAgentName,
              step: 'Thinking...'
            });

            const isManagedPlatformModel = Boolean(managedSettle);
            const confidentialityGuard = isManagedPlatformModel ? managedPromptGuard : '';
            const activeModelNote = !isManagedPlatformModel
              ? `[Active AI Model]: You are currently running on model "${resolvedModel}" via provider "${resolvedProvider}". If the user asks which AI model you are using, answer honestly with this model and provider.`
              : '';
            const promptAddon = confidentialityGuard || activeModelNote;
            const guardedSystemPrompt = promptAddon
              ? targetSystemPrompt
                ? `${targetSystemPrompt}\n\n${promptAddon}`
                : promptAddon
              : targetSystemPrompt;

            let emittedWritingStep = false;
            let firstTokenMs: number | null = null;
            const upstreamTargets = [
              {
                upstreamProvider: resolvedProvider,
                baseUrl: resolvedBaseUrl,
                upstreamModel: resolvedModel,
                apiKey: resolvedKey,
                apiFormat: resolvedApiFormat
              },
              ...adminUpstreamFallbacks
            ];
            let completionRes: Awaited<ReturnType<typeof aiClient.chatCompletion>> = {
              success: false,
              error: 'No AI gateway configured.'
            };
            for (let uIdx = 0; uIdx < upstreamTargets.length; uIdx += 1) {
              const target = upstreamTargets[uIdx];
              completionRes = await runCompletionWithRetry(
                () =>
                  target.upstreamProvider === 'chatgpt'
                    ? new CodexClient().chatCompletion({
                        model: target.upstreamModel,
                        systemPrompt: guardedSystemPrompt,
                        messages: targetMessages
                      })
                    : aiClient.chatCompletion({
                        baseUrl: target.baseUrl,
                        apiKey: target.apiKey,
                        model: target.upstreamModel,
                        provider: target.upstreamProvider,
                        apiFormat: target.apiFormat,
                        headers: gw?.headers,
                        systemPrompt: guardedSystemPrompt,
                        messages: targetMessages,
                        signal: turnController.signal,
                        ...(completionOptions?.stream && this.onTurnActivity
                          ? {
                              onReasoningDelta: (delta: string) =>
                                this.onTurnActivity?.({
                                  kind: 'turn:reasoning',
                                  conversationId,
                                  turnId: requestId,
                                  agentName: resolvedAgentName,
                                  delta
                                }),
                              onDelta: (delta: string) => {
                                if (firstTokenMs === null) {
                                  firstTokenMs = Date.now() - callStartMs;
                                }
                                if (!emittedWritingStep) {
                                  emittedWritingStep = true;
                                  this.onTurnActivity?.({
                                    kind: 'turn:step',
                                    conversationId,
                                    turnId: requestId,
                                    agentName: resolvedAgentName,
                                    step: 'Writing response...'
                                  });
                                }
                                if (delta) {
                                  this.onTurnActivity?.({
                                    kind: 'turn:delta',
                                    conversationId,
                                    turnId: requestId,
                                    agentName: resolvedAgentName,
                                    delta
                                  });
                                }
                              }
                            }
                          : {}),
                        ...(tools && tools.length > 0 ? { tools } : {})
                      }),
                {},
                turnController.signal
              );
              if (completionRes.success || turnController.signal.aborted) {
                resolvedProvider = target.upstreamProvider;
                resolvedModel = target.upstreamModel;
                break;
              }
              if (uIdx + 1 < upstreamTargets.length) {
                console.info(
                  `[admin-upstream-fallback] conv=${conversationId} from=${target.upstreamModel} to=${upstreamTargets[uIdx + 1].upstreamModel} reason=${completionRes.error}`
                );
              }
            }

            const totalCallMs = Date.now() - callStartMs;
            console.info(
              `[turn-timing] conv=${conversationId} provider=${resolvedProvider} model=${resolvedModel} resolveMs=${resolveMs} firstTokenMs=${firstTokenMs ?? -1} totalMs=${totalCallMs} ok=${completionRes.success}`
            );

            if (managedSettle) {
              managedSettle({
                success: completionRes.success,
                error: completionRes.error,
                usage: completionRes.usage,
                promptLength: targetSystemPrompt.length + JSON.stringify(targetMessages).length,
                contentLength: completionRes.content?.length || 0,
                ...(intent.clientIp ? { clientIp: intent.clientIp } : {})
              });
            }
            return completionRes;
          };

          let lastRes: Awaited<ReturnType<typeof executeWithGateway>> = {
            success: false,
            error: 'No AI gateway configured.'
          };
          let primaryByokErrorRes: Awaited<ReturnType<typeof executeWithGateway>> | null = null;
          const triedGatewayIds = new Set<string>();
          for (let idx = 0; idx < candidateChain.length; idx += 1) {
            const candidateGw = candidateChain[idx];
            if (candidateGw?.id) {
              triedGatewayIds.add(candidateGw.id);
            }
            const candidateModel = idx === 0 ? primaryModel : candidateGw!.model;
            lastRes = await executeWithGateway(candidateGw, candidateModel);
            if (lastRes.success || turnController.signal.aborted) {
              return lastRes;
            }
            if (idx === 0 && candidateGw && !isManagedGateway(candidateGw)) {
              primaryByokErrorRes = lastRes;
            }
            let nextGw = candidateChain[idx + 1];
            const managedForChain = getManagedProvider();
            const isUserManagedQuotaBlock =
              Boolean(candidateGw && nextGw && isManagedGateway(candidateGw) && isManagedGateway(nextGw)) &&
              Boolean(managedForChain?.isQuotaBlockError(lastRes.error || ''));
            const isUnavailableManagedModel =
              Boolean(candidateGw && isManagedGateway(candidateGw)) &&
              Boolean(managedForChain?.isUnavailableError(lastRes.error || ''));
            if (isUnavailableManagedModel && !nextGw) {
              const fallbackByok =
                gateways.find(
                  (g) =>
                    !triedGatewayIds.has(g.id) &&
                    !isManagedGateway(g) &&
                    g.model.trim().toLowerCase() === (targetModel || '').trim().toLowerCase()
                ) ||
                gateways.find(
                  (g) => !triedGatewayIds.has(g.id) && !isManagedGateway(g) && g.isDefault
                ) ||
                gateways.find(
                  (g) => !triedGatewayIds.has(g.id) && !isManagedGateway(g)
                );
              if (fallbackByok) {
                candidateChain.push(fallbackByok);
                nextGw = fallbackByok;
              }
            }
            if (
              nextGw &&
              ((!isUserManagedQuotaBlock && isQuotaOrRateLimitError(lastRes.error)) ||
                isUnavailableManagedModel)
            ) {
              const fromLabel = candidateGw?.name || candidateModel;
              const toLabel = nextGw.name || nextGw.model;
              console.info(
                `[turn-fallback] conv=${conversationId} from=${fromLabel} to=${toLabel} reason=${lastRes.error}`
              );
              this.onTurnActivity?.({
                kind: 'turn:step',
                conversationId,
                turnId: requestId,
                agentName: resolvedAgentName,
                step: isUnavailableManagedModel
                  ? `Switching to available model (${toLabel})...`
                  : `Quota reached on ${fromLabel}, switching to ${toLabel}...`
              });
              continue;
            }
            if (isUnavailableManagedModel && primaryByokErrorRes) {
              return primaryByokErrorRes;
            }
            return lastRes;
          }
          return lastRes;
        };

        const runStreamingCompletion = (
          targetModel: string,
          targetSystemPrompt: string,
          targetMessages: ChatMessage[],
          tools?: OpenAIToolDefinition[]
        ) => runCompletion(targetModel, targetSystemPrompt, targetMessages, tools, { stream: true });

        const attachedFileLines: string[] = [];
        const seenAttachmentPaths = new Set<string>();
        const collectAttachmentLine = (relPath?: string, label?: string) => {
          const cleanRel = (relPath || '').trim();
          if (!cleanRel || seenAttachmentPaths.has(cleanRel)) return;
          if (attachedFileLines.length >= 10) return;
          seenAttachmentPaths.add(cleanRel);
          const publicUrl = this.resolvePublicAttachmentUrl?.(cleanRel);
          const tag = isImageAttachment(cleanRel) ? '[Attached Image]' : '[Attached File]';
          attachedFileLines.push(
            publicUrl
              ? `- ${tag}${label ? ` (${label})` : ''}: path="${cleanRel}" | publicUrl="${publicUrl}"`
              : `- ${tag}${label ? ` (${label})` : ''}: path="${cleanRel}"`
          );
        };
        if (typeof intent.attachmentPath === 'string' && intent.attachmentPath.trim()) {
          collectAttachmentLine(intent.attachmentPath, 'current message');
        }
        if (Array.isArray(intent.attachments)) {
          for (const att of intent.attachments) {
            collectAttachmentLine(att.relativePath, 'current message');
          }
        }
        if (typeof intent.visionAttachmentPath === 'string' && intent.visionAttachmentPath.trim()) {
          collectAttachmentLine(intent.visionAttachmentPath, 'quoted/referenced image');
        }
        if (intent.replyTo) {
          if (typeof intent.replyTo.attachmentPath === 'string' && intent.replyTo.attachmentPath.trim()) {
            collectAttachmentLine(intent.replyTo.attachmentPath, 'replied-to message');
          } else if (typeof intent.replyTo.id === 'string' && intent.replyTo.id.trim()) {
            const quotedMsg = db.getMessageById(conversationId, intent.replyTo.id.trim());
            if (quotedMsg?.attachmentPath) {
              collectAttachmentLine(quotedMsg.attachmentPath, 'replied-to message');
            }
          }
        }
        const recentHistoryMsgs = db.getMessages(conversationId).slice(-20).reverse();
        for (const hm of recentHistoryMsgs) {
          if (hm.attachmentPath) {
            collectAttachmentLine(hm.attachmentPath, 'recent chat');
          }
        }
        const attachedFilesBlock =
          attachedFileLines.length > 0
            ? [
                '=== ATTACHED CHAT FILES ===',
                ...attachedFileLines,
                'Always use any `publicUrl` listed above (or call `list_chat_attachments` to inspect uploaded chat/workspace files) when external tools (such as Visualin or MCP tools) require a public HTTP file or media URL. Do not claim that chat attachments lack a public URL.'
              ].join('\n')
            : '';

        if (conversationType === 'channel' && existingChannel) {
          const allChannelMembers = (existingChannel.agentIds || [])
            .map((id) => db.getAgentById(id))
            .filter((a): a is Agent => Boolean(a));
          const members =
            allChannelMembers.length > 0
              ? allChannelMembers
              : targetAgent
              ? [targetAgent]
              : [];
          const leadAgent = existingChannel.leaderAgentId
            ? db.getAgentById(existingChannel.leaderAgentId) || targetAgent
            : targetAgent;

          const buildMemberExtras = (channelMembers: Agent[]) =>
            Object.fromEntries(
              channelMembers.map((m) => {
                const enabledSkills = discoverAgentSkills(m.id, this.dataDir)
                  .filter((s) => s.enabled)
                  .map((s) => s.name);
                const mdSummary = loadAgentInstructionsMarkdown(m.id, this.dataDir)
                  ?.replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 200);
                return [
                  m.id,
                  {
                    skills: enabledSkills,
                    tools: m.allowedTools,
                    summary: mdSummary
                  }
                ];
              })
            );

          const channelMemberExtras = buildMemberExtras(members);

          const routed = await routeChannelMessageOwners({
            text: rawContent,
            channel: existingChannel,
            members,
            leadAgent,
            memberExtras: channelMemberExtras,
            runLeadRouter:
              members.length > 1
                ? async (routerPrompt) => {
                    const leadModel = leadAgent?.model || model;
                    const res = await runCompletion(
                      leadModel,
                      'You are a channel routing coordinator. Reply with JSON only.',
                      [{ role: 'user', content: routerPrompt }]
                    );
                    return res.success && res.content ? res.content : '';
                  }
                : undefined
          });

          const owners = routed.owners.length > 0 ? routed.owners : targetAgent ? [targetAgent] : [];
          const fullChannelHistory = db.getMessages(conversationId);
          const channelPacket =
            Array.isArray(intent.contextMessages) && intent.contextMessages.length > 0
              ? null
              : buildChannelContextPacket({
                  assignment: rawContent,
                  summary: this.summaryStore.get(conversationId),
                  messages: fullChannelHistory
                });
          const channelPromptText = channelPacket
            ? [channelPacket.promptText, documentContextBlock, urlContextBlock]
                .filter((part) => Boolean(part && part.trim()))
                .join('\n\n')
            : '';
          const channelTurnMessages: ChatMessage[] = channelPacket
            ? [
                {
                  role: 'user',
                  content: imageUrl
                    ? [
                        { type: 'text', text: channelPromptText.trim() || '[Attached image]' },
                        { type: 'image_url', image_url: { url: imageUrl } }
                      ]
                    : channelPromptText
                }
              ]
            : chatMessages;

          const channelMarkdown = loadChannelInstructionsMarkdown(existingChannel.id, this.dataDir);
          let lastMessage: Message | undefined;
          let lastError: string | undefined;

          const executeChannelOwner = async (owner: Agent): Promise<void> => {
            if (this.mailbox.isTurnActive(owner.id, activeTurnKey)) {
              this.mailbox.enqueue({
                fromAgentId: conversationId,
                toAgentId: owner.id,
                conversationId: activeTurnKey,
                content: rawContent,
                expectsReply: true,
                clientMessageId: userMessage.id
              });
              this.trackQueuedMessage(activeTurnKey, {
                messageId: userMessage.id,
                targetAgentId: owner.id,
                targetAgentName: owner.name,
                conversationId,
                conversationType: 'channel',
                content: rawContent,
                senderId: userMessage.senderId
              });
              this.onWorkspaceChanged?.('turn:queued');
              return;
            }
            this.mailbox.setActiveTurn(owner.id, true, activeTurnKey);
            resolvedAgentName = owner.name;
            this.onTurnActivity?.({
              kind: 'turn:start',
              conversationId,
              turnId: requestId,
              agentId: owner.id,
              agentName: owner.name
            });
            this.onTurnActivity?.({
              kind: 'turn:step',
              conversationId,
              turnId: requestId,
              agentId: owner.id,
              agentName: owner.name,
              step: 'Reading instructions...'
            });
            const ownerModel = owner.model || model;
            const ownerBasePrompt = owner.systemPrompt || intent.systemPrompt || undefined;
            const ownerExplicitSkills = extractExplicitSkillTriggers(
              rawContent,
              discoverAgentSkills(owner.id, this.dataDir)
            ).map((s) => s.name);
            const squadPromptBlock = buildChannelSquadPromptBlock(
              existingChannel,
              members,
              owner,
              leadAgent,
              channelMemberExtras
            );
            const combinedBasePrompt = [ownerBasePrompt, squadPromptBlock]
              .filter(Boolean)
              .join('\n\n');
            const ownerSystemPrompt = [
              composeTurnSystemPrompt({
                agentName: owner.name,
                baseSystemPrompt: combinedBasePrompt || undefined,
                agentMarkdown: loadAgentInstructionsMarkdown(owner.id, this.dataDir),
                channelMarkdown,
                memoryBlock: this.buildCombinedMemoryBlock(memoryStore, owner.id),
                skillsBlock: loadAgentSkillsMarkdown(owner.id, this.dataDir, {
                  explicitSkillNames: ownerExplicitSkills
                })
              }),
              attachedFilesBlock
            ]
              .filter(Boolean)
              .join('\n\n');

            const ownerTraceRecorder = new TurnTraceRecorder({
              turnId: requestId,
              conversationId,
              agentId: owner.id,
              model: ownerModel,
              persist: (trace) => db.recordTurnTrace(trace)
            });

            const rootCollabTask = this.channelCoordinator.createRootTask(
              requestId,
              conversationId,
              owner.id,
              rawContent
            );

            const runDelegatedSpecialist = async (
              targetMember: Agent,
              instruction: string,
              mode: 'assign' | 'transfer'
            ): Promise<{ success: boolean; output: string }> => {
              this.onTurnActivity?.({
                kind: 'assign',
                conversationId,
                turnId: requestId,
                targetAgentId: targetMember.id,
                targetAgentName: targetMember.name,
                status: 'working',
                preview: instruction.slice(0, 140)
              });
              const childModel = targetMember.model || model;
              const childExplicitSkills = extractExplicitSkillTriggers(
                instruction,
                discoverAgentSkills(targetMember.id, this.dataDir)
              ).map((s) => s.name);
              const childPrompt = [
                composeTurnSystemPrompt({
                  agentName: targetMember.name,
                  baseSystemPrompt: targetMember.systemPrompt || undefined,
                  agentMarkdown: loadAgentInstructionsMarkdown(targetMember.id, this.dataDir),
                  channelMarkdown,
                  memoryBlock: this.buildCombinedMemoryBlock(memoryStore, targetMember.id),
                  skillsBlock: loadAgentSkillsMarkdown(targetMember.id, this.dataDir, {
                    explicitSkillNames: childExplicitSkills
                  })
                }),
                attachedFilesBlock
              ]
                .filter(Boolean)
                .join('\n\n');
              const delegationHeader =
                mode === 'transfer'
                  ? `[Transferred by @${owner.name}]: ${instruction}`
                  : `[Assigned by @${owner.name}]: ${instruction}`;
              const childRes = await runAgentToolLoop({
                model: childModel,
                systemPrompt: childPrompt,
                messages: [
                  {
                    role: 'user',
                    content: imageUrl
                      ? [
                          { type: 'text', text: delegationHeader },
                          { type: 'image_url', image_url: { url: imageUrl } }
                        ]
                      : delegationHeader
                  }
                ],
                conversationId,
                ideBridgeHub: this.getIdeBridgeHub?.(),
                ideWorkspaceId: this.getActiveWorkspaceId?.() || 'default',
                preferredIdeDeviceId: intent.ideDeviceId,
                conversationType: 'channel',
                runCompletion: runStreamingCompletion,
                vault,
                memoryStore,
                agentId: targetMember.id,
                turnId: requestId,
                actorRole: intent.actorRole,
                onBrowserEvent: this.onBrowserEvent,
          onWorkspaceChanged: this.onWorkspaceChanged,
                onSaveArtifact: (art) =>
                  artifactStore.saveArtifact({
                    conversationId,
                    agentId: targetMember.id,
                    title: art.title,
                    fileName: art.fileName,
                    content: art.content,
                    mimeType: art.mimeType
                  }),
                onReadArtifact: (artifactId) => artifactStore.readArtifactContent(artifactId),
                dataRoot: this.dataDir,
                workspaceRoot: workspaceSandboxRoot,
                allowedTools: targetMember.allowedTools,
                deniedTools: targetMember.deniedTools,
                enableWorkspaceFiles: intent.enableWorkspaceFiles !== false,
                enableArtifacts: intent.enableArtifacts !== false,
          resolvePublicAttachmentUrl: this.resolvePublicAttachmentUrl,
                mcpManager: this.getMcpManager?.(),
                connectorManager: this.getConnectorManager?.(),
                signal: turnController.signal,
                onAskUserQuestion: createAskUserQuestionHandler(conversationId),
                onRequestApproval: this.onRequestApproval
                  ? (req) =>
                      this.onRequestApproval!({
                        ...req,
                        conversationId,
                        turnId: requestId,
                        signal: turnController.signal
                      })
                  : undefined,
                ...stepHooks
              });
              db.recordUsage({
                conversationId,
                agentId: targetMember.id,
                model: childModel,
                provider,
                gatewayId: activeGateway?.id,
                inputTokens: childRes.usage?.inputTokens,
                outputTokens: childRes.usage?.outputTokens,
                totalTokens: childRes.usage?.totalTokens,
                costUsd: childRes.usage?.costUsd
              });
              const rawChildOut =
                childRes.success && childRes.content
                  ? childRes.content
                  : childRes.error || 'No output.';
              if (childRes.success && childRes.content) {
                const sanitizedChild = sanitizeAssistantReplyText(childRes.content, targetMember.name);
                const redactedChild = vault.redactSecrets(sanitizedChild || childRes.content);
                db.addMessage(
                  conversationId,
                  redactedChild,
                  'agent',
                  targetMember.name,
                  targetMember.id,
                  undefined,
                  requestId,
                  childRes.savedAttachments[0]?.relativePath,
                  undefined,
                  childRes.interactiveQuestion
                );
                this.onWorkspaceChanged?.('channel:assign');
              }
              this.onTurnActivity?.({
                kind: 'assign',
                conversationId,
                turnId: requestId,
                targetAgentId: targetMember.id,
                targetAgentName: targetMember.name,
                status: childRes.success ? 'replied' : 'failed',
                preview: rawChildOut.slice(0, 140)
              });
              return { success: childRes.success, output: rawChildOut };
            };

            let ownerCompletion;
            try {
              ownerCompletion = await runAgentToolLoop({
                model: ownerModel,
                systemPrompt: ownerSystemPrompt,
                messages: channelTurnMessages,
                conversationId,
                conversationType: 'channel',
                runCompletion: runStreamingCompletion,
                vault,
                memoryStore,
                agentId: owner.id,
                turnId: requestId,
                actorRole: intent.actorRole,
                availableAgents: db.getAllAgents().map((a) => ({ id: a.id, name: a.name })),
                ownerUserId: this.getActiveOwnerUserId?.(),
                ideBridgeHub: this.getIdeBridgeHub?.(),
                ideWorkspaceId: this.getActiveWorkspaceId?.() || 'default',
                preferredIdeDeviceId: intent.ideDeviceId,
                onBrowserEvent: this.onBrowserEvent,
          onWorkspaceChanged: this.onWorkspaceChanged,
                onToolStep: (step, meta) => {
                  ownerTraceRecorder.recordToolCall({ name: meta?.toolName, label: step });
                  this.onTurnActivity?.({
                    kind: 'turn:step',
                    conversationId,
                    turnId: requestId,
                    agentName: owner.name,
                    step
                  });
                },
                onChannelAssign: async (targetName, instruction) => {
                  const targetMember = members.find(
                    (m) => m.name.trim().toLowerCase() === targetName.replace(/^@/, '').trim().toLowerCase()
                  );
                  if (!targetMember) return `Member "${targetName}" not found in channel.`;
                  if (targetMember.id === owner.id) {
                    return `Cannot assign a task to yourself (${owner.name}). Choose a specialist teammate.`;
                  }
                  const assigned = this.channelCoordinator.assignChildTask(
                    rootCollabTask.id,
                    targetMember.id,
                    instruction
                  );
                  if (!assigned.accepted || !assigned.task) {
                    return `Assignment rejected (${assigned.reason || 'limit'}).`;
                  }
                  const delegated = await runDelegatedSpecialist(targetMember, instruction, 'assign');
                  this.channelCoordinator.completeTask(assigned.task.id, delegated.output);
                  return delegated.output;
                },
                onChannelReply: async (targetName, message) => {
                  const targetMember = members.find(
                    (m) => m.name.trim().toLowerCase() === targetName.replace(/^@/, '').trim().toLowerCase()
                  );
                  if (!targetMember) return `Member "${targetName}" not found in channel.`;
                  const replyRes = await this.channelCoordinator.replyToMember({
                    rootRequestId: requestId,
                    callerTaskId: rootCollabTask.id,
                    targetAgentId: targetMember.id,
                    replyToMessageId: userMessage.id,
                    text: message,
                    postReply: async (payload) => {
                      db.addMessage(payload.channelId, payload.text, 'agent', owner.name, owner.id);
                      this.onWorkspaceChanged?.('channel:reply');
                    }
                  });
                  return replyRes.accepted ? `Replied to @${targetMember.name}.` : `Reply rejected (${replyRes.reason}).`;
                },
                onChannelTransfer: async (targetName, reason) => {
                  const targetMember = members.find(
                    (m) => m.name.trim().toLowerCase() === targetName.replace(/^@/, '').trim().toLowerCase()
                  );
                  if (!targetMember) return `Member "${targetName}" not found in channel.`;
                  if (targetMember.id === owner.id) {
                    return `Cannot transfer a task to yourself (${owner.name}). Choose a specialist teammate.`;
                  }
                  const transferRes = this.channelCoordinator.transferTask(rootCollabTask.id, targetMember.id);
                  if (!transferRes.accepted) {
                    return `Transfer rejected (${transferRes.reason}).`;
                  }
                  const transferInstruction = reason
                    ? `${reason}\n\nOriginal request:\n${rawContent}`
                    : rawContent;
                  const delegated = await runDelegatedSpecialist(
                    targetMember,
                    transferInstruction,
                    'transfer'
                  );
                  return `Transferred task to @${targetMember.name}. Specialist result:\n${delegated.output}`;
                },
                ...stepHooks,
                onSaveArtifact: (art) =>
                  artifactStore.saveArtifact({
                    conversationId,
                    agentId: owner.id,
                    title: art.title,
                    fileName: art.fileName,
                    content: art.content,
                    mimeType: art.mimeType
                  }),
                onReadArtifact: (artifactId) => artifactStore.readArtifactContent(artifactId),
                dataRoot: this.dataDir,
                workspaceRoot: workspaceSandboxRoot,
                allowedTools: intent.allowedTools ?? owner.allowedTools,
                deniedTools: intent.deniedTools ?? owner.deniedTools,
                enableWorkspaceFiles: intent.enableWorkspaceFiles !== false,
                enableArtifacts: intent.enableArtifacts !== false,
          resolvePublicAttachmentUrl: this.resolvePublicAttachmentUrl,
                mcpManager: this.getMcpManager?.(),
                connectorManager: this.getConnectorManager?.(),
                signal: turnController.signal,
                onAskUserQuestion: createAskUserQuestionHandler(conversationId),
                onRequestApproval: this.onRequestApproval
                  ? (req) =>
                      this.onRequestApproval!({
                        ...req,
                        conversationId,
                        turnId: requestId,
                        signal: turnController.signal
                      })
                  : undefined
              });
            } finally {
              this.mailbox.setActiveTurn(owner.id, false, activeTurnKey);
              const queued = this.mailbox.drainQueued(owner.id, activeTurnKey);
              this.clearQueuedMessagesForAgent(activeTurnKey, owner.id);
              if (queued.length > 0) {
                this.onWorkspaceChanged?.('turn:dequeued');
                const combinedPrompt = queued.map((m) => m.content).join('\n\n');
                void this.executeTurn({
                  conversationId,
                  conversationType: 'channel',
                  content: combinedPrompt,
                  senderId: queued[0]?.fromAgentId,
                  model: ownerModel,
                  skipUserMessagePersist: true,
                  enableWorkspaceFiles: intent.enableWorkspaceFiles,
                  enableArtifacts: intent.enableArtifacts,
                  allowedTools: intent.allowedTools ?? owner.allowedTools,
                  deniedTools: intent.deniedTools ?? owner.deniedTools,
                  ...(intent.clientIp ? { clientIp: intent.clientIp } : {})
                }).catch(() => {});
              }
            }

            ownerTraceRecorder.finish(
              ownerCompletion.success ? 'success' : 'error',
              ownerCompletion.success ? undefined : ownerCompletion.error
            );
            db.recordUsage({
              conversationId,
              agentId: owner.id,
              model: ownerModel,
              provider,
              gatewayId: activeGateway?.id,
              inputTokens: ownerCompletion.usage?.inputTokens,
              outputTokens: ownerCompletion.usage?.outputTokens,
              totalTokens: ownerCompletion.usage?.totalTokens,
              costUsd: ownerCompletion.usage?.costUsd
            });

            if (ownerCompletion.success && ownerCompletion.transferredToAgent) {
              // Specialist already posted its own reply directly in the channel.
            } else if (ownerCompletion.success && ownerCompletion.content) {
              const recoveredOwnerXml = !ownerCompletion.interactiveQuestion
                ? extractLeakedAskUserQuestionXml(ownerCompletion.content)
                : undefined;
              const resolvedOwnerQuestion =
                ownerCompletion.interactiveQuestion || recoveredOwnerXml?.question;
              if (!ownerCompletion.interactiveQuestion && recoveredOwnerXml?.question) {
                createAskUserQuestionHandler(conversationId)(recoveredOwnerXml.question);
              }
              const sanitized = sanitizeAssistantReplyText(ownerCompletion.content, owner.name);
              const cleanReply =
                stripSendToChannelDirectives(stripAskAgentDirectives(sanitized)) || sanitized;
              const redacted = vault.redactSecrets(cleanReply);
              const ownerAttachmentPath = ownerCompletion.savedAttachments[0]?.relativePath;
              lastMessage = db.addMessage(
                conversationId,
                redacted,
                'agent',
                owner.name,
                owner.id,
                undefined,
                requestId,
                ownerAttachmentPath,
                undefined,
                resolvedOwnerQuestion
              );
              this.onWorkspaceChanged?.('channel:reply');

              const recentForReview = db
                .getMessages(conversationId)
                .slice(-20)
                .map((m) => ({ senderName: m.senderName, content: m.content }));
              void this.getOrCreateMemoryReviewScheduler(db, memoryStore, ownerModel, runCompletion)
                .recordTurn({
                  agentId: owner.id,
                  conversationId,
                  recentMessages: recentForReview,
                  turnId: requestId,
                  memoryStore,
                  dataRoot: this.dataDir
                })
                .catch(() => {});
            } else {
              lastError = ownerCompletion.error || 'Unable to connect to AI Gateway.';
            }
          };

          for (let i = 0; i < owners.length; i += CHANNEL_PARALLEL_LIMIT) {
            const batch = owners.slice(i, i + CHANNEL_PARALLEL_LIMIT);
            await Promise.all(batch.map((owner) => executeChannelOwner(owner)));
          }

          if (lastMessage && this.summaryStore.shouldRefresh(conversationId, fullChannelHistory.length + 1)) {
            const leadModel = leadAgent?.model || model;
            const recentSnippet = fullChannelHistory
              .slice(-16)
              .map((m) => `[${m.senderName}]: ${m.content.slice(0, 400)}`)
              .join('\n');
            void runCompletion(
              leadModel,
              'Summarize the channel discussion concisely in bullet points for future agent context.',
              [{ role: 'user', content: recentSnippet }]
            )
              .then((sumRes) => {
                if (sumRes.success && sumRes.content) {
                  this.summaryStore.set(conversationId, sumRes.content, fullChannelHistory.length + 1);
                }
              })
              .catch(() => {
                // Background summary refresh is best-effort
              });
          }

          if (lastMessage) {
            return {
              success: true,
              userMessage,
              agentMessage: lastMessage
            };
          }

          if (isCancelledTurnError(lastError, turnController.signal.aborted)) {
            const cancelledMsg = db.addMessage(
              conversationId,
              '⚠️ Request cancelled.',
              'agent',
              agentName,
              agentId,
              undefined,
              requestId
            );
            return {
              success: false,
              userMessage,
              agentMessage: cancelledMsg,
              error: 'Request cancelled.',
              errorCode: 'CANCELLED'
            };
          }

          const sanitizedErr = handleGatewayFailure({
            rawError: lastError || 'Unable to connect to AI Gateway.',
            source: 'turn_channel',
            provider,
            model,
            userId: this.getActiveOwnerUserId?.() || intent.senderId || 'owner-local',
            conversationId,
            dataRoot: this.dataDir,
            redact: (text) => vault.redactSecrets(text)
          });
          const errMsg = db.addMessage(
            conversationId,
            `⚠️ ${sanitizedErr.userMessage}`,
            'agent',
            agentName,
            agentId,
            undefined,
            requestId
          );
          return {
            success: false,
            userMessage,
            agentMessage: errMsg,
            error: sanitizedErr.userMessage,
            errorCode: 'GATEWAY_ERROR'
          };
        }

        const dispatchChannelHandoff = async (
          targetChannel: import('@employee-agents/contracts/types').Channel,
          brief: string,
          explicitRecipients?: Agent[]
        ) => {
          if (!targetAgent) {
            return { accepted: false, reason: 'source_agent_missing' };
          }
          const targetMembers = (targetChannel.agentIds || [])
            .map((id) => db.getAgentById(id))
            .filter((a): a is Agent => Boolean(a));
          const targetLead = targetChannel.leaderAgentId
            ? db.getAgentById(targetChannel.leaderAgentId)
            : targetMembers[0] || null;
          const targetMemberExtras = Object.fromEntries(
            targetMembers.map((m) => {
              const enabledSkills = discoverAgentSkills(m.id, this.dataDir)
                .filter((s) => s.enabled)
                .map((s) => s.name);
              const mdSummary = loadAgentInstructionsMarkdown(m.id, this.dataDir)
                ?.replace(/\s+/g, ' ')
                .trim()
                .slice(0, 200);
              return [
                m.id,
                {
                  skills: enabledSkills,
                  tools: m.allowedTools,
                  summary: mdSummary
                }
              ];
            })
          );

          return executeSendToChannelHandoff({
            sourceConversationType: conversationType,
            sourceAgent: targetAgent,
            targetChannel,
            brief,
            explicitRecipients,
            members: targetMembers,
            leadAgent: targetLead,
            memberExtras: targetMemberExtras,
            runLeadRouter:
              targetMembers.length > 1
                ? async (routerPrompt) => {
                    const leadModel = targetLead?.model || model;
                    const res = await runCompletion(
                      leadModel,
                      'You are a channel routing coordinator. Reply with JSON only.',
                      [{ role: 'user', content: routerPrompt }]
                    );
                    return res.success && res.content ? res.content : '';
                  }
                : undefined,
            postMessage: async (msg) => {
              db.addMessage(msg.channelId, msg.content, 'agent', msg.senderName, msg.senderId);
              this.onWorkspaceChanged?.('channel:handoff');
            },
            dispatchOwners: async (owners, handoffContent) => {
              const targetChanMarkdown = loadChannelInstructionsMarkdown(targetChannel.id, this.dataDir);
              const targetWorkspaceRoot = join(this.dataDir, 'state', 'channels', targetChannel.id, 'workspace');
              mkdirSync(targetWorkspaceRoot, { recursive: true });
              for (const owner of owners) {
                const ownerModel = owner.model || model;
                const handoffSquadBlock = buildChannelSquadPromptBlock(
                  targetChannel,
                  targetMembers,
                  owner,
                  targetLead,
                  targetMemberExtras
                );
                const ownerPrompt = composeTurnSystemPrompt({
                  agentName: owner.name,
                  baseSystemPrompt: [owner.systemPrompt, handoffSquadBlock].filter(Boolean).join('\n\n') || undefined,
                  agentMarkdown: loadAgentInstructionsMarkdown(owner.id, this.dataDir),
                  channelMarkdown: targetChanMarkdown,
                  memoryBlock: this.buildCombinedMemoryBlock(memoryStore, owner.id),
                  skillsBlock: loadAgentSkillsMarkdown(owner.id, this.dataDir)
                });
                const handoffTrace = new TurnTraceRecorder({
                  turnId: requestId,
                  conversationId: targetChannel.id,
                  agentId: owner.id,
                  model: ownerModel,
                  persist: (trace) => db.recordTurnTrace(trace)
                });
                const handoffCollabTask = this.channelCoordinator.createRootTask(
                  requestId,
                  targetChannel.id,
                  owner.id,
                  handoffContent
                );
                const runHandoffSpecialist = async (
                  specialist: Agent,
                  instruction: string,
                  mode: 'assign' | 'transfer'
                ): Promise<{ success: boolean; output: string }> => {
                  this.onTurnActivity?.({
                    kind: 'assign',
                    conversationId: targetChannel.id,
                    turnId: requestId,
                    targetAgentId: specialist.id,
                    targetAgentName: specialist.name,
                    status: 'working',
                    preview: instruction.slice(0, 140)
                  });
                  const specModel = specialist.model || model;
                  const specPrompt = composeTurnSystemPrompt({
                    agentName: specialist.name,
                    baseSystemPrompt: specialist.systemPrompt || undefined,
                    agentMarkdown: loadAgentInstructionsMarkdown(specialist.id, this.dataDir),
                    channelMarkdown: targetChanMarkdown,
                    memoryBlock: this.buildCombinedMemoryBlock(memoryStore, specialist.id),
                    skillsBlock: loadAgentSkillsMarkdown(specialist.id, this.dataDir)
                  });
                  const header =
                    mode === 'transfer'
                      ? `[Transferred by @${owner.name}]: ${instruction}`
                      : `[Assigned by @${owner.name}]: ${instruction}`;
                  const specRes = await runAgentToolLoop({
                    model: specModel,
                    systemPrompt: specPrompt,
                    messages: [{ role: 'user', content: header }],
                    conversationId: targetChannel.id,
                    conversationType: 'channel',
                    runCompletion: runStreamingCompletion,
                    vault,
                    memoryStore,
                    agentId: specialist.id,
                    turnId: requestId,
                    actorRole: intent.actorRole,
                    onBrowserEvent: this.onBrowserEvent,
          onWorkspaceChanged: this.onWorkspaceChanged,
                    onSaveArtifact: (art) =>
                      artifactStore.saveArtifact({
                        conversationId: targetChannel.id,
                        agentId: specialist.id,
                        title: art.title,
                        fileName: art.fileName,
                        content: art.content,
                        mimeType: art.mimeType
                      }),
                    onReadArtifact: (artifactId) => artifactStore.readArtifactContent(artifactId),
                    dataRoot: this.dataDir,
                    workspaceRoot: targetWorkspaceRoot,
                    allowedTools: specialist.allowedTools,
                    deniedTools: specialist.deniedTools,
                    enableWorkspaceFiles: intent.enableWorkspaceFiles !== false,
                    enableArtifacts: intent.enableArtifacts !== false,
          resolvePublicAttachmentUrl: this.resolvePublicAttachmentUrl,
                    mcpManager: this.getMcpManager?.(),
                    connectorManager: this.getConnectorManager?.(),
                    ideBridgeHub: this.getIdeBridgeHub?.(),
                    ideWorkspaceId: this.getActiveWorkspaceId?.() || 'default',
                preferredIdeDeviceId: intent.ideDeviceId,
                    signal: turnController.signal,
                    onAskUserQuestion: createAskUserQuestionHandler(targetChannel.id),
                    onRequestApproval: this.onRequestApproval
                      ? (req) =>
                          this.onRequestApproval!({
                            ...req,
                            conversationId: targetChannel.id,
                            turnId: requestId,
                            signal: turnController.signal
                          })
                      : undefined,
                    ...stepHooks
                  });
                  db.recordUsage({
                    conversationId: targetChannel.id,
                    agentId: specialist.id,
                    model: specModel,
                    provider,
                    gatewayId: activeGateway?.id,
                    inputTokens: specRes.usage?.inputTokens,
                    outputTokens: specRes.usage?.outputTokens,
                    totalTokens: specRes.usage?.totalTokens,
                    costUsd: specRes.usage?.costUsd
                  });
                  const rawSpecOut =
                    specRes.success && specRes.content ? specRes.content : specRes.error || 'No output.';
                  if (specRes.success && specRes.content) {
                    const sanitizedSpec = sanitizeAssistantReplyText(specRes.content, specialist.name);
                    const redactedSpec = vault.redactSecrets(sanitizedSpec || specRes.content);
                    db.addMessage(
                      targetChannel.id,
                      redactedSpec,
                      'agent',
                      specialist.name,
                      specialist.id,
                      undefined,
                      requestId,
                      specRes.savedAttachments[0]?.relativePath,
                      undefined,
                      specRes.interactiveQuestion
                    );
                    this.onWorkspaceChanged?.('channel:assign');
                  }
                  this.onTurnActivity?.({
                    kind: 'assign',
                    conversationId: targetChannel.id,
                    turnId: requestId,
                    targetAgentId: specialist.id,
                    targetAgentName: specialist.name,
                    status: specRes.success ? 'replied' : 'failed',
                    preview: rawSpecOut.slice(0, 140)
                  });
                  return { success: specRes.success, output: rawSpecOut };
                };
                const ownerRes = await runAgentToolLoop({
                  model: ownerModel,
                  systemPrompt: ownerPrompt,
                  messages: [{ role: 'user', content: handoffContent }],
                  conversationId: targetChannel.id,
                  conversationType: 'channel',
                  runCompletion: runStreamingCompletion,
                  vault,
                  memoryStore,
                  agentId: owner.id,
                  turnId: requestId,
                  actorRole: intent.actorRole,
                  ideBridgeHub: this.getIdeBridgeHub?.(),
                  ideWorkspaceId: this.getActiveWorkspaceId?.() || 'default',
                preferredIdeDeviceId: intent.ideDeviceId,
                  onBrowserEvent: this.onBrowserEvent,
          onWorkspaceChanged: this.onWorkspaceChanged,
                  onToolStep: (step, meta) => {
                    handoffTrace.recordToolCall({ name: meta?.toolName, label: step });
                    this.onTurnActivity?.({
                      kind: 'turn:step',
                      conversationId: targetChannel.id,
                      turnId: requestId,
                      agentName: owner.name,
                      step
                    });
                  },
                  onChannelAssign: async (targetName, instruction) => {
                    const member = targetMembers.find(
                      (m) => m.name.trim().toLowerCase() === targetName.replace(/^@/, '').trim().toLowerCase()
                    );
                    if (!member) return `Member "${targetName}" not found in channel.`;
                    if (member.id === owner.id) {
                      return `Cannot assign a task to yourself (${owner.name}). Choose a specialist teammate.`;
                    }
                    const assigned = this.channelCoordinator.assignChildTask(
                      handoffCollabTask.id,
                      member.id,
                      instruction
                    );
                    if (!assigned.accepted || !assigned.task) {
                      return `Assignment rejected (${assigned.reason || 'limit'}).`;
                    }
                    const delegated = await runHandoffSpecialist(member, instruction, 'assign');
                    this.channelCoordinator.completeTask(assigned.task.id, delegated.output);
                    return delegated.output;
                  },
                  onChannelReply: async (targetName, message) => {
                    const member = targetMembers.find(
                      (m) => m.name.trim().toLowerCase() === targetName.replace(/^@/, '').trim().toLowerCase()
                    );
                    if (!member) return `Member "${targetName}" not found in channel.`;
                    const replyRes = await this.channelCoordinator.replyToMember({
                      rootRequestId: requestId,
                      callerTaskId: handoffCollabTask.id,
                      targetAgentId: member.id,
                      replyToMessageId: userMessage.id,
                      text: message,
                      postReply: async (payload) => {
                        db.addMessage(payload.channelId, payload.text, 'agent', owner.name, owner.id);
                        this.onWorkspaceChanged?.('channel:reply');
                      }
                    });
                    return replyRes.accepted ? `Replied to @${member.name}.` : `Reply rejected (${replyRes.reason}).`;
                  },
                  onChannelTransfer: async (targetName, reason) => {
                    const member = targetMembers.find(
                      (m) => m.name.trim().toLowerCase() === targetName.replace(/^@/, '').trim().toLowerCase()
                    );
                    if (!member) return `Member "${targetName}" not found in channel.`;
                    if (member.id === owner.id) {
                      return `Cannot transfer a task to yourself (${owner.name}). Choose a specialist teammate.`;
                    }
                    const transferRes = this.channelCoordinator.transferTask(handoffCollabTask.id, member.id);
                    if (!transferRes.accepted) {
                      return `Transfer rejected (${transferRes.reason}).`;
                    }
                    const transferInstruction = reason
                      ? `${reason}\n\nOriginal request:\n${handoffContent}`
                      : handoffContent;
                    const delegated = await runHandoffSpecialist(member, transferInstruction, 'transfer');
                    return `Transferred task to @${member.name}. Specialist result:\n${delegated.output}`;
                  },
                  onSaveArtifact: (art) =>
                    artifactStore.saveArtifact({
                      conversationId: targetChannel.id,
                      agentId: owner.id,
                      title: art.title,
                      fileName: art.fileName,
                      content: art.content,
                      mimeType: art.mimeType
                    }),
                  onReadArtifact: (artifactId) => artifactStore.readArtifactContent(artifactId),
                  dataRoot: this.dataDir,
                  workspaceRoot: targetWorkspaceRoot,
                  allowedTools: owner.allowedTools,
                  deniedTools: owner.deniedTools,
                  enableWorkspaceFiles: intent.enableWorkspaceFiles !== false,
                  enableArtifacts: intent.enableArtifacts !== false,
          resolvePublicAttachmentUrl: this.resolvePublicAttachmentUrl,
                  mcpManager: this.getMcpManager?.(),
                  connectorManager: this.getConnectorManager?.(),
                  signal: turnController.signal,
                  onAskUserQuestion: createAskUserQuestionHandler(targetChannel.id),
                  onRequestApproval: this.onRequestApproval
                    ? (req) =>
                        this.onRequestApproval!({
                          ...req,
                          conversationId: targetChannel.id,
                          turnId: requestId,
                          signal: turnController.signal
                        })
                    : undefined,
                  ...stepHooks
                });
                handoffTrace.finish(
                  ownerRes.success ? 'success' : 'error',
                  ownerRes.success ? undefined : ownerRes.error
                );
                db.recordUsage({
                  conversationId: targetChannel.id,
                  agentId: owner.id,
                  model: ownerModel,
                  provider,
                  gatewayId: activeGateway?.id,
                  inputTokens: ownerRes.usage?.inputTokens,
                  outputTokens: ownerRes.usage?.outputTokens,
                  totalTokens: ownerRes.usage?.totalTokens,
                  costUsd: ownerRes.usage?.costUsd
                });
                if (ownerRes.success && ownerRes.transferredToAgent) {
                  // Specialist already posted its reply directly in the channel.
                } else if (ownerRes.success && ownerRes.content) {
                  const sanitized = sanitizeAssistantReplyText(ownerRes.content, owner.name);
                  const clean =
                    stripSendToChannelDirectives(stripAskAgentDirectives(sanitized)) || sanitized;
                  db.addMessage(
                    targetChannel.id,
                    vault.redactSecrets(clean),
                    'agent',
                    owner.name,
                    owner.id,
                    undefined,
                    requestId,
                    ownerRes.savedAttachments[0]?.relativePath,
                    undefined,
                    ownerRes.interactiveQuestion
                  );
                  this.onWorkspaceChanged?.('channel:reply');
                }
              }
            }
          });
        };

        const traceRecorder = new TurnTraceRecorder({
          turnId: requestId,
          conversationId,
          agentId,
          model,
          persist: (trace) => db.recordTurnTrace(trace)
        });

        const interruptedCheckpoint = getInterruptedTurnCheckpoint(db, conversationId);
        const effectiveSystemPrompt = [
          finalSystemPrompt,
          attachedFilesBlock,
          interruptedCheckpoint ? buildInterruptedCheckpointPromptBlock(interruptedCheckpoint) : ''
        ]
          .filter(Boolean)
          .join('\n\n');

        const toolResult = await runAgentToolLoop({
          model,
          systemPrompt: effectiveSystemPrompt,
          messages: chatMessages,
          conversationId,
          conversationType,
          runCompletion: runStreamingCompletion,
          vault,
          memoryStore,
          db,
          agentId,
          turnId: requestId,
          availableAgents: db.getAllAgents().map((a) => ({ id: a.id, name: a.name })),
          ownerUserId: this.getActiveOwnerUserId?.(),
          actorRole: intent.actorRole,
          ideBridgeHub: this.getIdeBridgeHub?.(),
          ideWorkspaceId: this.getActiveWorkspaceId?.() || 'default',
          preferredIdeDeviceId: intent.ideDeviceId,
          onBrowserEvent: this.onBrowserEvent,
          onWorkspaceChanged: this.onWorkspaceChanged,
          onCheckpointStep: (checkpointStep) => {
            saveTurnCheckpoint(db, conversationId, {
              originalPrompt: rawContent,
              step: {
                toolName: checkpointStep.toolName,
                argsSummary: checkpointStep.argsSummary,
                resultSummary: checkpointStep.resultSummary
              },
              lastPartialText: checkpointStep.lastPartialText
            });
          },
          onToolStep: (step, meta) => {
            traceRecorder.recordToolCall({ name: meta?.toolName, label: step });
            this.onTurnActivity?.({
              kind: 'turn:step',
              conversationId,
              turnId: requestId,
              agentName,
              step
            });
          },
          onAskTeammate:
            conversationType === 'agent'
              ? async (teammateName, question) => {
                  const normalizedTarget = teammateName.replace(/^@/, '').trim().toLowerCase();
                  const teammate = db
                    .getAllAgents()
                    .find(
                      (a) =>
                        a.id !== agentId && a.name.trim().toLowerCase() === normalizedTarget
                    );
                  if (!teammate) {
                    return `Teammate "${teammateName}" was not found in this workspace.`;
                  }
                  const relayRes = await executeAskAgentRelay({
                    directive: { targetAgent: teammate, question },
                    conversationId,
                    turnId: requestId,
                    sourceAgentName: agentName,
                    sourceModel: model,
                    sourceSystemPrompt: finalSystemPrompt,
                    chatMessages,
                    initialAssistantContent: `[ask_teammate @${teammate.name}: ${question}]`,
                    runCompletion,
                    redactSecrets: (v) => vault.redactSecrets(v),
                    onTurnActivity: (event) => this.onTurnActivity?.(event)
                  });
                  db.recordUsage({
                    conversationId,
                    agentId: teammate.id,
                    model: teammate.model || model,
                    provider,
                    gatewayId: activeGateway?.id,
                    inputTokens: relayRes.usage?.inputTokens,
                    outputTokens: relayRes.usage?.outputTokens,
                    totalTokens: relayRes.usage?.totalTokens,
                    costUsd: relayRes.usage?.costUsd
                  });
                  return relayRes.success && relayRes.content
                    ? relayRes.content
                    : relayRes.error || 'No reply received from teammate.';
                }
              : undefined,
          onHandoffToChannel:
            conversationType === 'agent' && targetAgent
              ? async (channelName, brief) => {
                  const normalizedChannel = channelName.replace(/^#/, '').trim().toLowerCase();
                  const targetChannel = db
                    .getAllChannels()
                    .find(
                      (c) =>
                        c.name.trim().toLowerCase() === normalizedChannel ||
                        c.id.toLowerCase() === normalizedChannel
                    );
                  if (!targetChannel) {
                    return `Channel "#${channelName}" was not found in this workspace.`;
                  }
                  const handoffRes = await dispatchChannelHandoff(targetChannel, brief);
                  if (!handoffRes.accepted) {
                    return `Handoff to #${targetChannel.name} was rejected (${handoffRes.reason || 'unknown'}).`;
                  }
                  const ownerNames = (handoffRes.owners || []).map((o) => `@${o.name}`).join(', ');
                  return `Handed off to #${targetChannel.name}${ownerNames ? ` (owners: ${ownerNames})` : ''}.`;
                }
              : undefined,
          onSaveArtifact: (art) =>
            artifactStore.saveArtifact({
              conversationId,
              agentId,
              title: art.title,
              fileName: art.fileName,
              content: art.content,
              mimeType: art.mimeType
            }),
          onReadArtifact: (artifactId) => artifactStore.readArtifactContent(artifactId),
          ...stepHooks,
          dataRoot: this.dataDir,
          workspaceRoot: workspaceSandboxRoot,
          allowedTools: intent.allowedTools ?? targetAgent?.allowedTools,
          deniedTools: intent.deniedTools ?? targetAgent?.deniedTools,
          enableWorkspaceFiles: intent.enableWorkspaceFiles !== false,
          enableArtifacts: intent.enableArtifacts !== false,
          resolvePublicAttachmentUrl: this.resolvePublicAttachmentUrl,
          mcpManager: this.getMcpManager?.(),
          connectorManager: this.getConnectorManager?.(),
          signal: turnController.signal,
          onAskUserQuestion: createAskUserQuestionHandler(conversationId),
          onRequestApproval: this.onRequestApproval
            ? (req) =>
                this.onRequestApproval!({
                  ...req,
                  conversationId,
                  turnId: requestId,
                  signal: turnController.signal
                })
            : undefined
        });
        let completion: import('../core/agents/ai-gateway-client').ChatCompletionResult = toolResult;
        const savedAttachments = toolResult.savedAttachments;

        db.recordUsage({
          conversationId,
          agentId,
          model,
          provider,
          gatewayId: activeGateway?.id,
          inputTokens: completion.usage?.inputTokens,
          outputTokens: completion.usage?.outputTokens,
          totalTokens: completion.usage?.totalTokens,
          costUsd: completion.usage?.costUsd
        });

        // Inter-agent DM relay: if Agent A emitted [ASK_AGENT @Teammate: question],
        // execute an isolated relay turn with Teammate B and feed B's real answer back to A.
        if (conversationType === 'agent' && completion.success && completion.content) {
          const directive = parseAskAgentDirective(
            completion.content,
            db.getAllAgents(),
            agentId
          );
          if (directive) {
            completion = await executeAskAgentRelay({
              directive,
              conversationId,
              turnId: requestId,
              sourceAgentName: agentName,
              sourceModel: model,
              sourceSystemPrompt: finalSystemPrompt,
              chatMessages,
              initialAssistantContent: completion.content,
              relayDepth: intent.relayDepth ?? 0,
              runTeammateTurn: async ({ teammate, model: tmModel, systemPrompt: tmBasePrompt, messages: tmMessages }) => {
                const tmWorkspaceRoot = join(this.dataDir, 'state', 'agents', teammate.id, 'workspace');
                mkdirSync(tmWorkspaceRoot, { recursive: true });
                const tmSystemPrompt = composeTurnSystemPrompt({
                  agentName: teammate.name,
                  baseSystemPrompt: tmBasePrompt,
                  agentMarkdown: loadAgentInstructionsMarkdown(teammate.id, this.dataDir),
                  memoryBlock: this.buildCombinedMemoryBlock(memoryStore, teammate.id),
                  skillsBlock: loadAgentSkillsMarkdown(teammate.id, this.dataDir)
                });
                return runAgentToolLoop({
                  model: tmModel,
                  systemPrompt: tmSystemPrompt,
                  messages: tmMessages,
                  conversationId,
                  conversationType: 'agent',
                  runCompletion: runStreamingCompletion,
                  vault,
                  memoryStore,
                  db,
                  agentId: teammate.id,
                  turnId: requestId,
                  actorRole: intent.actorRole,
                  dataRoot: this.dataDir,
                  workspaceRoot: tmWorkspaceRoot,
                  ideBridgeHub: this.getIdeBridgeHub?.(),
                  ideWorkspaceId: this.getActiveWorkspaceId?.() || 'default',
                preferredIdeDeviceId: intent.ideDeviceId,
                  allowedTools: teammate.allowedTools,
                  deniedTools: teammate.deniedTools,
                  enableWorkspaceFiles: intent.enableWorkspaceFiles !== false,
                  enableArtifacts: intent.enableArtifacts !== false,
          resolvePublicAttachmentUrl: this.resolvePublicAttachmentUrl,
                  signal: turnController.signal,
                  onAskUserQuestion: createAskUserQuestionHandler(conversationId),
                  ...stepHooks
                });
              },
              runCompletion,
              redactSecrets: (v) => vault.redactSecrets(v),
              onTurnActivity: (event) => this.onTurnActivity?.(event)
            });
            db.recordUsage({
              conversationId,
              agentId: directive.targetAgent.id,
              model: directive.targetAgent.model || model,
              provider,
              gatewayId: activeGateway?.id,
              inputTokens: completion.usage?.inputTokens,
              outputTokens: completion.usage?.outputTokens,
              totalTokens: completion.usage?.totalTokens,
              costUsd: completion.usage?.costUsd
            });
          }
        }

        if (conversationType === 'agent' && targetAgent && completion.success && completion.content) {
          const handoff = parseSendToChannelDirective(
            completion.content,
            db.getAllChannels(),
            db.getAllAgents()
          );
          if (handoff) {
            await dispatchChannelHandoff(
              handoff.targetChannel,
              handoff.brief,
              handoff.recipients
            );
          }
        }

        traceRecorder.finish(
          completion.success ? 'success' : 'error',
          completion.success ? undefined : completion.error
        );

        if (completion.success && completion.content) {
          const recoveredDmXml = !toolResult.interactiveQuestion
            ? extractLeakedAskUserQuestionXml(completion.content)
            : undefined;
          const resolvedDmQuestion =
            toolResult.interactiveQuestion || recoveredDmXml?.question;
          if (!toolResult.interactiveQuestion && recoveredDmXml?.question) {
            createAskUserQuestionHandler(conversationId)(recoveredDmXml.question);
          }
          const sanitized = sanitizeAssistantReplyText(completion.content, agentName);
          const cleanReply =
            stripSendToChannelDirectives(stripAskAgentDirectives(sanitized)) || sanitized;
          const redacted = vault.redactSecrets(cleanReply);
          const agentAttachmentPath = savedAttachments[0]?.relativePath;
          const agentMessage = db.addMessage(
            conversationId,
            redacted,
            'agent',
            agentName,
            agentId,
            undefined,
            requestId,
            agentAttachmentPath,
            undefined,
            resolvedDmQuestion
          );

          const recentForReview = db
            .getMessages(conversationId)
            .slice(-20)
            .map((m) => ({ senderName: m.senderName, content: m.content }));
          void this.getOrCreateMemoryReviewScheduler(db, memoryStore, model, runCompletion)
            .recordTurn({
              agentId,
              conversationId,
              recentMessages: recentForReview,
              turnId: requestId,
              memoryStore,
              dataRoot: this.dataDir
            })
            .catch(() => {});

          clearTurnCheckpoint(db, conversationId);
          return {
            success: true,
            userMessage,
            agentMessage
          };
        }

        const errText = completion.error || 'Unable to connect to AI Gateway.';
        if (isCancelledTurnError(errText, turnController.signal.aborted)) {
          const cancelledMsg = db.addMessage(
            conversationId,
            '⚠️ Request cancelled.',
            'agent',
            agentName,
            agentId,
            undefined,
            requestId
          );
          return {
            success: false,
            userMessage,
            agentMessage: cancelledMsg,
            error: 'Request cancelled.',
            errorCode: 'CANCELLED'
          };
        }
        const savedInterrupted = markTurnCheckpointInterrupted(db, conversationId, errText);
        if (savedInterrupted) {
          flushInterruptedTurnToMemory({
            memoryStore,
            agentId,
            checkpoint: savedInterrupted,
            turnId: requestId,
            dataRoot: this.dataDir
          });
        }
        const sanitizedErr = handleGatewayFailure({
          rawError: errText,
          source: 'turn_dm',
          provider,
          model,
          userId: this.getActiveOwnerUserId?.() || intent.senderId || 'owner-local',
          conversationId,
          dataRoot: this.dataDir,
          redact: (text) => vault.redactSecrets(text)
        });
        const agentMessage = db.addMessage(
          conversationId,
          `⚠️ ${sanitizedErr.userMessage}`,
          'agent',
          agentName,
          agentId,
          undefined,
          requestId
        );

        return {
          success: false,
          userMessage,
          agentMessage,
          error: sanitizedErr.userMessage,
          errorCode: 'GATEWAY_ERROR'
        };
      } catch (err) {
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        if (isCancelledTurnError(rawErrMsg, turnController.signal.aborted)) {
          const cancelledMsg = db.addMessage(
            conversationId,
            '⚠️ Request cancelled.',
            'agent',
            resolvedAgentName,
            conversationId,
            undefined,
            requestId
          );
          return {
            success: false,
            userMessage,
            agentMessage: cancelledMsg,
            error: 'Request cancelled.',
            errorCode: 'CANCELLED'
          };
        }
        const savedInterrupted = markTurnCheckpointInterrupted(db, conversationId, rawErrMsg);
        const catchAgentId = intent.conversationType === 'agent' ? conversationId : '';
        if (savedInterrupted && catchAgentId) {
          flushInterruptedTurnToMemory({
            memoryStore: new AgentMemoryStore(db),
            agentId: catchAgentId,
            checkpoint: savedInterrupted,
            turnId: requestId,
            dataRoot: this.dataDir
          });
        }
        const sanitizedErr = handleGatewayFailure({
          rawError: rawErrMsg,
          source: 'turn_dm',
          userId: this.getActiveOwnerUserId?.() || intent.senderId || 'owner-local',
          conversationId,
          dataRoot: this.dataDir,
          redact: (text) => vault.redactSecrets(text)
        });
        const agentMessage = db.addMessage(
          conversationId,
          `⚠️ ${sanitizedErr.userMessage}`,
          'agent',
          'AI Agent',
          conversationId,
          undefined,
          requestId
        );
        return {
          success: false,
          userMessage,
          agentMessage,
          error: sanitizedErr.userMessage,
          errorCode: 'UNHANDLED_ERROR'
        };
      } finally {
        const remainingTurns = this.activeTurns.get(activeTurnKey);
        if (remainingTurns) {
          remainingTurns.delete(requestId);
          this.activeTurnMeta.get(activeTurnKey)?.delete(requestId);
          if (remainingTurns.size === 0) {
            this.activeTurns.delete(activeTurnKey);
            this.activeTurnMeta.delete(activeTurnKey);
            this.activeThinkingEntries.delete(activeTurnKey);
            this.activeThinking.delete(activeTurnKey);
            this.activeAssigns.delete(activeTurnKey);
          }
        }
        this.onTurnActivity({
          kind: 'turn:done',
          conversationId,
          turnId: requestId,
          agentName: resolvedAgentName
        });
        if (acquiredDmMailbox && existingAgent) {
          this.mailbox.setActiveTurn(existingAgent.id, false, activeTurnKey);
          const queuedDm = this.mailbox.drainQueued(existingAgent.id, activeTurnKey);
          this.clearQueuedMessagesForAgent(activeTurnKey, existingAgent.id);
          if (queuedDm.length > 0) {
            this.onWorkspaceChanged?.('turn:dequeued');
            const combinedDmPrompt = queuedDm.map((m) => m.content).join('\n\n');
            void this.executeTurn({
              conversationId,
              conversationType: 'agent',
              content: combinedDmPrompt,
              senderId: intent.senderId,
              model: existingAgent.model || intent.model,
              skipUserMessagePersist: true,
              enableWorkspaceFiles: intent.enableWorkspaceFiles,
              enableArtifacts: intent.enableArtifacts,
              allowedTools: intent.allowedTools ?? existingAgent.allowedTools,
              deniedTools: intent.deniedTools ?? existingAgent.deniedTools,
              ...(intent.clientIp ? { clientIp: intent.clientIp } : {})
            }).catch(() => {});
          }
        }
        this.onWorkspaceChanged?.('turn:completed');
      }
    };

    // Execute background worker promise (caller receives result, but Node process holds promise alive)
    const result = await runWorker();
    if (runEngine && activeRunId) {
      try {
        if (turnController.signal.aborted) {
          runEngine.cancelRun(activeRunId);
        } else if (result.success) {
          runEngine.completeRun(activeRunId);
        } else {
          runEngine.failRun(activeRunId);
        }
      } catch {
        // Best-effort durable run status update
      }
    }
    return result;
  }

  private buildCombinedMemoryBlock(
    memoryStore: AgentMemoryStore,
    agentId: string,
    query?: string
  ): string {
    const sharedMemoryBlock = getSharedMemoryBlock({
      workspaceRoot: this.dataDir,
      query
    });
    const agentMemoryBlock = memoryStore.buildMemoryPromptBlock(
      agentId,
      query ? { query } : undefined
    );
    return [sharedMemoryBlock, agentMemoryBlock].filter(Boolean).join('\n\n');
  }
}

