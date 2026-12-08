import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import type { ConnectorManager } from '../connector-manager';
import type { McpClientManager } from '../mcp-client';

export function buildConnectedToolsPromptHint(input: {
  mcpManager?: McpClientManager;
  connectorManager?: ConnectorManager;
  extraTools?: OpenAIToolDefinition[];
}): string {
  const liveExternalTools = [
    ...(input.mcpManager ? input.mcpManager.getOpenAIToolDefinitions() : []),
    ...(input.connectorManager ? input.connectorManager.getOpenAIToolDefinitions() : []),
    ...(input.extraTools || [])
  ];
  if (liveExternalTools.length === 0) {
    return [
      'Connected external app/MCP tools currently registered and available on this turn: NONE.',
      'IMPORTANT: External apps and MCP tools can be connected or disconnected mid-conversation. Do NOT claim, list, or offer any external app or MCP tool from earlier chat history as currently connected or available on this turn.'
    ].join('\n');
  }
  return [
    'Connected external app tools currently registered and available on this turn:',
    ...liveExternalTools.map((t) => `- ${t.function.name}: ${t.function.description || ''}`.trim()),
    'IMPORTANT: Tools can be connected or disconnected mid-conversation. ONLY the external/platform tools listed above are currently connected and available on this turn—never claim or offer any other external app/MCP tool from earlier chat history as still connected. When a user request matches any connected external/platform tool above (such as generating images or videos), call the matching tool directly without requiring the user to name it explicitly, and ignore any earlier assistant messages in chat history that claimed it was missing.'
  ].join('\n');
}

export async function executeExternalAppTool(input: {
  toolName: string;
  args: Record<string, unknown>;
  mcpManager?: McpClientManager;
  connectorManager?: ConnectorManager;
  extraToolExecutor?: (
    toolName: string,
    args: Record<string, unknown>
  ) => Promise<{ ok: boolean; result?: unknown; error?: string } | null>;
}): Promise<string> {
  const { toolName, args, mcpManager, connectorManager, extraToolExecutor } = input;
  if (mcpManager?.hasTool(toolName)) {
    const mcpRes = await mcpManager.callTool(toolName, args);
    return mcpRes.ok
      ? `[${toolName}] ${JSON.stringify(mcpRes.result)}`
      : `[${toolName}] Error: ${mcpRes.error}`;
  }
  if (connectorManager?.hasTool(toolName)) {
    const connRes = await connectorManager.callTool(toolName, args);
    return connRes.ok
      ? `[${toolName}] ${JSON.stringify(connRes.result)}`
      : `[${toolName}] Error: ${connRes.error}`;
  }
  if (extraToolExecutor) {
    const extraRes = await extraToolExecutor(toolName, args);
    if (extraRes) {
      return extraRes.ok
        ? `[${toolName}] ${JSON.stringify(extraRes.result)}`
        : `[${toolName}] Error: ${extraRes.error}`;
    }
  }
  return `[${toolName}] Error: unknown tool "${toolName}".`;
}
