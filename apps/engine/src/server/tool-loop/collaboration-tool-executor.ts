import type { InteractiveQuestionData } from '@employee-agents/contracts/types';
import type { TokenUsage } from '../../core/agents/ai-gateway-client';
import type { AgentToolLoopParams, AgentToolLoopResult, SavedMediaAttachment } from './types';

export interface CollaborationToolExecutionInput {
  toolName: string;
  args: Record<string, unknown>;
  cleanText: string;
  totalUsage: TokenUsage;
  savedAttachments: SavedMediaAttachment[];
  onAskTeammate?: AgentToolLoopParams['onAskTeammate'];
  onHandoffToChannel?: AgentToolLoopParams['onHandoffToChannel'];
  onChannelAssign?: AgentToolLoopParams['onChannelAssign'];
  onChannelReply?: AgentToolLoopParams['onChannelReply'];
  onChannelTransfer?: AgentToolLoopParams['onChannelTransfer'];
  onAskUserQuestion?: AgentToolLoopParams['onAskUserQuestion'];
}

export interface CollaborationToolExecutionOutcome {
  handled: boolean;
  observation?: string;
  earlyReturn?: AgentToolLoopResult;
}

export async function executeCollaborationTool(
  input: CollaborationToolExecutionInput
): Promise<CollaborationToolExecutionOutcome> {
  const {
    toolName,
    args,
    cleanText,
    totalUsage,
    savedAttachments,
    onAskTeammate,
    onHandoffToChannel,
    onChannelAssign,
    onChannelReply,
    onChannelTransfer,
    onAskUserQuestion
  } = input;

  switch (toolName) {
    case 'ask_teammate': {
      const teammateName = typeof args.teammate_name === 'string' ? args.teammate_name.trim() : '';
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (!onAskTeammate) {
        return {
          handled: true,
          observation: '[ask_teammate] Error: teammate relay is unavailable in this context.'
        };
      }
      if (!teammateName || !question) {
        return {
          handled: true,
          observation: '[ask_teammate] Error: teammate_name and question are required.'
        };
      }
      const reply = await onAskTeammate(teammateName, question);
      return { handled: true, observation: `[ask_teammate @${teammateName}] ${reply}` };
    }
    case 'handoff_to_channel': {
      const channelName = typeof args.channel_name === 'string' ? args.channel_name.trim() : '';
      const brief = typeof args.brief === 'string' ? args.brief.trim() : '';
      if (!onHandoffToChannel) {
        return {
          handled: true,
          observation: '[handoff_to_channel] Error: channel handoff is unavailable in this context.'
        };
      }
      if (!channelName || !brief) {
        return {
          handled: true,
          observation: '[handoff_to_channel] Error: channel_name and brief are required.'
        };
      }
      const summary = await onHandoffToChannel(channelName, brief);
      return { handled: true, observation: `[handoff_to_channel #${channelName}] ${summary}` };
    }
    case 'channel_assign': {
      const agentName = typeof args.agent_name === 'string' ? args.agent_name.trim() : '';
      const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : '';
      if (!onChannelAssign) {
        return {
          handled: true,
          observation: '[channel_assign] Error: channel collaboration is unavailable.'
        };
      }
      if (!agentName || !instruction) {
        return {
          handled: true,
          observation: '[channel_assign] Error: agent_name and instruction are required.'
        };
      }
      return {
        handled: true,
        observation: `[channel_assign] ${await onChannelAssign(agentName, instruction)}`
      };
    }
    case 'channel_reply': {
      const agentName = typeof args.agent_name === 'string' ? args.agent_name.trim() : '';
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      if (!onChannelReply) {
        return {
          handled: true,
          observation: '[channel_reply] Error: channel collaboration is unavailable.'
        };
      }
      if (!agentName || !message) {
        return {
          handled: true,
          observation: '[channel_reply] Error: agent_name and message are required.'
        };
      }
      return {
        handled: true,
        observation: `[channel_reply] ${await onChannelReply(agentName, message)}`
      };
    }
    case 'channel_transfer': {
      const agentName = typeof args.agent_name === 'string' ? args.agent_name.trim() : '';
      const reason = typeof args.reason === 'string' ? args.reason.trim() : undefined;
      if (!onChannelTransfer) {
        return {
          handled: true,
          observation: '[channel_transfer] Error: channel collaboration is unavailable.'
        };
      }
      if (!agentName) {
        return { handled: true, observation: '[channel_transfer] Error: agent_name is required.' };
      }
      const transferOut = await onChannelTransfer(agentName, reason);
      const transferRejected =
        transferOut.startsWith('Member "') ||
        transferOut.startsWith('Cannot transfer') ||
        transferOut.startsWith('Transfer rejected');
      if (!transferRejected) {
        return {
          handled: true,
          earlyReturn: {
            success: true,
            content: '',
            usage: totalUsage,
            savedAttachments,
            transferredToAgent: agentName
          }
        };
      }
      return { handled: true, observation: `[channel_transfer] ${transferOut}` };
    }
    case 'ask_user_question': {
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      const rawOptions = Array.isArray(args.options) ? args.options : [];
      const options = rawOptions
        .filter((opt): opt is Record<string, unknown> => Boolean(opt && typeof opt === 'object'))
        .map((opt) => ({
          label: typeof opt.label === 'string' ? opt.label.trim() : '',
          ...(typeof opt.description === 'string' && opt.description.trim()
            ? { description: opt.description.trim() }
            : {}),
          ...(opt.recommended === true ? { recommended: true } : {})
        }))
        .filter((opt) => Boolean(opt.label));

      if (!question || options.length === 0) {
        return {
          handled: true,
          observation: '[ask_user_question] Error: question and non-empty options are required.'
        };
      }

      const recommendedLabel =
        typeof args.recommended_label === 'string' && args.recommended_label.trim()
          ? args.recommended_label.trim()
          : undefined;
      const optionPrefix =
        typeof args.option_prefix === 'string' && args.option_prefix.trim()
          ? args.option_prefix.trim()
          : undefined;
      const customInputLabel =
        typeof args.custom_input_label === 'string' && args.custom_input_label.trim()
          ? args.custom_input_label.trim()
          : undefined;

      const interactiveQuestion: InteractiveQuestionData = {
        questionId: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        question,
        options,
        ...(recommendedLabel ? { recommendedLabel } : {}),
        ...(optionPrefix ? { optionPrefix } : {}),
        ...(customInputLabel ? { customInputLabel } : {})
      };

      onAskUserQuestion?.(interactiveQuestion);
      const combinedContent =
        cleanText && !cleanText.includes(question)
          ? `${cleanText}\n\n${question}`
          : cleanText || question;
      return {
        handled: true,
        earlyReturn: {
          success: true,
          content: combinedContent,
          usage: totalUsage,
          savedAttachments,
          interactiveQuestion
        }
      };
    }
    default:
      return { handled: false };
  }
}
