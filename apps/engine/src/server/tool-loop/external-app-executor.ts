import type { ConnectorManager } from '../connector-manager';
import type { McpClientManager } from '../mcp-client';

export function buildConnectedToolsPromptHint(input: {
  mcpManager?: McpClientManager;
  connectorManager?: ConnectorManager;
}): string {
  const liveExternalTools = [
    ...(input.mcpManager ? input.mcpManager.getOpenAIToolDefinitions() : []),
    ...(input.connectorManager ? input.connectorManager.getOpenAIToolDefinitions() : [])
  ];
  if (liveExternalTools.length === 0) return '';
  return [
    'Connected external app tools currently registered and available on this turn:',
    ...liveExternalTools.map((t) => `- ${t.function.name}: ${t.function.description || ''}`.trim()),
    'IMPORTANT: Tools can be added or updated mid-conversation. Before ever claiming you lack a tool or capability, ALWAYS check the live list above and call the matching tool directly—ignore any earlier assistant messages in chat history that claimed a tool was missing.'
  ].join('\n');
}

export async function executeExternalAppTool(input: {
  toolName: string;
  args: Record<string, unknown>;
  mcpManager?: McpClientManager;
  connectorManager?: ConnectorManager;
}): Promise<string> {
  const { toolName, args, mcpManager, connectorManager } = input;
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
  return `[${toolName}] Error: unknown tool "${toolName}".`;
}
