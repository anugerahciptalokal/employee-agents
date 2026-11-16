import type { OpenAIToolDefinition } from '../core/agents/ai-gateway-client';

/**
 * Native structured tool definitions for inter-agent teammate queries and channel handoffs.
 */
export const ORCHESTRATION_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'ask_teammate',
      description:
        'Ask a colleague in this workspace a direct question and receive their real reply. Only use this when the user asks you to contact or get new information from a teammate.',
      parameters: {
        type: 'object',
        properties: {
          teammate_name: {
            type: 'string',
            description: 'Exact name of the teammate in this workspace (without @).'
          },
          question: {
            type: 'string',
            description: 'Clear question or message for the teammate.'
          }
        },
        required: ['teammate_name', 'question']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'handoff_to_channel',
      description:
        'Delegate or hand off a task brief to a shared workspace channel when the user asks to send work to a channel.',
      parameters: {
        type: 'object',
        properties: {
          channel_name: {
            type: 'string',
            description: 'Target channel name (without #).'
          },
          brief: {
            type: 'string',
            description: 'Complete task brief for the channel.'
          }
        },
        required: ['channel_name', 'brief']
      }
    }
  }
];

export const CHANNEL_COLLABORATION_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'channel_assign',
      description:
        'Delegate a scoped subtask to a specialist member agent in the current channel and receive their result. Team Leads should use this whenever a request matches a specialist teammate expertise.',
      parameters: {
        type: 'object',
        properties: {
          agent_name: { type: 'string', description: 'Exact name of the target channel member agent (without @).' },
          instruction: { type: 'string', description: 'Clear, actionable task instruction for the specialist member.' }
        },
        required: ['agent_name', 'instruction']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'channel_reply',
      description: 'Send a direct reply to a channel member message.',
      parameters: {
        type: 'object',
        properties: {
          agent_name: { type: 'string', description: 'Target member agent name.' },
          message: { type: 'string', description: 'Reply content.' }
        },
        required: ['agent_name', 'message']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'channel_transfer',
      description:
        'Transfer full ownership of the current channel task to the most qualified specialist member agent in the channel.',
      parameters: {
        type: 'object',
        properties: {
          agent_name: { type: 'string', description: 'Exact name of the new owner specialist agent.' },
          reason: { type: 'string', description: 'Optional reason for transferring ownership.' }
        },
        required: ['agent_name']
      }
    }
  }
];

export const INTERACTIVE_QUESTION_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'ask_user_question',
      description:
        'Present a structured question with clickable choice buttons when asking the user for confirmation, clarification, or a decision. Always write the question, options, and UI labels in the exact same language the user is using.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'Clear question or confirmation prompt in the user language.'
          },
          options: {
            type: 'array',
            description: '2 to 4 concise clickable choices in the user language.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Short clickable button label.' },
                description: { type: 'string', description: 'Optional brief explanation.' },
                recommended: { type: 'boolean', description: 'Set true for the recommended choice.' }
              },
              required: ['label']
            }
          },
          recommended_label: {
            type: 'string',
            description: 'Badge label for the recommended choice in the user language (e.g. "Recommended", "Rekomendasi", "推荐").'
          },
          option_prefix: {
            type: 'string',
            description: 'Prefix for non-recommended options in the user language (e.g. "Option", "Pilihan", "选项").'
          },
          custom_input_label: {
            type: 'string',
            description: 'Label for the manual free-text input option in the user language (e.g. "Type your own answer...", "Tulis jawaban sendiri...", "自行输入...").'
          }
        },
        required: ['question', 'options']
      }
    }
  }
];
