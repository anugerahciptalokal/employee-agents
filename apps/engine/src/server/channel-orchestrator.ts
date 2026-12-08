import { randomUUID } from 'crypto';
import type { Agent, Channel } from '@employee-agents/contracts/types';

export interface ParsedSendToChannelDirective {
  targetChannel: Channel;
  recipients: Agent[];
  brief: string;
}

export interface ChannelRouteResult {
  owners: Agent[];
  routedBy: 'mention' | 'everyone' | 'lead' | 'fallback';
}

export interface RouteChannelOwnersInput {
  text: string;
  channel: Channel;
  members: Agent[];
  leadAgent?: Agent | null;
  memberExtras?: Record<string, ChannelSquadMemberExtras>;
  runLeadRouter?: (prompt: string) => Promise<string>;
}

export interface SendToChannelHandoffInput {
  sourceConversationType: 'agent' | 'channel';
  sourceAgent: Agent;
  targetChannel: Channel;
  brief: string;
  explicitRecipients?: Agent[];
  members: Agent[];
  leadAgent?: Agent | null;
  memberExtras?: Record<string, ChannelSquadMemberExtras>;
  runLeadRouter?: (prompt: string) => Promise<string>;
  postMessage: (msg: {
    channelId: string;
    content: string;
    senderId: string;
    senderName: string;
  }) => Promise<unknown>;
  dispatchOwners: (owners: Agent[], handoffContent: string) => Promise<void>;
}

export interface SendToChannelHandoffResult {
  accepted: boolean;
  reason?: string;
  owners?: Agent[];
}

const SEND_TO_CHANNEL_REGEX =
  /\[SEND_TO_CHANNEL\s+#?([^(\]:\n]+?)(?:\s*\(([^)\n]*)\))?\s*:\s*([^\]]+)\]/i;

/**
 * Parses leading `@everyone` or `@AgentName` mentions from the start of a channel message.
 * Matches longest agent names first (case-insensitive) and deduplicates in mention order.
 */
export function parseLeadingChannelMentions(text: string, members: Agent[]): Agent[] {
  if (!text || !members || members.length === 0) return [];
  let cursor = text.trimStart();
  if (!cursor.startsWith('@')) return [];

  if (/^@everyone(?=$|[\s,:;.!?])/i.test(cursor)) {
    return [...members];
  }

  const sortedMembers = [...members].sort((a, b) => b.name.length - a.name.length);
  const selected: Agent[] = [];
  const seenIds = new Set<string>();

  while (cursor.startsWith('@')) {
    const afterAt = cursor.slice(1);
    const matched = sortedMembers.find((member) => {
      const name = member.name.trim();
      if (!name) return false;
      if (!afterAt.toLowerCase().startsWith(name.toLowerCase())) return false;
      const boundary = afterAt.slice(name.length);
      return boundary.length === 0 || /^[\s,:;.!?]/.test(boundary);
    });

    if (!matched) break;

    if (!seenIds.has(matched.id)) {
      seenIds.add(matched.id);
      selected.push(matched);
    }

    cursor = afterAt.slice(matched.name.trim().length).replace(/^[\s,]+/, '');
  }

  return selected;
}

/**
 * Parses `[SEND_TO_CHANNEL #channel (@AgentA, @AgentB): brief]` directives emitted by an agent in 1:1 DM.
 */
export function parseSendToChannelDirective(
  text: string,
  channels: Channel[],
  agents: Agent[] = []
): ParsedSendToChannelDirective | null {
  if (!text || !channels || channels.length === 0) return null;
  const match = text.match(SEND_TO_CHANNEL_REGEX);
  if (!match) return null;

  const rawChannel = match[1].trim().toLowerCase();
  const rawRecipients = (match[2] || '').trim();
  const brief = match[3].trim();
  if (!rawChannel || !brief) return null;

  const targetChannel = channels.find(
    (c) => c.name.trim().toLowerCase() === rawChannel || c.id.toLowerCase() === rawChannel
  );
  if (!targetChannel) return null;

  const recipients: Agent[] = [];
  if (rawRecipients && agents.length > 0) {
    const seen = new Set<string>();
    for (const token of rawRecipients.split(',')) {
      const clean = token.trim().replace(/^@/, '').toLowerCase();
      if (!clean) continue;
      const found = agents.find(
        (a) => a.name.trim().toLowerCase() === clean || a.id.toLowerCase() === clean
      );
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        recipients.push(found);
      }
    }
  }

  return { targetChannel, recipients, brief };
}

/**
 * Strips `[SEND_TO_CHANNEL ...]` directives from user-facing assistant text.
 */
export function stripSendToChannelDirectives(text: string): string {
  return (text || '')
    .replace(/\[SEND_TO_CHANNEL\s+#?[^(\]:\n]+?(?:\s*\([^)\n]*\))?\s*:\s*[^\]]+\]/gi, '')
    .trim();
}

function parseLeadRouterOutput(raw: string, members: Agent[]): Agent[] {
  if (!raw) return [];
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return [];

  try {
    const parsed = JSON.parse(jsonMatch[0]) as { agentIds?: unknown };
    if (!Array.isArray(parsed.agentIds)) return [];

    const memberById = new Map(members.map((m) => [m.id.toLowerCase(), m]));
    const memberByName = new Map(members.map((m) => [m.name.trim().toLowerCase(), m]));
    const resolved: Agent[] = [];
    const seen = new Set<string>();

    for (const entry of parsed.agentIds) {
      if (typeof entry !== 'string') continue;
      const key = entry.trim().toLowerCase();
      const agent = memberById.get(key) || memberByName.get(key);
      if (agent && !seen.has(agent.id)) {
        seen.add(agent.id);
        resolved.push(agent);
      }
    }
    return resolved;
  } catch {
    return [];
  }
}

export interface ChannelSquadMemberExtras {
  skills?: string[];
  tools?: string[];
  summary?: string;
}

/**
 * Builds a structured channel squad roster and delegation directive block so the
 * Team Lead and channel members know every teammate's expertise and delegate properly.
 */
export function buildChannelSquadPromptBlock(
  channel: Channel,
  members: Agent[],
  currentAgent: Agent,
  leadAgent?: Agent | null,
  memberExtras?: Record<string, ChannelSquadMemberExtras>
): string {
  if (!members || members.length <= 1) return '';
  const effectiveLead = leadAgent || members[0];
  const isCurrentLead = effectiveLead?.id === currentAgent.id;
  const teammates = members.filter((m) => m.id !== currentAgent.id);
  if (teammates.length === 0) return '';

  const rosterLines = teammates.map((m) => {
    const extras = memberExtras?.[m.id];
    const baseRole = (m.systemPrompt || extras?.summary || 'Generalist')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 320);
    const leadTag = effectiveLead?.id === m.id ? ' [Team Lead]' : '';
    const extraParts: string[] = [];
    if (extras?.skills && extras.skills.length > 0) {
      extraParts.push(`skills: ${extras.skills.join(', ')}`);
    }
    if (extras?.tools && extras.tools.length > 0) {
      extraParts.push(`tools: ${extras.tools.join(', ')}`);
    }
    const suffix = extraParts.length > 0 ? ` (${extraParts.join(' | ')})` : '';
    return `- @${m.name}${leadTag}: ${baseRole}${suffix}`;
  });

  if (isCurrentLead) {
    return [
      `[Channel Squad Context: #${channel.name}]`,
      `You are the Team Lead (${currentAgent.name}) of this channel.`,
      `Available specialist teammates in #${channel.name}:`,
      ...rosterLines,
      `Strict Delegation Rules:`,
      `1. Whenever a user request (or any step of it) matches a teammate's specialty, you MUST delegate that execution by calling \`channel_assign\` (with exact \`agent_name\` and a clear, self-contained \`instruction\`) or \`channel_transfer\` (if transferring full ownership to a single specialist).`,
      `2. DO NOT call IDE or coding tools (\`ide_find_instruction_file\`, \`ide_read_file\`, \`ide_edit_file\`, \`ide_run_command\`) or perform specialist execution work (such as coding, web research/scraping, or design) yourself when a matching specialist teammate is listed above — immediately call \`channel_assign\` or \`channel_transfer\` FIRST so the specialist executes the tools and replies under their own name. DO NOT pretend or claim in prose that a teammate did the work without actually invoking \`channel_assign\` or \`channel_transfer\`.`,
      `3. For multi-step projects, coordinate by calling \`channel_assign\` for each specialist stage in order (e.g., Researcher first, then Programmer), passing verified outputs between stages, and synthesize the final update.`,
      `4. Only respond directly without delegating when the request is a simple greeting, status/clarification question, or strictly within your own exclusive role.`,
      `5. NEVER expose internal IDs (agent UUIDs, channel IDs, or \`deviceId\` values) in user-facing chat messages or handoff summaries — always refer to teammates and workspaces by human-readable name only.`
    ].join('\n');
  }

  return [
    `[Channel Squad Context: #${channel.name}]`,
    `You are collaborating in #${channel.name} (Team Lead: @${effectiveLead?.name || 'Lead'}).`,
    `Other teammates in this channel:`,
    ...rosterLines,
    `If part of a task clearly requires another teammate's specialty, use \`channel_assign\` or \`channel_transfer\` with their exact name.`
  ].join('\n');
}

/**
 * Resolves which channel member agent(s) should own an incoming channel message.
 * Leading `@mentions` and `@everyone` bypass the lead router; unmentioned messages
 * delegate owner selection to `leadAgent` and safely fall back to the lead on invalid output.
 */
const FAST_PATH_GREETING_PATTERN =
  /^(?:halo+|hello+|hi+|hey+|hai+|p|ping|tes+|test+|testing|pagi|siang|sore|malam|selamat\s+(?:pagi|siang|sore|malam)|good\s+(?:morning|afternoon|evening)|apa\s+kabar|yo+|oke+|ok+|sip+|mantap+|thanks?|makasih|terima\s+kasih)[!?.~\s]*$/i;

export async function routeChannelMessageOwners(
  input: RouteChannelOwnersInput
): Promise<ChannelRouteResult> {
  const { text, channel, members, leadAgent, runLeadRouter } = input;
  if (members.length === 0) {
    return { owners: leadAgent ? [leadAgent] : [], routedBy: 'fallback' };
  }

  const trimmed = text.trimStart();
  if (/^@everyone(?=$|[\s,:;.!?])/i.test(trimmed)) {
    return { owners: [...members], routedBy: 'everyone' };
  }

  const mentioned = parseLeadingChannelMentions(trimmed, members);
  if (mentioned.length > 0) {
    return { owners: mentioned, routedBy: 'mention' };
  }

  if (members.length === 1) {
    return { owners: [members[0]], routedBy: 'fallback' };
  }

  const effectiveLead =
    (leadAgent && members.some((m) => m.id === leadAgent.id) ? leadAgent : null) ||
    leadAgent ||
    members[0];

  // Fast-path: short greetings and casual pings route directly to the Squad Leader
  // without paying an extra LLM router round-trip.
  if (FAST_PATH_GREETING_PATTERN.test(trimmed.trim())) {
    return { owners: [effectiveLead], routedBy: 'fallback' };
  }

  if (runLeadRouter) {
    const memberRoster = members
      .map((m) => {
        const tag = m.id === effectiveLead.id ? ' [Team Lead]' : ' [Specialist]';
        const extras = input.memberExtras?.[m.id];
        const baseExpertise = (m.systemPrompt || extras?.summary || 'Generalist')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 320);
        const detailParts: string[] = [baseExpertise];
        if (extras?.summary && m.systemPrompt && !m.systemPrompt.includes(extras.summary.slice(0, 40))) {
          detailParts.push(`notes: ${extras.summary.slice(0, 200)}`);
        }
        if (extras?.skills && extras.skills.length > 0) {
          detailParts.push(`skills: ${extras.skills.join(', ')}`);
        }
        if (extras?.tools && extras.tools.length > 0) {
          detailParts.push(`tools: ${extras.tools.join(', ')}`);
        }
        return `- id: "${m.id}", name: "${m.name}"${tag}, expertise: "${detailParts.join(' | ')}"`;
      })
      .join('\n');
    const routerPrompt = [
      `You are the Team Lead Coordinator (${effectiveLead.name}) for channel #${channel.name}.`,
      `Route the user's message directly to the best matching specialist member(s) so the specialist works and replies directly to the user.`,
      `Rules:`,
      `- Whenever the request clearly matches a specialist member's expertise, skills, or tools, select THAT specialist directly instead of the Team Lead.`,
      `- Select the Team Lead ("${effectiveLead.id}") ONLY for greetings, general status questions, or multi-specialist projects requiring step-by-step coordination across multiple specialists.`,
      `Members:\n${memberRoster}`,
      `Message:\n"""\n${text}\n"""`,
      `Respond ONLY with valid JSON: {"agentIds": ["<id1>"]}.`
    ].join('\n\n');

    try {
      const rawOutput = await runLeadRouter(routerPrompt);
      const selected = parseLeadRouterOutput(rawOutput, members);
      if (selected.length > 0) {
        return { owners: selected, routedBy: 'lead' };
      }
    } catch {
      // Fall back to lead below on router error
    }
  }

  return { owners: [effectiveLead], routedBy: 'fallback' };
}

/**
 * Executes a one-way `send_to_channel` handoff from a 1:1 agent conversation into a target channel.
 * Nested calls originating inside a channel are rejected to prevent circular handoffs.
 */
export async function executeSendToChannelHandoff(
  input: SendToChannelHandoffInput
): Promise<SendToChannelHandoffResult> {
  if (input.sourceConversationType === 'channel') {
    return { accepted: false, reason: 'nested_channel_handoff_forbidden' };
  }

  const handoffContent = `Handoff from @${input.sourceAgent.name}:\n${input.brief}`;
  await input.postMessage({
    channelId: input.targetChannel.id,
    content: handoffContent,
    senderId: `agent:${input.sourceAgent.id}`,
    senderName: input.sourceAgent.name
  });

  let owners: Agent[];
  if (input.explicitRecipients && input.explicitRecipients.length > 0) {
    owners = input.explicitRecipients;
  } else {
    const routed = await routeChannelMessageOwners({
      text: input.brief,
      channel: input.targetChannel,
      members: input.members,
      leadAgent: input.leadAgent,
      memberExtras: input.memberExtras,
      runLeadRouter: input.runLeadRouter
    });
    owners = routed.owners;
  }

  if (owners.length > 0) {
    await input.dispatchOwners(owners, handoffContent);
  }

  return { accepted: true, owners };
}

export const CHANNEL_PARALLEL_LIMIT = 2;
export const CHANNEL_REPLY_LIMIT = 2;

export type ChannelTaskStatus = 'running' | 'waiting' | 'ready' | 'completed' | 'failed';

export interface ChannelTaskRecord {
  id: string;
  rootRequestId: string;
  channelId: string;
  ownerAgentId: string;
  instruction: string;
  parentTaskId?: string;
  dependencies: string[];
  status: ChannelTaskStatus;
  result?: string;
}

export interface ChannelReplyInput {
  rootRequestId: string;
  callerTaskId: string;
  targetAgentId: string;
  replyToMessageId: string;
  text: string;
  postReply: (payload: {
    channelId: string;
    replyToMessageId: string;
    targetAgentId: string;
    text: string;
  }) => Promise<unknown>;
}

/**
 * Coordinates internal channel collaboration (`channel_assign`, `channel_reply`, `channel_transfer`)
 * with bounded parallel child tasks and dependency-driven parent wakeups.
 */
export class ChannelCollaborationCoordinator {
  private readonly tasks = new Map<string, ChannelTaskRecord>();
  private readonly replyCounts = new Map<string, number>();

  public createRootTask(
    rootRequestId: string,
    channelId: string,
    ownerAgentId: string,
    instruction: string
  ): ChannelTaskRecord {
    const task: ChannelTaskRecord = {
      id: randomUUID(),
      rootRequestId,
      channelId,
      ownerAgentId,
      instruction,
      dependencies: [],
      status: 'running'
    };
    this.tasks.set(task.id, task);
    return task;
  }

  public getTask(taskId: string): ChannelTaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  public assignChildTask(
    parentTaskId: string,
    targetAgentId: string,
    instruction: string,
    options: { maxDepth?: number } = {}
  ): { accepted: boolean; reason?: string; task?: ChannelTaskRecord } {
    const parent = this.tasks.get(parentTaskId);
    if (!parent) {
      return { accepted: false, reason: 'parent_task_not_found' };
    }

    const maxDepth = options.maxDepth ?? 4;
    let depth = 0;
    let cursor: ChannelTaskRecord | undefined = parent;
    const visited = new Set<string>([parent.id]);
    while (cursor?.parentTaskId) {
      if (visited.has(cursor.parentTaskId)) {
        return { accepted: false, reason: 'cycle_detected' };
      }
      visited.add(cursor.parentTaskId);
      depth += 1;
      cursor = this.tasks.get(cursor.parentTaskId);
    }
    if (depth + 1 > maxDepth) {
      return { accepted: false, reason: 'depth_limit_exceeded' };
    }

    const activeChannelChildren = Array.from(this.tasks.values()).filter(
      (t) =>
        t.channelId === parent.channelId &&
        Boolean(t.parentTaskId) &&
        (t.status === 'running' || t.status === 'waiting')
    );

    if (activeChannelChildren.length >= CHANNEL_PARALLEL_LIMIT) {
      return { accepted: false, reason: 'parallel_limit_reached' };
    }

    const child: ChannelTaskRecord = {
      id: randomUUID(),
      rootRequestId: parent.rootRequestId,
      channelId: parent.channelId,
      ownerAgentId: targetAgentId,
      instruction,
      parentTaskId,
      dependencies: [],
      status: 'running'
    };

    this.tasks.set(child.id, child);
    parent.dependencies.push(child.id);
    parent.status = 'waiting';

    return { accepted: true, task: child };
  }

  public completeTask(taskId: string, result: string): ChannelTaskRecord | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;

    task.status = 'completed';
    task.result = result;

    if (task.parentTaskId) {
      const parent = this.tasks.get(task.parentTaskId);
      if (parent && parent.status === 'waiting') {
        const allSettled = parent.dependencies.every((depId) => {
          const dep = this.tasks.get(depId);
          return dep && (dep.status === 'completed' || dep.status === 'failed');
        });
        if (allSettled) {
          parent.status = 'ready';
        }
      }
    }

    return task;
  }

  public getCompletedChildResults(
    parentTaskId: string
  ): Array<{ agentId: string; result: string }> {
    const parent = this.tasks.get(parentTaskId);
    if (!parent) return [];

    return parent.dependencies
      .map((depId) => this.tasks.get(depId))
      .filter((t): t is ChannelTaskRecord => Boolean(t && t.status === 'completed'))
      .map((t) => ({ agentId: t.ownerAgentId, result: t.result || '' }));
  }

  public async replyToMember(
    input: ChannelReplyInput
  ): Promise<{ accepted: boolean; reason?: string }> {
    const caller = this.tasks.get(input.callerTaskId);
    if (!caller) {
      return { accepted: false, reason: 'caller_task_not_found' };
    }

    const currentCount = this.replyCounts.get(input.rootRequestId) || 0;
    if (currentCount >= CHANNEL_REPLY_LIMIT) {
      return { accepted: false, reason: 'reply_limit_reached' };
    }

    this.replyCounts.set(input.rootRequestId, currentCount + 1);
    await input.postReply({
      channelId: caller.channelId,
      replyToMessageId: input.replyToMessageId,
      targetAgentId: input.targetAgentId,
      text: input.text
    });

    return { accepted: true };
  }

  public transferTask(
    taskId: string,
    newOwnerAgentId: string
  ): { accepted: boolean; reason?: string; task?: ChannelTaskRecord } {
    const task = this.tasks.get(taskId);
    if (!task) {
      return { accepted: false, reason: 'task_not_found' };
    }
    task.ownerAgentId = newOwnerAgentId;
    return { accepted: true, task };
  }
}

export interface AgentMailboxMessage {
  id: string;
  clientMessageId?: string;
  fromAgentId: string;
  toAgentId: string;
  content: string;
  expectsReply: boolean;
  createdAt: number;
}

/**
 * Separates informational `steer` updates (`expectsReply: false`) from reply-expecting
 * requests (`expectsReply: true`), queuing requests for their own dedicated turn when busy.
 */
export class AgentMailboxQueue {
  private readonly activeTurns = new Map<string, boolean>();
  private readonly queues = new Map<string, AgentMailboxMessage[]>();

  private scopeKey(agentId: string, conversationId?: string): string {
    const cleanAgent = agentId.trim();
    const cleanConv = typeof conversationId === 'string' ? conversationId.trim().toLowerCase() : '';
    return cleanConv ? `${cleanConv}::${cleanAgent}` : cleanAgent;
  }

  public setActiveTurn(agentId: string, active: boolean, conversationId?: string): void {
    this.activeTurns.set(this.scopeKey(agentId, conversationId), active);
  }

  public isTurnActive(agentId: string, conversationId?: string): boolean {
    return Boolean(this.activeTurns.get(this.scopeKey(agentId, conversationId)));
  }

  public enqueue(input: {
    fromAgentId: string;
    toAgentId: string;
    conversationId?: string;
    content: string;
    expectsReply: boolean;
    clientMessageId?: string;
  }): { delivery: 'steer' | 'queued'; queuedBecause?: 'own-turn'; message: AgentMailboxMessage } {
    const message: AgentMailboxMessage = {
      id: randomUUID(),
      ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
      fromAgentId: input.fromAgentId,
      toAgentId: input.toAgentId,
      content: input.content,
      expectsReply: input.expectsReply,
      createdAt: Date.now()
    };

    const key = this.scopeKey(input.toAgentId, input.conversationId);
    const busy = Boolean(this.activeTurns.get(key));
    if (!input.expectsReply && busy) {
      return { delivery: 'steer', message };
    }

    const list = this.queues.get(key) || [];
    list.push(message);
    this.queues.set(key, list);

    return {
      delivery: 'queued',
      queuedBecause: busy ? 'own-turn' : undefined,
      message
    };
  }

  public removeQueuedByMessageId(
    agentId: string,
    clientMessageId: string,
    conversationId?: string
  ): boolean {
    const key = this.scopeKey(agentId, conversationId);
    const list = this.queues.get(key);
    if (!list || list.length === 0) return false;
    const filtered = list.filter((m) => m.clientMessageId !== clientMessageId && m.id !== clientMessageId);
    if (filtered.length === list.length) return false;
    if (filtered.length === 0) {
      this.queues.delete(key);
    } else {
      this.queues.set(key, filtered);
    }
    return true;
  }

  public clearQueued(agentId: string, conversationId?: string): void {
    this.queues.delete(this.scopeKey(agentId, conversationId));
  }

  public drainQueued(agentId: string, conversationId?: string): AgentMailboxMessage[] {
    const key = this.scopeKey(agentId, conversationId);
    const pending = this.queues.get(key) || [];
    this.queues.delete(key);
    return pending;
  }
}
