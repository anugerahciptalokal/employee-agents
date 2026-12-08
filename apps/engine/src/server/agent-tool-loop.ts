import {
  HeadlessChromeRemoteManager,
  resolveBrowserProfileDir
} from '../core/browser/headless-chrome-remote';
import type { ChatMessage } from '../core/agents/ai-gateway-client';
import {
  BROWSER_OPENAI_TOOLS,
  buildBrowserToolsSystemPrompt,
  shouldAutoOpenBrowserForRequest,
  shouldIncludeBrowserTools
} from './tool-loop/browser-tool-definitions';
import { executeMemoryToolCall, MEMORY_OPENAI_TOOLS } from './tool-loop/memory-tool-executor';
import { detectCaptchaOr2FA, type ParsedToolCall, parseToolCalls } from './tool-loop/tool-call-parser';
import { resolveBrowserAttachmentDir } from './tool-loop/browser-media-and-docs';
import { formatToolStepLabel } from './tool-step-formatter';
import { evaluateLiveToolCall, isTurnTokenBudgetExceeded } from './tool-policy-guard';
import {
  SKILL_OPENAI_TOOLS,
  SKILL_MANAGE_OPENAI_TOOLS,
  discoverAgentSkills
} from './agent-skills';
import { resolveActiveCapabilityPacks } from './tool-loop/capability-packs';
import { WEB_SEARCH_OPENAI_TOOLS } from './tool-loop/web-search-tool';
import { TODO_LIST_OPENAI_TOOLS } from './tool-loop/todo-list-tool';
import { CRONJOB_OPENAI_TOOLS } from './tool-loop/cronjob-tool';
import { SESSION_SEARCH_OPENAI_TOOLS } from './tool-loop/session-search-tool';
import { SANDBOX_EXEC_OPENAI_TOOLS } from './tool-loop/sandbox-exec-tool';
import { CREATIVE_MEDIA_OPENAI_TOOLS } from './tool-loop/creative-media-tools';
import { SKILL_SCRIPT_OPENAI_TOOLS } from './skill-execution-sandbox';
import {
  ORCHESTRATION_OPENAI_TOOLS,
  CHANNEL_COLLABORATION_OPENAI_TOOLS,
  INTERACTIVE_QUESTION_OPENAI_TOOLS
} from './orchestration-tools';
import { ARTIFACT_OPENAI_TOOLS } from './artifact-store';
import { WORKSPACE_FILE_OPENAI_TOOLS } from './workspace-file-tools';
import { pruneStaleBrowserContext } from './tool-loop/browser-context-pruner';
import { checkRoleToolPolicy, getExternalToolProvider } from './engine-hooks';
import { executeBrowserTool } from './tool-loop/browser-tool-executor';
import {
  GITHUB_SKILL_INSTALLER_OPENAI_TOOLS,
  WORKSPACE_CHANNEL_OPENAI_TOOLS,
  executeWorkspaceOrSkillTool
} from './tool-loop/workspace-and-skills-executor';
import {
  IDE_BRIDGE_OPENAI_TOOLS,
  buildIdeBridgeSystemPrompt,
  executeIdeBridgeTool,
  filterToolsForIdeMode,
  getCachedIdeInstructionDoc
} from './tool-loop/ide-tool-executor';
import { executeCollaborationTool } from './tool-loop/collaboration-tool-executor';
import {
  buildConnectedToolsPromptHint,
  executeExternalAppTool
} from './tool-loop/external-app-executor';
import { redactSecrets } from '../service/providers/redaction';
import type {
  AgentToolLoopParams,
  AgentToolLoopResult,
  BrowserSyncEvent,
  RunCompletionFn,
  SavedMediaAttachment
} from './tool-loop/types';

export {
  BROWSER_OPENAI_TOOLS,
  MEMORY_OPENAI_TOOLS,
  buildBrowserToolsSystemPrompt,
  detectCaptchaOr2FA,
  executeMemoryToolCall,
  formatToolStepLabel,
  parseToolCalls,
  pruneStaleBrowserContext,
  resolveBrowserAttachmentDir,
  shouldAutoOpenBrowserForRequest,
  shouldIncludeBrowserTools,
  type AgentToolLoopParams,
  type AgentToolLoopResult,
  type BrowserSyncEvent,
  type ParsedToolCall,
  type RunCompletionFn,
  type SavedMediaAttachment
};

const READ_ONLY_DEDUP_TOOLS = new Set([
  'ide_list_files',
  'ide_read_file',
  'ide_search_code',
  'ide_find_instruction_file',
  'workspace_list_files',
  'workspace_read_file',
  'workspace_search_files',
  'list_chat_attachments'
]);

const STALE_TOOL_PRUNE_MIN_CHARS = 600;

/**
 * Keeps the most recent `keepLastSteps` tool-result turns intact while replacing
 * older large `role: 'tool'` payloads with compact 1-line stubs so multi-step loops
 * do not suffer quadratic O(N^2) token growth.
 */
export function pruneStaleToolResults(
  messages: Array<Record<string, unknown>>,
  keepLastSteps = 4,
  executedReadSignatures?: Set<string>,
  readSigByToolCallId?: Map<string, string>
): void {
  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'tool') {
      toolIndices.push(i);
    }
  }
  if (toolIndices.length <= keepLastSteps) return;
  const cutoff = toolIndices.length - keepLastSteps;
  for (let k = 0; k < cutoff; k++) {
    const msg = messages[toolIndices[k]];
    const content = typeof msg?.content === 'string' ? msg.content : '';
    if (content.length > STALE_TOOL_PRUNE_MIN_CHARS && !content.startsWith('[Pruned earlier output of ')) {
      const toolName = typeof msg.name === 'string' && msg.name ? msg.name : 'tool';
      msg.content = `[Pruned earlier output of ${toolName} (${content.length} chars already reviewed in a previous step)]`;
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      if (callId && readSigByToolCallId && executedReadSignatures) {
        const sig = readSigByToolCallId.get(callId);
        if (sig) {
          executedReadSignatures.delete(sig);
          readSigByToolCallId.delete(callId);
        }
      }
    }
  }
}

/**
 * Main universal agent tool-calling loop orchestrating browser, workspace, skills,
 * memory, search, collaboration, MCP servers, and built-in connector tools.
 */
export async function runAgentToolLoop(params: AgentToolLoopParams): Promise<AgentToolLoopResult> {
  const manager = HeadlessChromeRemoteManager.getInstance();
  const profileDir = resolveBrowserProfileDir(
    params.conversationId,
    params.conversationType,
    params.dataRoot
  );
  const scopeKey = `${params.conversationType}:${params.conversationId}`;
  const maxSteps = params.maxSteps ?? 30;
  const savedAttachments: SavedMediaAttachment[] = [];
  const allowAutoOpenUi = shouldAutoOpenBrowserForRequest(params.messages);
  let usedBrowserTool = false;
  const usedTools = new Set<string>();
  const executedReadSignatures = new Set<string>();
  const readSigByToolCallId = new Map<string, string>();
  let lastToolSignature = '';
  let consecutiveSameToolCount = 0;

  const workingMessages: ChatMessage[] = [...params.messages];
  const totalUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0
  };

  const sanitizeObservation = (text: string): string =>
    params.vault && typeof params.vault.redactSecrets === 'function'
      ? params.vault.redactSecrets(text)
      : redactSecrets(text);

  const accumulateUsage = (u?: AgentToolLoopResult['usage']) => {
    if (!u) return;
    if (typeof u.inputTokens === 'number') totalUsage.inputTokens += u.inputTokens;
    if (typeof u.outputTokens === 'number') totalUsage.outputTokens += u.outputTokens;
    if (typeof u.totalTokens === 'number') totalUsage.totalTokens += u.totalTokens;
    if (typeof u.costUsd === 'number') totalUsage.costUsd += u.costUsd;
  };

  for (let step = 0; step < maxSteps; step++) {
    if (params.signal?.aborted) {
      return {
        success: false,
        error: 'Turn cancelled.',
        usage: totalUsage,
        savedAttachments
      };
    }
    const browserStatus = manager.getStatus(scopeKey);
    const vaultEntries = params.vault?.listCredentials?.() ?? [];
    if (usedBrowserTool) {
      usedTools.add('browser_open');
    }
    const activePacks = resolveActiveCapabilityPacks({
      messages: workingMessages,
      browserIsRunning: browserStatus.isRunning,
      usedTools,
      allowAutoOpenBrowserUi: allowAutoOpenUi,
      enabledPacks: params.enabledCapabilityPacks,
      disabledPacks: params.disabledCapabilityPacks
    });
    const includeBrowserTools = activePacks.has('browser');
    const includeCreativeMediaPack = activePacks.has('creative_media');
    const includeCodeSandboxPack = activePacks.has('code_sandbox');
    const activeWorkspaceRoot = params.workspaceRoot ?? params.dataRoot;
    const availableAgentsList =
      params.availableAgents && params.availableAgents.length > 0
        ? params.availableAgents.map((a) => `${a.name} (id: ${a.id})`).join(', ')
        : '';
    const githubSkillHint =
      'When the user asks to install a skill or repository from GitHub (e.g. https://github.com/owner/repo), NEVER fetch files one by one with `web_fetch_doc` + `workspace_write_file`. Instead, use `install_github_skill`. If the user has not specified whether to install the skill for the entire workspace/channel or for a specific agent, FIRST call `ask_user_question` to ask them to choose between "Entire workspace (all agents / channel)" or a specific agent from the available agents' +
      (availableAgentsList ? `: ${availableAgentsList}.` : '.') +
      ' Once the target is known, call `install_github_skill` with `repo_url`, `target_scope`, and (if agent-specific) `target_agent_name` or `target_agent_id`.';
    const workspaceFileHint =
      params.enableWorkspaceFiles && activeWorkspaceRoot
        ? 'When the user asks to send/share workspace files without specifying format, use `ask_user_question` to ask whether they want inline code/text in chat or downloadable raw file(s)/ZIP; use `workspace_send_file` to attach raw file(s) or auto-zipped multi-file bundles. NEVER upload workspace files or user data to third-party paste or file-sharing websites (e.g. Pastebin, transfer.sh); always attach directly via `workspace_send_file`.'
        : '';

    if (params.mcpManager && typeof params.mcpManager.ensureConnected === 'function') {
      await params.mcpManager.ensureConnected();
    }

    const externalToolProvider = getExternalToolProvider();
    const providerToolSpecs = externalToolProvider
      ? await externalToolProvider
          .listToolsForContext({
            workspaceRoot: params.dataRoot ?? params.workspaceRoot,
            userId: params.ownerUserId
          })
          .catch(() => [])
      : [];
    const providerOpenAITools = providerToolSpecs.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema
      }
    }));
    const providerToolNames = new Set(providerToolSpecs.map((t) => t.name));

    const connectedToolsHint = buildConnectedToolsPromptHint({
      mcpManager: params.mcpManager,
      connectorManager: params.connectorManager,
      extraTools: providerOpenAITools
    });
    const workspaceChannelHint = params.db
      ? 'When the user asks to create a new channel, FIRST inspect existing agents and channels using `list_workspace_agents` and `list_channels` to avoid duplicates and verify exact agent names, then call `create_channel` (which pauses for explicit user approval before writing).'
      : '';
    const connectedIdeNodes =
      params.ideBridgeHub && params.ideWorkspaceId
        ? params.ideBridgeHub.listNodes(params.ideWorkspaceId)
        : [];
    const activeIdeNode =
      (params.preferredIdeDeviceId?.trim()
        ? connectedIdeNodes.find((n) => n.deviceId === params.preferredIdeDeviceId?.trim())
        : undefined) || connectedIdeNodes[0];
    const cachedInstructionDoc = getCachedIdeInstructionDoc(params.db, activeIdeNode?.rootPath);
    const ideBridgeHint = buildIdeBridgeSystemPrompt(
      connectedIdeNodes,
      params.preferredIdeDeviceId,
      cachedInstructionDoc
    );
    const toolInstructions = [
      ideBridgeHint,
      includeBrowserTools
        ? buildBrowserToolsSystemPrompt(browserStatus, vaultEntries)
        : 'Use `ask_user_question` when offering choices or asking confirmation.',
      workspaceFileHint,
      workspaceChannelHint,
      githubSkillHint,
      connectedToolsHint
    ]
      .filter(Boolean)
      .join('\n');
    const composedSystemPrompt = [params.systemPrompt, toolInstructions]
      .filter(Boolean)
      .join('\n\n');

    const discoveredSkills = params.agentId
      ? discoverAgentSkills(params.agentId, params.dataRoot).filter((s) => s.enabled)
      : [];
    const hasSkills = discoveredSkills.length > 0;
    const hasSkillScripts = discoveredSkills.some((s) => s.scripts.length > 0);
    const allowedSet =
      Array.isArray(params.allowedTools) && params.allowedTools.length > 0
        ? new Set(params.allowedTools.map((n) => n.trim()))
        : null;
    if (allowedSet) {
      if (
        allowedSet.has('workspace_read_file') ||
        allowedSet.has('workspace_write_file') ||
        allowedSet.has('workspace_list_files')
      ) {
        allowedSet.add('workspace_patch_file');
        allowedSet.add('workspace_search_files');
        allowedSet.add('workspace_send_file');
        allowedSet.add('install_github_skill');
        allowedSet.add('list_workspace_agents');
        allowedSet.add('list_channels');
        allowedSet.add('create_channel');
        allowedSet.add('ide_list_files');
        allowedSet.add('ide_read_file');
        allowedSet.add('ide_search_code');
        allowedSet.add('ide_edit_file');
        allowedSet.add('ide_run_command');
        allowedSet.add('ide_open_folder');
        allowedSet.add('ide_find_instruction_file');
        allowedSet.add('ide_capture_screenshot');
      }
      if (allowedSet.has('browser_open') || allowedSet.has('browser_click')) {
        allowedSet.add('browser_press_key');
      }
    }
    const deniedSet =
      Array.isArray(params.deniedTools) && params.deniedTools.length > 0
        ? new Set(params.deniedTools.map((n) => n.trim()))
        : null;

    const rawActiveTools = [
      ...WEB_SEARCH_OPENAI_TOOLS,
      ...TODO_LIST_OPENAI_TOOLS,
      ...(includeBrowserTools ? BROWSER_OPENAI_TOOLS : []),
      ...(includeCreativeMediaPack ? CREATIVE_MEDIA_OPENAI_TOOLS : []),
      ...(includeCodeSandboxPack && activeWorkspaceRoot ? SANDBOX_EXEC_OPENAI_TOOLS : []),
      ...(params.memoryStore && params.agentId ? MEMORY_OPENAI_TOOLS : []),
      ...(params.db && params.agentId ? CRONJOB_OPENAI_TOOLS : []),
      ...(params.db ? SESSION_SEARCH_OPENAI_TOOLS : []),
      ...(params.db ? WORKSPACE_CHANNEL_OPENAI_TOOLS : []),
      ...(params.onAskTeammate || params.onHandoffToChannel ? ORCHESTRATION_OPENAI_TOOLS : []),
      ...(params.onChannelAssign || params.onChannelReply || params.onChannelTransfer
        ? CHANNEL_COLLABORATION_OPENAI_TOOLS
        : []),
      ...(params.enableArtifacts && (params.onSaveArtifact || params.onReadArtifact) ? ARTIFACT_OPENAI_TOOLS : []),
      ...(params.enableWorkspaceFiles && activeWorkspaceRoot ? WORKSPACE_FILE_OPENAI_TOOLS : []),
      ...(connectedIdeNodes.length > 0 ? IDE_BRIDGE_OPENAI_TOOLS : []),
      ...GITHUB_SKILL_INSTALLER_OPENAI_TOOLS,
      ...(params.agentId ? SKILL_MANAGE_OPENAI_TOOLS : []),
      ...(hasSkills ? SKILL_OPENAI_TOOLS : []),
      ...(hasSkillScripts ? SKILL_SCRIPT_OPENAI_TOOLS : []),
      ...(params.onAskUserQuestion ? INTERACTIVE_QUESTION_OPENAI_TOOLS : []),
      ...(params.mcpManager ? params.mcpManager.getOpenAIToolDefinitions() : []),
      ...(params.connectorManager ? params.connectorManager.getOpenAIToolDefinitions() : []),
      ...providerOpenAITools
    ];
    const ideFilteredTools = filterToolsForIdeMode(rawActiveTools, connectedIdeNodes);
    const activeTools = ideFilteredTools.filter((tool) => {
      const name = tool.function.name;
      if (deniedSet?.has(name)) return false;
      if (
        !checkRoleToolPolicy({
          workspaceRoot: params.dataRoot ?? params.workspaceRoot,
          role: params.actorRole,
          toolName: name
        }).allowed
      ) {
        return false;
      }
      if (name === 'ask_user_question' && params.onAskUserQuestion) return true;
      if (name.startsWith('ide_') && connectedIdeNodes.length > 0) return true;
      if (providerToolNames.has(name)) return true;
      if (allowedSet && !allowedSet.has(name)) return false;
      return true;
    });

    const completion = await params.runCompletion(
      params.model,
      composedSystemPrompt,
      workingMessages,
      activeTools
    );
    accumulateUsage(completion.usage);

    const nativeCalls: ParsedToolCall[] = Array.isArray(completion.toolCalls)
      ? completion.toolCalls.map((tc, idx) => ({
          id: tc.id || `call_${step}_${idx}`,
          name: tc.name,
          arguments: tc.arguments || {}
        }))
      : [];

    if (!completion.success || (!completion.content && nativeCalls.length === 0)) {
      return {
        success: false,
        error: completion.error || 'Model completion failed.',
        usage: totalUsage,
        savedAttachments
      };
    }

    const { toolCalls: textCalls, cleanText } = parseToolCalls(completion.content || '');
    const toolCalls = nativeCalls.length > 0 ? nativeCalls : textCalls;
    if (toolCalls.length === 0) {
      return {
        success: true,
        content: cleanText,
        usage: totalUsage,
        savedAttachments
      };
    }

    if (isTurnTokenBudgetExceeded(totalUsage.totalTokens)) {
      return {
        success: true,
        content:
          cleanText ||
          'Stopped further tool steps because this turn reached its safety token budget. Ask me to continue if you want another step.',
        usage: totalUsage,
        savedAttachments
      };
    }

    const observationParts: string[] = [];
    const nativeToolResults: Array<{ callId: string; name: string; content: string }> = [];
    let latestScreenshotDataUrl: string | undefined;

    for (const call of toolCalls) {
      if (params.signal?.aborted) {
        return {
          success: false,
          error: 'Turn cancelled.',
          usage: totalUsage,
          savedAttachments
        };
      }
      const args = call.arguments || {};
      const recordObservation = (obs: string) => {
        const safeObs = sanitizeObservation(obs);
        observationParts.push(safeObs);
        if (call.id) {
          nativeToolResults.push({ callId: call.id, name: call.name, content: safeObs });
        }
      };

      const rolePolicy = checkRoleToolPolicy({
        workspaceRoot: params.dataRoot ?? params.workspaceRoot,
        role: params.actorRole,
        toolName: call.name
      });
      if (!rolePolicy.allowed) {
        recordObservation(
          `[${call.name}] Blocked by role policy: ${rolePolicy.reason || 'Insufficient role permissions for this tool.'}`
        );
        continue;
      }

      const rawAgentApproval = params.agentId
        ? params.db?.getWorkspaceState?.(`agent.approvalMode.${params.agentId}`)
        : null;
      const storedApprovalMode =
        params.approvalMode ??
        (rawAgentApproval === 'full' || rawAgentApproval === 'ask'
          ? rawAgentApproval
          : params.db?.getWorkspaceState?.('chat.approvalMode') === 'full'
            ? 'full'
            : 'ask');
      const policy = evaluateLiveToolCall(call.name, args, {
        agentId: params.agentId,
        allowedTools:
          call.name === 'ask_user_question' && params.onAskUserQuestion
            ? undefined
            : params.allowedTools,
        deniedTools: params.deniedTools,
        workspaceRoot: params.workspaceRoot ?? params.dataRoot,
        approvalMode: storedApprovalMode,
        autoApproveAsk: Boolean(params.autoApproveAsk) || storedApprovalMode === 'full',
        allowRegisteredMcpTool: Boolean(
          params.mcpManager?.hasTool(call.name) ||
            params.connectorManager?.hasTool(call.name) ||
            providerToolNames.has(call.name)
        )
      });
      if (!policy.allowed) {
        if (policy.requiresApproval && params.onRequestApproval) {
          const approved = await params.onRequestApproval({
            toolName: call.name,
            arguments: args,
            argumentsHash: policy.argumentsHash,
            reason: policy.message
          });
          if (!approved) {
            recordObservation(
              `[${call.name}] Approval denied by user (${policy.reasonCode}): ${policy.message}`
            );
            continue;
          }
        } else {
          recordObservation(
            `[${call.name}] Blocked by tool policy (${policy.reasonCode}): ${policy.message}`
          );
          continue;
        }
      }

      const readSig = READ_ONLY_DEDUP_TOOLS.has(call.name)
        ? `${call.name}:${JSON.stringify(args)}`
        : '';
      if (readSig && executedReadSignatures.has(readSig)) {
        recordObservation(
          `[${call.name}] Already executed with identical arguments in this turn. Reuse your previous findings instead of repeating the same read.`
        );
        continue;
      }

      params.onToolStep?.(formatToolStepLabel(call.name, args), { toolName: call.name });
      if (call.name.startsWith('browser_')) {
        usedBrowserTool = true;
      }
      const runStepId = params.onStepStart?.(call.name, args);
      const prevObsCount = observationParts.length;
      try {
        const browserOutcome = await executeBrowserTool({
          toolName: call.name,
          args,
          manager,
          profileDir,
          scopeKey,
          conversationId: params.conversationId,
          dataRoot: params.dataRoot,
          allowAutoOpenUi,
          messages: params.messages,
          vault: params.vault,
          savedAttachments,
          onBrowserEvent: params.onBrowserEvent,
          signal: params.signal
        });

        if (browserOutcome.handled) {
          if (browserOutcome.screenshotDataUrl) {
            latestScreenshotDataUrl = browserOutcome.screenshotDataUrl;
          }
          if (browserOutcome.observation) {
            observationParts.push(sanitizeObservation(browserOutcome.observation));
          }
        } else {
          const ideOutcome = await executeIdeBridgeTool({
            toolName: call.name,
            args,
            conversationId: params.conversationId,
            ideBridgeHub: params.ideBridgeHub,
            ideWorkspaceId: params.ideWorkspaceId,
            preferredIdeDeviceId: params.preferredIdeDeviceId,
            db: params.db,
            dataRoot: params.dataRoot,
            savedAttachments
          });
          if (ideOutcome.handled) {
            if (ideOutcome.observation) {
              observationParts.push(sanitizeObservation(ideOutcome.observation));
            }
          } else {
          const workspaceOutcome = await executeWorkspaceOrSkillTool({
            toolName: call.name,
            args,
            rawCallArgs: call.arguments,
            params,
            usedTools,
            savedAttachments
          });
          if (workspaceOutcome.handled) {
            if (workspaceOutcome.observation) {
              observationParts.push(sanitizeObservation(workspaceOutcome.observation));
            }
          } else {
            const collabOutcome = await executeCollaborationTool({
              toolName: call.name,
              args,
              cleanText,
              totalUsage,
              savedAttachments,
              onAskTeammate: params.onAskTeammate,
              onHandoffToChannel: params.onHandoffToChannel,
              onChannelAssign: params.onChannelAssign,
              onChannelReply: params.onChannelReply,
              onChannelTransfer: params.onChannelTransfer,
              onAskUserQuestion: params.onAskUserQuestion
            });
            if (collabOutcome.handled) {
              if (collabOutcome.earlyReturn) {
                params.onStepComplete?.(runStepId, 'completed');
                return collabOutcome.earlyReturn;
              }
              if (collabOutcome.observation) {
                observationParts.push(sanitizeObservation(collabOutcome.observation));
              }
            } else {
              const extObs = await executeExternalAppTool({
                toolName: call.name,
                args,
                mcpManager: params.mcpManager,
                connectorManager: params.connectorManager,
                extraToolExecutor:
                  externalToolProvider && providerToolNames.has(call.name)
                    ? (name, toolArgs) =>
                        externalToolProvider.executeTool({
                          workspaceRoot: params.dataRoot ?? params.workspaceRoot,
                          userId: params.ownerUserId,
                          toolName: name,
                          args: toolArgs
                        })
                    : undefined
              });
              observationParts.push(sanitizeObservation(extObs));
            }
          }
          }
        }

        const addedObs = observationParts.slice(prevObsCount).join('\n');
        if (call.id && addedObs) {
          nativeToolResults.push({ callId: call.id, name: call.name, content: addedObs });
        }
        if (readSig) {
          executedReadSignatures.add(readSig);
          if (call.id) {
            readSigByToolCallId.set(call.id, readSig);
          }
        }
        params.onCheckpointStep?.({
          toolName: call.name,
          argsSummary: JSON.stringify(args || {}),
          resultSummary: observationParts.slice(prevObsCount).join('\n'),
          lastPartialText: cleanText || undefined
        });
        params.onStepComplete?.(runStepId, 'completed');
      } catch (toolErr) {
        const errMsg = `[${call.name}] Error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
        recordObservation(errMsg);
        params.onStepComplete?.(runStepId, 'failed');
      }
    }

    if (nativeCalls.length > 0 && nativeToolResults.length > 0) {
      workingMessages.push({
        role: 'assistant',
        content: completion.content?.trim() || null,
        tool_calls: nativeCalls.map((c, idx) => ({
          id: c.id || `call_${step}_${idx}`,
          type: 'function',
          function: {
            name: c.name,
            arguments: JSON.stringify(c.arguments || {})
          }
        }))
      });
      for (const tr of nativeToolResults) {
        workingMessages.push({
          role: 'tool',
          tool_call_id: tr.callId,
          name: tr.name,
          content: tr.content
        });
      }
      if (latestScreenshotDataUrl) {
        workingMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: '[Browser Screenshot]' },
            { type: 'image_url', image_url: { url: latestScreenshotDataUrl } }
          ] as any
        });
      }
    } else {
      workingMessages.push({
        role: 'assistant',
        content:
          completion.content?.trim() ||
          `Calling ${toolCalls.map((c) => c.name).join(', ')}...`
      });

      const obsText = `[Tool Observation]\n${observationParts.join('\n\n')}\n\nNow respond directly to the user in natural language matching the user's language based on the [Tool Observation] above (or call the next tool if needed). NEVER output "[Executed tools: ...]", "Calling ...", internal tool names (such as web_search, browser_open, sandbox_exec), or raw technical error strings (such as "fetch failed" or "ECONNREFUSED"); explain any issue naturally.`;
      if (latestScreenshotDataUrl) {
        workingMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: obsText },
            { type: 'image_url', image_url: { url: latestScreenshotDataUrl } }
          ] as any
        });
      } else {
        workingMessages.push({
          role: 'user',
          content: obsText
        });
      }
    }

    pruneStaleBrowserContext(workingMessages);
    pruneStaleToolResults(
      workingMessages as unknown as Array<Record<string, unknown>>,
      4,
      executedReadSignatures,
      readSigByToolCallId
    );

    const stepToolSignature = toolCalls
      .map((c) => `${c.name}:${JSON.stringify(c.arguments || {})}`)
      .join('|');
    if (stepToolSignature && stepToolSignature === lastToolSignature) {
      consecutiveSameToolCount += 1;
    } else {
      lastToolSignature = stepToolSignature;
      consecutiveSameToolCount = 1;
    }

    if (consecutiveSameToolCount >= 3) {
      workingMessages.push({
        role: 'user',
        content:
          '[System Notice]: You have repeated the exact same tool call 3 times in a row. Stop repeating it immediately. Either try a different approach or respond directly to the user summarizing what you completed and what blocked you.'
      });
    }

    if (step === maxSteps - 1 && cleanText) {
      return {
        success: true,
        content: cleanText,
        usage: totalUsage,
        savedAttachments
      };
    }
  }

  if (!params.signal?.aborted) {
    try {
      workingMessages.push({
        role: 'user',
        content:
          'You have reached the maximum tool execution steps for this turn. Do not call any more tools. Respond directly to the user summarizing clearly what you have completed, any files you created or sent, and what remains if anything was blocked.'
      });
      const summaryCompletion = await params.runCompletion(
        params.model,
        params.systemPrompt,
        workingMessages,
        undefined
      );
      accumulateUsage(summaryCompletion.usage);
      const summaryText = parseToolCalls(summaryCompletion.content || '').cleanText.trim();
      if (summaryCompletion.success && summaryText) {
        return {
          success: true,
          content: summaryText,
          usage: totalUsage,
          savedAttachments
        };
      }
    } catch {
      // Fall through to safe fallback below
    }
  }

  return {
    success: true,
    content: usedBrowserTool
      ? 'Finished browser action. Check the Live Browser panel for results.'
      : 'I completed the tool steps for this request. Let me know if you want me to continue or send any remaining files.',
    usage: totalUsage,
    savedAttachments
  };
}
