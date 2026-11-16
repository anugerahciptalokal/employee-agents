import type { Agent } from '@employee-agents/contracts/types';
import type { ChatCompletionResult, ChatMessage } from '../core/agents/ai-gateway-client';
import { sanitizeAssistantReplyText } from '../core/chat/private-chat-service';

export interface ParsedAskAgentDirective {
  targetAgent: Agent;
  question: string;
}

export type RelayActivityEvent =
  | {
      kind: 'turn:step';
      conversationId: string;
      turnId: string;
      agentName: string;
      step: string;
    }
  | {
      kind: 'assign';
      conversationId: string;
      turnId: string;
      targetAgentId: string;
      targetAgentName: string;
      status: 'asked' | 'working' | 'replied' | 'failed';
      preview?: string;
    };

/**
 * Parses `[ASK_AGENT @TeammateName: question]` directives emitted by an agent
 * in 1:1 DM so the backend can relay the message to the real teammate agent.
 */
export function parseAskAgentDirective(
  text: string,
  allAgents: Agent[],
  currentAgentId: string
): ParsedAskAgentDirective | null {
  if (!text || !allAgents || allAgents.length === 0) return null;
  const match = text.match(/\[ASK_AGENT\s+@?([^:\]\n]+?):\s*([^\]]+)\]/i);
  if (!match) return null;

  const rawTarget = match[1].trim().toLowerCase();
  const question = match[2].trim();
  if (!rawTarget || !question) return null;

  const targetAgent = allAgents.find(
    (a) => a.id !== currentAgentId && a.name.trim().toLowerCase() === rawTarget
  );
  if (!targetAgent) return null;

  return { targetAgent, question };
}

/**
 * Removes `[ASK_AGENT ...]` directives from assistant text before displaying to users.
 */
export function stripAskAgentDirectives(text: string): string {
  return (text || '')
    .replace(/\[ASK_AGENT\s+@?[^:\]\n]+?:\s*[^\]]+\]/gi, '')
    .replace(/[^\S\r\n]{2,}/g, ' ')
    .trim();
}

export const DEFAULT_MAX_RELAY_DEPTH = 3;

export interface ExecuteAskAgentRelayParams {
  directive: ParsedAskAgentDirective;
  conversationId: string;
  turnId: string;
  sourceAgentName: string;
  sourceModel: string;
  sourceSystemPrompt: string;
  chatMessages: ChatMessage[];
  initialAssistantContent: string;
  relayDepth?: number;
  maxRelayDepth?: number;
  runTeammateTurn?: (params: {
    teammate: Agent;
    model: string;
    systemPrompt: string;
    messages: ChatMessage[];
  }) => Promise<ChatCompletionResult>;
  runCompletion: (
    model: string,
    systemPrompt: string,
    messages: ChatMessage[]
  ) => Promise<ChatCompletionResult>;
  redactSecrets: (value: string) => string;
  onTurnActivity?: (event: RelayActivityEvent) => void;
}

/**
 * Executes an isolated inter-agent DM relay without polluting the target teammate's DM room,
 * emitting live step/assign events and returning the source agent's synthesized reply.
 */
export async function executeAskAgentRelay(
  params: ExecuteAskAgentRelayParams
): Promise<ChatCompletionResult> {
  const { targetAgent: teammate, question } = params.directive;
  const currentDepth = params.relayDepth ?? 0;
  const maxDepth = params.maxRelayDepth ?? DEFAULT_MAX_RELAY_DEPTH;
  if (currentDepth >= maxDepth) {
    return params.runCompletion(params.sourceModel, params.sourceSystemPrompt, [
      ...params.chatMessages,
      { role: 'assistant', content: params.initialAssistantContent },
      {
        role: 'user',
        content: `[System Relay]: Maximum inter-agent relay depth (${maxDepth}) reached. Answer the user directly without delegating further.`
      }
    ]);
  }
  const teammateModel = teammate.model || params.sourceModel;

  params.onTurnActivity?.({
    kind: 'turn:step',
    conversationId: params.conversationId,
    turnId: params.turnId,
    agentName: params.sourceAgentName,
    step: `Asking @${teammate.name}...`
  });

  params.onTurnActivity?.({
    kind: 'assign',
    conversationId: params.conversationId,
    turnId: params.turnId,
    targetAgentId: teammate.id,
    targetAgentName: teammate.name,
    status: 'asked',
    preview: question.slice(0, 120)
  });

  const teammateHistory: ChatMessage[] = [
    {
      role: 'user',
      content: `[Colleague @${params.sourceAgentName} is asking]: ${question}`
    }
  ];

  const teammateSystemPrompt = [
    teammate.systemPrompt || `You are ${teammate.name}.`,
    `Your colleague @${params.sourceAgentName} from this workspace is asking you a question. Reply naturally and concisely in character as ${teammate.name}. Never use em-dashes (—) or en-dashes (–).`
  ].join('\n\n');

  params.onTurnActivity?.({
    kind: 'assign',
    conversationId: params.conversationId,
    turnId: params.turnId,
    targetAgentId: teammate.id,
    targetAgentName: teammate.name,
    status: 'working',
    preview: question.slice(0, 120)
  });

  const teammateCompletion = params.runTeammateTurn
    ? await params.runTeammateTurn({
        teammate,
        model: teammateModel,
        systemPrompt: teammateSystemPrompt,
        messages: teammateHistory
      })
    : await params.runCompletion(
        teammateModel,
        teammateSystemPrompt,
        teammateHistory
      );

  const rawTeammateReply =
    teammateCompletion.success && teammateCompletion.content
      ? sanitizeAssistantReplyText(teammateCompletion.content, teammate.name)
      : teammateCompletion.error || 'Unable to respond right now.';
  const cleanTeammateReply = params.redactSecrets(
    stripAskAgentDirectives(rawTeammateReply) || rawTeammateReply
  );

  params.onTurnActivity?.({
    kind: 'assign',
    conversationId: params.conversationId,
    turnId: params.turnId,
    targetAgentId: teammate.id,
    targetAgentName: teammate.name,
    status: teammateCompletion.success ? 'replied' : 'failed',
    preview: cleanTeammateReply.slice(0, 140)
  });

  params.onTurnActivity?.({
    kind: 'turn:step',
    conversationId: params.conversationId,
    turnId: params.turnId,
    agentName: params.sourceAgentName,
    step: `Received reply from @${teammate.name}`
  });

  return params.runCompletion(params.sourceModel, params.sourceSystemPrompt, [
    ...params.chatMessages,
    { role: 'assistant', content: params.initialAssistantContent },
    {
      role: 'user',
      content: `[System Relay — Real reply from @${teammate.name}]:\n${cleanTeammateReply}\n\nNow answer the user based on @${teammate.name}'s actual reply above. Do NOT emit [ASK_AGENT ...] again.`
    }
  ]);
}
