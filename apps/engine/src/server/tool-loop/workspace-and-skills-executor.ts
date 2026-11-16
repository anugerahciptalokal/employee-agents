import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import { getDataLayoutPaths } from '../../core/data-root';
import { executeSkillManageTool, loadSkillContent } from '../agent-skills';
import { installSkillsFromGitHub } from '../github-skill-installer';
import { executeSkillScript } from '../skill-execution-sandbox';
import { executeWorkspaceFileTool, sendWorkspaceFilesAsAttachment } from '../workspace-file-tools';
import { fetchDocumentationUrl } from './browser-media-and-docs';
import { executeCreativeMediaTool } from './creative-media-tools';
import { executeCronjobTool } from './cronjob-tool';
import { executeMemoryToolCall } from './memory-tool-executor';
import { executeSandboxExecTool } from './sandbox-exec-tool';
import { executeSessionSearchTool } from './session-search-tool';
import { executeTodoListTool } from './todo-list-tool';
import { executeWebSearchTool } from './web-search-tool';
import type { AgentToolLoopParams, SavedMediaAttachment } from './types';

export const GITHUB_SKILL_INSTALLER_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'install_github_skill',
      description:
        'Download a public GitHub repository tarball and auto-detect/install all SKILL.md skills into either the entire workspace (all agents/channels) or a specific agent.',
      parameters: {
        type: 'object',
        properties: {
          repo_url: {
            type: 'string',
            description: 'GitHub repository URL (e.g. https://github.com/miqdadbadjuber/anti-slop)'
          },
          target_scope: {
            type: 'string',
            enum: ['workspace', 'agent'],
            description: 'Use "workspace" for all agents/channels, or "agent" for a specific agent.'
          },
          target_agent_id: {
            type: 'string',
            description: 'Exact agent ID when target_scope is "agent".'
          },
          target_agent_name: {
            type: 'string',
            description: 'Exact agent name when target_scope is "agent".'
          }
        },
        required: ['repo_url', 'target_scope']
      }
    }
  }
];

export const WORKSPACE_CHANNEL_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_workspace_agents',
      description:
        'List all AI agents currently available in this workspace so you know exact agent names and IDs before creating a channel.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_channels',
      description:
        'List all existing group channels in this workspace to avoid creating duplicate channels.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_chat_attachments',
      description:
        'List uploaded chat and workspace attachment files (images, audio, video, documents) along with their permanent public HTTP URLs ready to pass to external tools like Visualin or MCP tools.',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['conversation', 'workspace'],
            description: 'Defaults to "conversation" (current chat attachments first, falling back to workspace attachments). Use "workspace" to list all uploaded attachments across the workspace.'
          },
          limit: {
            type: 'number',
            description: 'Maximum number of attachment files to return (default 15, max 40).'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_channel',
      description:
        'Propose creating a new collaborative group channel in this workspace. Always requires explicit user approval before creation.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Channel name (e.g. "Marketing Squad" or "Release War Room").'
          },
          description: {
            type: 'string',
            description: 'Optional channel purpose or operating instructions.'
          },
          agent_names: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional list of agent names or IDs to include in the channel. Defaults to the current agent if omitted.'
          },
          leader_agent: {
            type: 'string',
            description: 'Optional agent name or ID to assign as the channel leader.'
          }
        },
        required: ['name']
      }
    }
  }
];

export interface WorkspaceOrSkillExecutionInput {
  toolName: string;
  args: Record<string, unknown>;
  rawCallArgs: Record<string, unknown>;
  params: AgentToolLoopParams;
  usedTools: Set<string>;
  savedAttachments: SavedMediaAttachment[];
}

export async function executeWorkspaceOrSkillTool(
  input: WorkspaceOrSkillExecutionInput
): Promise<{ handled: boolean; observation?: string }> {
  const { toolName, args, rawCallArgs, params, usedTools, savedAttachments } = input;

  switch (toolName) {
    case 'web_fetch_doc': {
      const docUrl = typeof args.url === 'string' ? args.url : '';
      const docObs = await fetchDocumentationUrl({
        url: docUrl,
        offset: args.offset,
        maxChars: args.maxChars
      });
      return { handled: true, observation: docObs };
    }
    case 'load_skill': {
      const skillName = typeof args.skill_name === 'string' ? args.skill_name.trim() : '';
      const referenceName =
        typeof args.reference_name === 'string' ? args.reference_name.trim() : undefined;
      if (!params.agentId || !skillName) {
        return { handled: true, observation: '[load_skill] Error: agentId and skill_name are required.' };
      }
      const loaded = loadSkillContent(params.agentId, skillName, params.dataRoot, referenceName);
      return {
        handled: true,
        observation: loaded
          ? `[load_skill ${skillName}] ${loaded}`
          : `[load_skill ${skillName}] Error: Skill or reference not found.`
      };
    }
    case 'run_skill_script': {
      const skillName = typeof args.skill_name === 'string' ? args.skill_name.trim() : '';
      const scriptName = typeof args.script_name === 'string' ? args.script_name.trim() : '';
      const scriptArgs = Array.isArray(args.args)
        ? args.args.filter((a): a is string => typeof a === 'string')
        : [];
      if (!params.agentId || !skillName || !scriptName) {
        return {
          handled: true,
          observation: '[run_skill_script] Error: agentId, skill_name, and script_name are required.'
        };
      }
      const scriptRes = await executeSkillScript({
        agentId: params.agentId,
        skillName,
        scriptName,
        args: scriptArgs,
        dataRoot: params.dataRoot,
        signal: params.signal
      });
      return {
        handled: true,
        observation: scriptRes.success
          ? `[run_skill_script ${skillName}/${scriptName}] ${scriptRes.stdout}`
          : `[run_skill_script ${skillName}/${scriptName}] Error: ${scriptRes.error}`
      };
    }
    case 'remember':
    case 'search_memories':
    case 'forget_memory': {
      if (!params.memoryStore || !params.agentId) {
        return {
          handled: true,
          observation: `[${toolName}] Error: long-term memory store is not configured.`
        };
      }
      const memOutcome = executeMemoryToolCall({
        toolName,
        args: rawCallArgs,
        agentId: params.agentId,
        memoryStore: params.memoryStore,
        turnId: params.turnId,
        dataRoot: params.dataRoot
      });
      return {
        handled: true,
        observation: memOutcome.ok
          ? `[${toolName}] ${JSON.stringify(memOutcome.result)}`
          : `[${toolName}] Error: ${memOutcome.error}`
      };
    }
    case 'save_artifact': {
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const fileName = typeof args.file_name === 'string' ? args.file_name.trim() : '';
      const content = typeof args.content === 'string' ? args.content : '';
      const mimeType = typeof args.mime_type === 'string' ? args.mime_type.trim() : undefined;
      if (!params.onSaveArtifact) {
        return { handled: true, observation: '[save_artifact] Error: artifact store is unavailable.' };
      }
      if (!fileName || !content) {
        return {
          handled: true,
          observation: '[save_artifact] Error: file_name and content are required.'
        };
      }
      const saved = params.onSaveArtifact({
        title: title || fileName,
        fileName,
        content,
        mimeType
      });
      return {
        handled: true,
        observation: `[save_artifact] Saved artifact (${saved.id}) at ${saved.relativePath}.`
      };
    }
    case 'read_artifact': {
      const artifactId = typeof args.artifact_id === 'string' ? args.artifact_id.trim() : '';
      if (!params.onReadArtifact) {
        return { handled: true, observation: '[read_artifact] Error: artifact reader is unavailable.' };
      }
      if (!artifactId) {
        return { handled: true, observation: '[read_artifact] Error: artifact_id is required.' };
      }
      const found = params.onReadArtifact(artifactId);
      if (!found) {
        return { handled: true, observation: `[read_artifact] Error: artifact "${artifactId}" not found.` };
      }
      return {
        handled: true,
        observation: `[read_artifact ${found.record.id}] ${found.record.title} (${found.record.fileName})\n${found.content}`
      };
    }
    case 'workspace_read_file':
    case 'workspace_write_file':
    case 'workspace_patch_file':
    case 'workspace_search_files':
    case 'workspace_list_files': {
      const root = params.workspaceRoot ?? params.dataRoot;
      if (!params.enableWorkspaceFiles || !root) {
        return {
          handled: true,
          observation: `[${toolName}] Error: workspace file tools are not enabled for this turn.`
        };
      }
      return {
        handled: true,
        observation: executeWorkspaceFileTool({
          toolName,
          args,
          workspaceRoot: root,
          quotaRoot: params.dataRoot
        })
      };
    }
    case 'web_search': {
      usedTools.add('web_search');
      const searchRes = await executeWebSearchTool({
        query: typeof args.query === 'string' ? args.query : '',
        maxResults: typeof args.max_results === 'number' ? args.max_results : undefined,
        vault: params.vault,
        isMultiTenant: Boolean(params.ownerUserId)
      });
      return { handled: true, observation: searchRes.output };
    }
    case 'todo_list': {
      usedTools.add('todo_list');
      return {
        handled: true,
        observation: executeTodoListTool({
          conversationId: params.conversationId,
          ownerUserId: params.ownerUserId,
          args
        })
      };
    }
    case 'cronjob_manage': {
      usedTools.add('cronjob_manage');
      if (!params.db || !params.agentId) {
        return {
          handled: true,
          observation: '[cronjob_manage] Error: workspace scheduler is unavailable.'
        };
      }
      const cronRes = executeCronjobTool({
        db: params.db,
        agentId: params.agentId,
        workspaceRoot: params.dataRoot ?? params.workspaceRoot,
        args
      });
      return { handled: true, observation: cronRes.output };
    }
    case 'session_search': {
      usedTools.add('session_search');
      if (!params.db) {
        return {
          handled: true,
          observation: '[session_search] Error: conversation database is unavailable.'
        };
      }
      const sessRes = executeSessionSearchTool({
        db: params.db,
        currentConversationId: params.conversationId,
        agentId: params.agentId,
        workspaceRoot: params.dataRoot ?? params.workspaceRoot,
        args
      });
      return { handled: true, observation: sessRes.output };
    }
    case 'skill_manage': {
      usedTools.add('skill_manage');
      if (!params.agentId) {
        return { handled: true, observation: '[skill_manage] Error: agentId is required.' };
      }
      const skillRes = executeSkillManageTool({
        agentId: params.agentId,
        dataRoot: params.dataRoot,
        ownerUserId: params.ownerUserId,
        args
      });
      return { handled: true, observation: skillRes.output };
    }
    case 'sandbox_exec': {
      usedTools.add('sandbox_exec');
      const root = params.workspaceRoot ?? params.dataRoot;
      if (!root) {
        return { handled: true, observation: '[sandbox_exec] Error: workspace root is unavailable.' };
      }
      const execRes = await executeSandboxExecTool({
        workspaceRoot: root,
        quotaRoot: params.dataRoot,
        args,
        tenantIdentity: params.ownerUserId ? { ownerUserId: params.ownerUserId } : undefined,
        isMultiTenant: Boolean(params.ownerUserId),
        signal: params.signal
      });
      return { handled: true, observation: execRes.output };
    }
    case 'image_generate':
    case 'vision_analyze':
    case 'text_to_speech': {
      usedTools.add(toolName);
      const root = params.workspaceRoot ?? params.dataRoot ?? process.cwd();
      const mediaRes = await executeCreativeMediaTool({
        toolName,
        args,
        conversationId: params.conversationId,
        workspaceRoot: root,
        dataRoot: params.dataRoot,
        providerConfig: params.creativeMediaConfig,
        vault: params.vault,
        isMultiTenant: Boolean(params.ownerUserId)
      });
      if (mediaRes.attachment) {
        savedAttachments.push(mediaRes.attachment);
      }
      return { handled: true, observation: mediaRes.output };
    }
    case 'workspace_send_file': {
      const root = params.workspaceRoot ?? params.dataRoot;
      if (!params.enableWorkspaceFiles || !root) {
        return {
          handled: true,
          observation: '[workspace_send_file] Error: workspace file tools are disabled.'
        };
      }
      const rawPaths = Array.isArray(args.paths)
        ? args.paths.filter((p): p is string => typeof p === 'string')
        : typeof args.path === 'string'
        ? [args.path]
        : [];
      const zipName = typeof args.zip_name === 'string' ? args.zip_name : undefined;
      const sendRes = sendWorkspaceFilesAsAttachment({
        paths: rawPaths,
        zipName,
        workspaceRoot: root,
        conversationId: params.conversationId,
        dataRoot: params.dataRoot
      });
      if (sendRes.attachment) {
        savedAttachments.push(sendRes.attachment);
      }
      return {
        handled: true,
        observation: `[workspace_send_file] ${sendRes.ok ? 'OK' : 'FAILED'}: ${sendRes.message}`
      };
    }
    case 'install_github_skill': {
      const repoUrl = typeof args.repo_url === 'string' ? args.repo_url.trim() : '';
      const rawScope =
        typeof args.target_scope === 'string' ? args.target_scope.trim().toLowerCase() : 'workspace';
      const targetScope: 'workspace' | 'agent' = rawScope === 'agent' ? 'agent' : 'workspace';
      let resolvedAgentId = typeof args.target_agent_id === 'string' ? args.target_agent_id.trim() : '';
      const targetAgentName = typeof args.target_agent_name === 'string' ? args.target_agent_name.trim() : '';
      if (targetScope === 'agent' && !resolvedAgentId && targetAgentName && params.availableAgents) {
        const matched = params.availableAgents.find(
          (a) =>
            a.name.toLowerCase() === targetAgentName.toLowerCase() ||
            a.id.toLowerCase() === targetAgentName.toLowerCase()
        );
        if (matched) {
          resolvedAgentId = matched.id;
        }
      }
      if (targetScope === 'agent' && !resolvedAgentId && params.agentId) {
        resolvedAgentId = params.agentId;
      }
      const installRes = await installSkillsFromGitHub({
        repoUrl,
        targetScope,
        agentId: targetScope === 'agent' ? resolvedAgentId : undefined,
        ownerUserId: params.ownerUserId,
        dataRoot: params.dataRoot
      });
      return {
        handled: true,
        observation: `[install_github_skill] ${installRes.ok ? 'OK' : 'FAILED'}: ${installRes.message}`
      };
    }
    case 'list_workspace_agents': {
      if (!params.db) {
        return {
          handled: true,
          observation: '[list_workspace_agents] FAILED: Workspace database is unavailable.'
        };
      }
      const agents = params.db.getAllAgents();
      if (agents.length === 0) {
        return {
          handled: true,
          observation: '[list_workspace_agents] No agents exist in this workspace yet.'
        };
      }
      const lines = agents.map((a) => {
        const summary = (a.systemPrompt || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        return `- ${a.name} (id: ${a.id})${summary ? `: ${summary}` : ''}`;
      });
      return {
        handled: true,
        observation: `[list_workspace_agents] Found ${agents.length} agent(s):\n${lines.join('\n')}`
      };
    }
    case 'list_chat_attachments': {
      const requestedScope = args.scope === 'workspace' ? 'workspace' : 'conversation';
      const maxItems =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(40, Math.floor(args.limit)))
          : 15;
      const entries: Array<{ relPath: string; source: string; mtimeMs: number }> = [];
      const seen = new Set<string>();

      const pushPath = (rawRel: string, source: string, mtimeMs = Date.now()) => {
        const clean = rawRel.trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        entries.push({ relPath: clean, source, mtimeMs });
      };

      if (params.db && params.conversationId) {
        const msgs = params.db.getMessages(params.conversationId).slice(-60).reverse();
        for (const m of msgs) {
          if (m.attachmentPath) {
            pushPath(m.attachmentPath, 'conversation', m.createdAt || Date.now());
          }
        }
      }

      if ((requestedScope === 'workspace' || entries.length === 0) && params.dataRoot) {
        const layout = getDataLayoutPaths(params.dataRoot);
        const roots = [layout.attachmentsDir];
        const diskEntries: Array<{ relPath: string; mtimeMs: number }> = [];
        for (const rootDir of roots) {
          if (!existsSync(rootDir)) continue;
          const stack = [rootDir];
          while (stack.length > 0 && diskEntries.length < 120) {
            const current = stack.pop()!;
            let dirItems: import('node:fs').Dirent[] = [];
            try {
              dirItems = readdirSync(current, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const item of dirItems) {
              const abs = join(current, item.name);
              if (item.isDirectory()) {
                stack.push(abs);
              } else if (item.isFile()) {
                try {
                  const st = statSync(abs);
                  const relInside = relative(rootDir, abs).replace(/\\/g, '/');
                  diskEntries.push({ relPath: `attachments/${relInside}`, mtimeMs: st.mtimeMs });
                } catch {
                  // Ignore unreadable entries
                }
              }
            }
          }
        }
        diskEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const d of diskEntries) {
          pushPath(d.relPath, 'workspace', d.mtimeMs);
        }
      }

      if (entries.length === 0) {
        return {
          handled: true,
          observation: '[list_chat_attachments] No uploaded chat or workspace attachments found.'
        };
      }

      const lines = entries.slice(0, maxItems).map((item) => {
        const publicUrl = params.resolvePublicAttachmentUrl?.(item.relPath);
        return publicUrl
          ? `- (${item.source}) path="${item.relPath}" | publicUrl="${publicUrl}"`
          : `- (${item.source}) path="${item.relPath}"`;
      });
      return {
        handled: true,
        observation: `[list_chat_attachments] Found ${lines.length} attachment(s):\n${lines.join('\n')}`
      };
    }
    case 'list_channels': {
      if (!params.db) {
        return {
          handled: true,
          observation: '[list_channels] FAILED: Workspace database is unavailable.'
        };
      }
      const channels = params.db.getAllChannels();
      if (channels.length === 0) {
        return {
          handled: true,
          observation: '[list_channels] No channels exist in this workspace yet.'
        };
      }
      const agentsById = new Map(params.db.getAllAgents().map((a) => [a.id, a.name]));
      const lines = channels.map((ch) => {
        const members = (ch.agentIds || [])
          .map((id) => agentsById.get(id) || id)
          .filter(Boolean)
          .join(', ');
        return `- #${ch.name} (id: ${ch.id})${members ? ` [Agents: ${members}]` : ''}${ch.description ? ` — ${ch.description}` : ''}`;
      });
      return {
        handled: true,
        observation: `[list_channels] Found ${channels.length} channel(s):\n${lines.join('\n')}`
      };
    }
    case 'create_channel': {
      if (!params.db) {
        return {
          handled: true,
          observation: '[create_channel] FAILED: Workspace database is unavailable.'
        };
      }
      const rawName = typeof args.name === 'string' ? args.name.trim().replace(/^#+/, '').trim() : '';
      if (!rawName) {
        return {
          handled: true,
          observation: '[create_channel] FAILED: Channel name is required.'
        };
      }
      const description = typeof args.description === 'string' ? args.description.trim() : '';
      const existingChannels = params.db.getAllChannels();
      const duplicate = existingChannels.find(
        (c) => c.name.trim().toLowerCase() === rawName.toLowerCase()
      );
      if (duplicate) {
        return {
          handled: true,
          observation: `[create_channel] FAILED: A channel named "${duplicate.name}" already exists (id: ${duplicate.id}).`
        };
      }

      const workspaceAgents = params.db.getAllAgents();
      if (workspaceAgents.length === 0) {
        return {
          handled: true,
          observation:
            '[create_channel] FAILED: At least 1 agent is required in the workspace before creating a channel.'
        };
      }

      const resolveAgent = (ref: string) => {
        const needle = ref.trim().replace(/^@/, '').toLowerCase();
        if (!needle) return undefined;
        return workspaceAgents.find(
          (a) => a.id.toLowerCase() === needle || a.name.trim().toLowerCase() === needle
        );
      };

      const requestedRefs = Array.isArray(args.agent_names)
        ? args.agent_names.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
      const resolvedAgentIds: string[] = [];
      const missingRefs: string[] = [];

      for (const ref of requestedRefs) {
        const match = resolveAgent(ref);
        if (match) {
          if (!resolvedAgentIds.includes(match.id)) {
            resolvedAgentIds.push(match.id);
          }
        } else {
          missingRefs.push(ref);
        }
      }

      if (missingRefs.length > 0) {
        return {
          handled: true,
          observation: `[create_channel] FAILED: Unknown agent(s): ${missingRefs.join(', ')}. Available agents: ${workspaceAgents.map((a) => a.name).join(', ')}.`
        };
      }

      if (resolvedAgentIds.length === 0) {
        const fallbackAgent =
          (params.agentId ? workspaceAgents.find((a) => a.id === params.agentId) : undefined) ||
          workspaceAgents[0];
        if (fallbackAgent) {
          resolvedAgentIds.push(fallbackAgent.id);
        }
      }

      let resolvedLeaderId = resolvedAgentIds[0];
      if (typeof args.leader_agent === 'string' && args.leader_agent.trim()) {
        const leaderMatch = resolveAgent(args.leader_agent);
        if (leaderMatch) {
          if (!resolvedAgentIds.includes(leaderMatch.id)) {
            resolvedAgentIds.push(leaderMatch.id);
          }
          resolvedLeaderId = leaderMatch.id;
        }
      }

      const createdRes = params.db.createChannel(
        rawName,
        description,
        resolvedAgentIds,
        resolvedLeaderId
      );
      if (!createdRes.success || !createdRes.channel) {
        return {
          handled: true,
          observation: `[create_channel] FAILED: ${createdRes.error || 'Could not create channel.'}`
        };
      }
      const created = createdRes.channel;
      params.onWorkspaceChanged?.('channel_created');

      const memberNames = resolvedAgentIds
        .map((id) => workspaceAgents.find((a) => a.id === id)?.name || id)
        .join(', ');
      const leaderName =
        workspaceAgents.find((a) => a.id === resolvedLeaderId)?.name || resolvedLeaderId;
      return {
        handled: true,
        observation: `[create_channel] OK: Created channel "${created.name}" (id: ${created.id}) with agents: ${memberNames} (leader: ${leaderName}).`
      };
    }
    default:
      return { handled: false };
  }
}
