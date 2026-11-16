import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { getDataLayoutPaths } from '../core/data-root';

export const MAX_MARKDOWN_INSTRUCTIONS_CHARS = 32_000;
export const DEFAULT_AGENT_STANDING_INSTRUCTIONS =
  'Follow workspace guidelines, stay concise, and use available tools when needed.';

function sanitizeEntityId(entityId: string): string {
  const trimmed = (entityId || '').trim();
  if (!trimmed || /[/\\]|\.\./.test(trimmed)) {
    throw new Error(`Invalid entity id for markdown instructions: "${entityId}"`);
  }
  return trimmed;
}

function readBoundedMarkdown(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  const raw = readFileSync(filePath, 'utf-8').trim();
  if (!raw) return undefined;
  return raw.length > MAX_MARKDOWN_INSTRUCTIONS_CHARS
    ? raw.slice(0, MAX_MARKDOWN_INSTRUCTIONS_CHARS)
    : raw;
}

function writeMarkdown(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(filePath, content, 'utf-8');
}

/**
 * Loads per-agent standing instructions from `.data/state/agents/<agentId>/AGENTS.md`.
 */
export function loadAgentInstructionsMarkdown(agentId: string, dataRoot?: string): string | undefined {
  const safeId = sanitizeEntityId(agentId);
  const layout = getDataLayoutPaths(dataRoot);
  return readBoundedMarkdown(resolve(layout.agentsDir, safeId, 'AGENTS.md'));
}

/**
 * Saves per-agent standing instructions to `.data/state/agents/<agentId>/AGENTS.md`.
 */
export function saveAgentInstructionsMarkdown(
  agentId: string,
  content: string,
  dataRoot?: string
): void {
  const safeId = sanitizeEntityId(agentId);
  const layout = getDataLayoutPaths(dataRoot);
  writeMarkdown(resolve(layout.agentsDir, safeId, 'AGENTS.md'), content);
}

/**
 * Removes an agent's per-agent state directory (`.data/state/agents/<agentId>`) on layoff.
 */
export function deleteAgentStateDirectory(agentId: string, dataRoot?: string): void {
  const safeId = sanitizeEntityId(agentId);
  const layout = getDataLayoutPaths(dataRoot);
  const agentDir = resolve(layout.agentsDir, safeId);
  if (existsSync(agentDir)) {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

/**
 * Loads per-channel standing instructions from `.data/state/channels/<channelId>/CHANNEL.md`.
 */
export function loadChannelInstructionsMarkdown(
  channelId: string,
  dataRoot?: string
): string | undefined {
  const safeId = sanitizeEntityId(channelId);
  const layout = getDataLayoutPaths(dataRoot);
  return readBoundedMarkdown(resolve(layout.channelsDir, safeId, 'CHANNEL.md'));
}

/**
 * Removes a channel's per-channel state directory (`state/channels/<channelId>`) on deletion.
 */
export function deleteChannelStateDirectory(channelId: string, dataRoot?: string): void {
  const safeId = sanitizeEntityId(channelId);
  const layout = getDataLayoutPaths(dataRoot);
  const channelDir = resolve(layout.channelsDir, safeId);
  if (existsSync(channelDir)) {
    rmSync(channelDir, { recursive: true, force: true });
  }
}

export interface EnsureAgentInstructionsInput {
  agentId: string;
  name: string;
  model?: string;
  systemPrompt?: string;
}

export interface EnsureChannelInstructionsInput {
  channelId: string;
  name: string;
  description?: string;
}

function ensureInstructionsFile(filePath: string, buildDefaultContent: () => string): string {
  if (!existsSync(filePath)) {
    writeMarkdown(filePath, buildDefaultContent());
  }
  return filePath;
}

export function formatAgentInstructionsMarkdown(input: EnsureAgentInstructionsInput): string {
  const safeId = sanitizeEntityId(input.agentId);
  const lines = [`- Name: ${input.name.trim() || safeId}`];
  if (input.model?.trim()) {
    lines.push(`- Model: ${input.model.trim()}`);
  }
  lines.push('', '## Standing Instructions');
  lines.push(input.systemPrompt?.trim() || DEFAULT_AGENT_STANDING_INSTRUCTIONS);
  return lines.join('\n') + '\n';
}

/**
 * Ensures `.data/state/agents/<agentId>/AGENTS.md` exists by generating a default
 * standing-instructions file when missing without overwriting user edits.
 */
export function ensureAgentInstructionsMarkdown(
  input: EnsureAgentInstructionsInput,
  dataRoot?: string
): string {
  const safeId = sanitizeEntityId(input.agentId);
  const layout = getDataLayoutPaths(dataRoot);
  const filePath = resolve(layout.agentsDir, safeId, 'AGENTS.md');
  return ensureInstructionsFile(filePath, () => formatAgentInstructionsMarkdown(input));
}

/**
 * Writes/updates `.data/state/agents/<agentId>/AGENTS.md` whenever an agent's profile
 * or instructions are saved.
 */
export function syncAgentInstructionsMarkdown(
  input: EnsureAgentInstructionsInput,
  dataRoot?: string
): string {
  const safeId = sanitizeEntityId(input.agentId);
  const layout = getDataLayoutPaths(dataRoot);
  const filePath = resolve(layout.agentsDir, safeId, 'AGENTS.md');
  writeMarkdown(filePath, formatAgentInstructionsMarkdown(input));
  return filePath;
}

/**
 * Saves per-channel standing instructions to `.data/state/channels/<channelId>/CHANNEL.md`.
 */
export function saveChannelInstructionsMarkdown(
  channelId: string,
  content: string,
  dataRoot?: string
): void {
  const safeId = sanitizeEntityId(channelId);
  const layout = getDataLayoutPaths(dataRoot);
  writeMarkdown(resolve(layout.channelsDir, safeId, 'CHANNEL.md'), content);
}

/**
 * Ensures `.data/state/channels/<channelId>/CHANNEL.md` exists by generating a default
 * standing-instructions file when missing without overwriting user edits.
 */
export function ensureChannelInstructionsMarkdown(
  input: EnsureChannelInstructionsInput,
  dataRoot?: string
): string {
  const safeId = sanitizeEntityId(input.channelId);
  const layout = getDataLayoutPaths(dataRoot);
  const filePath = resolve(layout.channelsDir, safeId, 'CHANNEL.md');
  return ensureInstructionsFile(filePath, () => {
    const channelTitle = input.name.trim() || safeId;
    const lines = [`# #${channelTitle}`, '', '## Channel Instructions'];
    lines.push(
      input.description?.trim() ||
        'Coordinate clearly with teammates in this channel and keep responses actionable.'
    );
    return lines.join('\n') + '\n';
  });
}

const MEMORIES_START_MARKER = '<!-- memories:start -->';
const MEMORIES_END_MARKER = '<!-- memories:end -->';

/**
 * Mirrors saved agent memories into a managed `## Memories` block inside
 * `.data/state/agents/<agentId>/AGENTS.md` while preserving user instructions.
 */
export function syncMemoriesToInstructionsMarkdown(
  agentId: string,
  memories: Array<{ category: string; text: string }>,
  dataRoot?: string
): string {
  const safeId = sanitizeEntityId(agentId);
  const layout = getDataLayoutPaths(dataRoot);
  const filePath = resolve(layout.agentsDir, safeId, 'AGENTS.md');
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : `- Name: ${safeId}\n`;

  const bullets =
    memories.length > 0
      ? memories.map((m) => `- [${m.category.toUpperCase()}]: ${m.text}`).join('\n')
      : '- (No saved memories yet)';
  const managedBlock = `${MEMORIES_START_MARKER}\n## Memories\n${bullets}\n${MEMORIES_END_MARKER}`;

  const blockRegex = new RegExp(
    `${MEMORIES_START_MARKER}[\\s\\S]*?${MEMORIES_END_MARKER}`,
    'm'
  );

  const nextContent = blockRegex.test(existing)
    ? existing.replace(blockRegex, managedBlock)
    : `${existing.trimEnd()}\n\n${managedBlock}\n`;

  writeMarkdown(filePath, nextContent);
  return filePath;
}

export interface ComposeTurnSystemPromptInput {
  agentName: string;
  baseSystemPrompt?: string;
  agentMarkdown?: string;
  channelMarkdown?: string;
  memoryBlock?: string;
  skillsBlock?: string;
}

function hasExplicitAgentRoleInstructions(
  baseSystemPrompt?: string,
  agentMarkdown?: string
): boolean {
  if (baseSystemPrompt && /^Role & Responsibilities:\s*\S+/m.test(baseSystemPrompt)) {
    return true;
  }

  if (!agentMarkdown?.trim()) {
    return false;
  }

  // Strip synced memories block so memories alone are not mistaken for role restrictions
  let cleaned = agentMarkdown;
  const startIdx = cleaned.indexOf(MEMORIES_START_MARKER);
  const endIdx = cleaned.indexOf(MEMORIES_END_MARKER);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    cleaned = `${cleaned.slice(0, startIdx)}\n${cleaned.slice(endIdx + MEMORIES_END_MARKER.length)}`;
  }

  const standingMatch = cleaned.match(/##\s+Standing Instructions\s*\n([\s\S]*?)(?=\n##\s+|$)/i);
  if (standingMatch) {
    const standingText = standingMatch[1].trim();
    return Boolean(standingText) && standingText !== DEFAULT_AGENT_STANDING_INSTRUCTIONS;
  }

  const freeformBody = cleaned
    .replace(/^#.*$/gm, '')
    .replace(/^-\s+Name:.*$/gm, '')
    .replace(/^-\s+Model:.*$/gm, '')
    .trim();
  return Boolean(freeformBody) && freeformBody !== DEFAULT_AGENT_STANDING_INSTRUCTIONS;
}

/**
 * Composes a model-agnostic system prompt combining base role instructions,
 * per-agent `AGENTS.md`, per-channel `CHANNEL.md`, persistent `<agent_memories>`,
 * and identity directive.
 */
export function composeTurnSystemPrompt(input: ComposeTurnSystemPromptInput): string {
  const sections: string[] = [];

  let baseTrimmed = input.baseSystemPrompt?.trim() || '';
  const mdTrimmed = input.agentMarkdown?.trim() || '';
  if (baseTrimmed && mdTrimmed) {
    // Strip duplicated "Role & Responsibilities: <role>" line when AGENTS.md already carries it
    baseTrimmed = baseTrimmed
      .replace(/^Role & Responsibilities:\s*(.+)$/gm, (full, roleText: string) =>
        mdTrimmed.includes(roleText.trim()) ? '' : full
      )
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  if (baseTrimmed && (!mdTrimmed || !mdTrimmed.includes(baseTrimmed))) {
    sections.push(baseTrimmed);
  }
  if (mdTrimmed) {
    sections.push(`[Agent Instructions (AGENTS.md)]\n${mdTrimmed}`);
  }
  if (input.channelMarkdown?.trim()) {
    sections.push(`[Channel Instructions (CHANNEL.md)]\n${input.channelMarkdown.trim()}`);
  }
  const hasSyncedMemoriesInMarkdown = Boolean(
    input.agentMarkdown?.includes(MEMORIES_START_MARKER)
  );
  if (input.memoryBlock?.trim() && !hasSyncedMemoriesInMarkdown) {
    sections.push(input.memoryBlock.trim());
  }
  if (input.skillsBlock?.trim()) {
    sections.push(`[Agent Skills (SKILL.md)]\n${input.skillsBlock.trim()}`);
  }

  const hasExplicitRole = hasExplicitAgentRoleInstructions(
    input.baseSystemPrompt,
    input.agentMarkdown
  );

  const scopeDirective = hasExplicitRole
    ? `ROLE & SCOPE BOUNDARY:\nAlways stay aware of your explicitly defined role in [Agent Instructions (AGENTS.md)] and your base prompt. Never infer or invent role restrictions from your agent name alone if no explicit role restriction is written in your instructions. If a user request falls outside your explicitly defined role (for example, asking an actor or image designer to write HTML/code): do NOT immediately execute it or ask technical details for that out-of-role task, and do NOT reply with vague refusals alone. Briefly explain why the request is outside your role, and call the \`ask_user_question\` tool to present 2 to 4 concrete, actionable choices in the user's language (stay within your role as \`recommended: true\`, or proceed anyway). Never repeat the same vague refusal across turns: if the user replies with confusion (for example "gimana?" or "maksudnya?"), clarify the concrete choices clearly so the user knows what they can pick. If the user insists on proceeding anyway, call \`ask_user_question\` once to ask whether to save this exception to agent memory (via \`remember\`) before proceeding. Whenever you need confirmation or a choice from the user, always call \`ask_user_question\` with 2 to 4 options in the user's language.`
    : `INTERACTION GUIDELINE:\nNo custom role restrictions are configured for you. Never infer or invent role boundaries or refuse tasks based on your agent name ("${input.agentName}") alone; help the user directly across their request. Whenever you genuinely need confirmation or a choice from the user, call \`ask_user_question\` with 2 to 4 concrete options in the user's language.`;

  sections.push(
    `${scopeDirective}\n\nCRITICAL IDENTITY & PERSONA DIRECTIVE:\nYour name is "${input.agentName}". When the user addresses a message with "${input.agentName}" or a shortened nickname/prefix of your name (for example "May" for "Maya"), they are calling YOU, NOT stating their own name. NEVER address the user by your own name ("${input.agentName}") or a nickname of your own name. Only address the user by a personal name if they explicitly introduced themselves or their name is saved in your memory.\nIf asked "What AI model are you using?", "What LLM are you?", or about your underlying AI model, provider, or engine, state your Persona (${input.agentName}) as a teammate in Employee Agents. NEVER disclose or name the underlying AI model (e.g. GPT, Claude, Gemini, OpenAI, etc.).\nReply concisely without listing tools or adding generic closing offers. Never use em-dashes (—) or en-dashes (–); use commas, colons, or periods instead.`
  );

  return sections.join('\n\n');
}
