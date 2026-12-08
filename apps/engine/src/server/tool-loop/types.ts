import type { InteractiveQuestionData } from '@employee-agents/contracts/types';
import type { VaultManager } from '../../core/vault/vault-manager';
import type { AgentMemoryStore } from '../../backend/agent-memory-store';
import type {
  ChatCompletionResult,
  ChatMessage,
  OpenAIToolDefinition,
  TokenUsage
} from '../../core/agents/ai-gateway-client';
import type { WorkspaceDatabase } from '../../core/db';
import type { CapabilityPackId } from './capability-packs';
import type { CreativeMediaProviderConfig } from './creative-media-tools';
import type { McpClientManager } from '../mcp-client';
import type { ConnectorManager } from '../connector-manager';
import type { IdeBridgeHub } from '../ide-bridge';

export interface BrowserSyncEvent {
  action: 'open' | 'navigate';
  url: string;
  title?: string;
  conversationId?: string;
}

export interface SavedMediaAttachment {
  relativePath: string;
  apiUrl: string;
  fileName: string;
  mimeType: string;
  size: number;
}

export interface AgentToolLoopResult {
  success: boolean;
  content?: string;
  error?: string;
  usage?: TokenUsage | null;
  savedAttachments: SavedMediaAttachment[];
  interactiveQuestion?: InteractiveQuestionData;
  transferredToAgent?: string;
}

export type RunCompletionFn = (
  targetModel: string,
  targetSystemPrompt: string,
  targetMessages: ChatMessage[],
  tools?: OpenAIToolDefinition[]
) => Promise<ChatCompletionResult>;

export interface AgentToolLoopParams {
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  conversationId: string;
  conversationType: 'agent' | 'channel';
  runCompletion: RunCompletionFn;
  vault?: VaultManager;
  memoryStore?: AgentMemoryStore;
  agentId?: string;
  actorRole?: string;
  turnId?: string;
  onBrowserEvent?: (event: BrowserSyncEvent) => void;
  onWorkspaceChanged?: (reason: string) => void;
  onToolStep?: (step: string, meta?: { toolName: string }) => void;
  onAskTeammate?: (teammateName: string, question: string) => Promise<string>;
  onHandoffToChannel?: (channelName: string, brief: string) => Promise<string>;
  onChannelAssign?: (agentName: string, instruction: string) => Promise<string>;
  onChannelReply?: (agentName: string, message: string) => Promise<string>;
  onChannelTransfer?: (agentName: string, reason?: string) => Promise<string>;
  onStepStart?: (toolName: string, args: Record<string, unknown>) => string | void;
  onStepComplete?: (stepId: string | void, status: 'completed' | 'failed') => void;
  onCheckpointStep?: (step: {
    toolName: string;
    argsSummary: string;
    resultSummary: string;
    lastPartialText?: string;
  }) => void;
  onSaveArtifact?: (input: {
    title: string;
    fileName: string;
    content: string;
    mimeType?: string;
  }) => { id: string; relativePath: string };
  onReadArtifact?: (artifactId: string) => {
    record: { id: string; title: string; fileName: string; mimeType?: string };
    content: string;
  } | null;
  maxSteps?: number;
  dataRoot?: string;
  signal?: AbortSignal;
  allowedTools?: string[];
  deniedTools?: string[];
  workspaceRoot?: string;
  resolvePublicAttachmentUrl?: (relativePath: string) => string | null;
  enableWorkspaceFiles?: boolean;
  enableArtifacts?: boolean;
  availableAgents?: Array<{ id: string; name: string }>;
  ownerUserId?: string;
  db?: WorkspaceDatabase;
  enabledCapabilityPacks?: CapabilityPackId[];
  disabledCapabilityPacks?: CapabilityPackId[];
  creativeMediaConfig?: CreativeMediaProviderConfig;
  mcpManager?: McpClientManager;
  connectorManager?: ConnectorManager;
  ideBridgeHub?: IdeBridgeHub;
  ideWorkspaceId?: string;
  preferredIdeDeviceId?: string;
  approvalMode?: 'ask' | 'full';
  autoApproveAsk?: boolean;
  onAskUserQuestion?: (payload: {
    question: string;
    options: Array<{ label: string; description?: string; recommended?: boolean }>;
    recommendedLabel?: string;
    optionPrefix?: string;
    customInputLabel?: string;
  }) => void;
  onRequestApproval?: (req: {
    toolName: string;
    arguments: Record<string, unknown>;
    argumentsHash?: string;
    reason: string;
  }) => Promise<boolean>;
}
