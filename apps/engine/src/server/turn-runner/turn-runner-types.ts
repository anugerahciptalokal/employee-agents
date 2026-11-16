import type { Message, QuotedMessage } from '@employee-agents/contracts/types';
import type { TurnAttachmentDescriptor } from '../attachment-context';

export interface BackgroundTurnIntent {
  conversationId: string;
  conversationType?: 'channel' | 'agent';
  content: string;
  messageId?: string;
  senderId?: string;
  senderName?: string;
  replyTo?: QuotedMessage;
  attachmentPath?: string;
  attachments?: TurnAttachmentDescriptor[];
  dataUrl?: string;
  visionAttachmentPath?: string;
  visionDataUrl?: string;
  requestId?: string;
  model?: string;
  systemPrompt?: string;
  enableWorkspaceFiles?: boolean;
  enableArtifacts?: boolean;
  allowedTools?: string[];
  deniedTools?: string[];
  relayDepth?: number;
  resumeRunId?: string;
  skipUserMessagePersist?: boolean;
  clientSource?: string;
  clientIp?: string;
  actorRole?: 'owner' | 'admin' | 'member';
  ideDeviceId?: string;
  contextMessages?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
}

export type TurnActivityHookEvent =
  | {
      kind: 'turn:start' | 'turn:done';
      conversationId: string;
      turnId: string;
      agentId?: string;
      agentName: string;
    }
  | {
      kind: 'turn:step';
      conversationId: string;
      turnId: string;
      agentId?: string;
      agentName: string;
      step: string;
    }
  | {
      kind: 'turn:delta';
      conversationId: string;
      turnId: string;
      agentId?: string;
      agentName: string;
      delta: string;
    }
  | {
      kind: 'turn:reasoning';
      conversationId: string;
      turnId: string;
      agentId?: string;
      agentName: string;
      delta: string;
    }
  | {
      kind: 'assign';
      conversationId: string;
      turnId: string;
      targetAgentId: string;
      targetAgentName: string;
      status: 'asked' | 'working' | 'replied' | 'failed';
      preview?: string;
    }
  | {
      kind: 'question';
      conversationId: string;
      turnId: string;
      questionId: string;
      question: string;
      options: Array<{ label: string; description?: string; recommended?: boolean }>;
      recommendedLabel?: string;
      optionPrefix?: string;
      customInputLabel?: string;
    };

export interface BackgroundTurnResult {
  success: boolean;
  userMessage?: Message;
  agentMessage?: Message;
  error?: string;
  errorCode?: string;
}

export type ToolApprovalRequestHook = (req: {
  conversationId: string;
  turnId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  argumentsHash?: string;
  reason: string;
  signal?: AbortSignal;
}) => Promise<boolean>;
