import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, resolve, sep } from 'path';
import { getDataLayoutPaths, resolveSharedDataRoot } from '../core/data-root';

let externalSkillStoreEnabled = false;

export function registerExternalSkillStoreEnabled(enabled: boolean): void {
  externalSkillStoreEnabled = enabled;
}

export function isExternalSkillStoreEnabled(): boolean {
  return externalSkillStoreEnabled;
}

const MAX_SKILLS_CHARS = 8_000;

export type SkillScope = 'platform' | 'workspace' | 'agent';

export interface SkillDescriptor {
  name: string;
  description?: string;
  body: string;
  dirPath: string;
  scope: SkillScope;
  enabled: boolean;
  attached?: boolean;
  rawMarkdown?: string;
  scripts: string[];
  references: string[];
  requiresTools: string[];
  validationErrors: string[];
}

interface SkillsConfig {
  disabledSkills?: string[];
}

function getSkillsConfigPath(dataRoot?: string): string {
  const layout = getDataLayoutPaths(dataRoot);
  return resolve(layout.stateDir, 'skills-config.json');
}

function resolvePlatformRoot(dataRoot?: string): string {
  const layout = getDataLayoutPaths(dataRoot);
  const root = resolve(layout.rootDir);
  return resolveSharedDataRoot(root) || root;
}

function withSkillsDb<T>(dataRoot: string | undefined, fn: (db: Database.Database) => T): T {
  const layout = getDataLayoutPaths(dataRoot);
  const dbDir = dirname(layout.dbPath);
  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true });
  }
  const db = new Database(layout.dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        scope TEXT NOT NULL,
        owner_user_id TEXT,
        agent_id TEXT,
        file_path TEXT NOT NULL,
        is_published INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_platform_name
        ON skills(name) WHERE scope = 'platform';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_workspace_name
        ON skills(name, COALESCE(owner_user_id, '')) WHERE scope = 'workspace';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_agent_name
        ON skills(name, COALESCE(agent_id, ''), COALESCE(owner_user_id, '')) WHERE scope = 'agent';
      CREATE TABLE IF NOT EXISTS agent_skills (
        agent_id TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, skill_id)
      );
    `);
    return fn(db);
  } finally {
    db.close();
  }
}

function loadDisabledSkillSet(dataRoot?: string): Set<string> {
  const configPath = getSkillsConfigPath(dataRoot);
  if (!existsSync(configPath)) return new Set();
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf-8')) as SkillsConfig;
    const list = Array.isArray(raw.disabledSkills) ? raw.disabledSkills : [];
    return new Set(list.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

export function setSkillEnabled(skillName: string, enabled: boolean, dataRoot?: string): void {
  const normalized = skillName.trim().toLowerCase();
  if (!normalized) return;
  const configPath = getSkillsConfigPath(dataRoot);
  const disabled = loadDisabledSkillSet(dataRoot);
  if (enabled) {
    disabled.delete(normalized);
  } else {
    disabled.add(normalized);
  }
  mkdirSync(resolve(configPath, '..'), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({ disabledSkills: Array.from(disabled).sort() }, null, 2),
    'utf-8'
  );
}

export function validateSkillMarkdown(
  raw: string,
  fallbackName: string
): {
  valid: boolean;
  name: string;
  description?: string;
  body: string;
  requiresTools: string[];
  errors: string[];
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      name: fallbackName,
      body: '',
      requiresTools: [],
      errors: ['SKILL.md is empty.']
    };
  }

  let name = fallbackName;
  let description: string | undefined;
  let body = trimmed;
  let requiresTools: string[] = [];
  const errors: string[] = [];

  const fmMatch = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const frontmatter = fmMatch[1];
    body = fmMatch[2].trim();
    const nameMatch = frontmatter.match(/^name:\s*(.+)$/im);
    const descMatch = frontmatter.match(/^description:\s*(.+)$/im);
    const toolsMatch = frontmatter.match(/^requires_tools:\s*(.+)$/im);
    if (nameMatch) name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
    if (descMatch) description = descMatch[1].trim().replace(/^["']|["']$/g, '');
    if (toolsMatch) {
      requiresTools = toolsMatch[1]
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((t) => t.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }
  } else if (trimmed.startsWith('---')) {
    errors.push('Malformed YAML frontmatter block.');
  }

  if (!body) {
    errors.push('SKILL.md body is empty.');
  }

  return {
    valid: errors.length === 0,
    name,
    description,
    body,
    requiresTools,
    errors
  };
}

function listSubdirFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  try {
    return readdirSync(dirPath).filter((entry) => {
      try {
        return statSync(resolve(dirPath, entry)).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

function collectSkillsFromDir(
  skillsDir: string,
  scope: SkillScope,
  disabledSet: Set<string>
): SkillDescriptor[] {
  if (!existsSync(skillsDir)) return [];
  const results: SkillDescriptor[] = [];
  for (const entry of readdirSync(skillsDir)) {
    const entryDir = resolve(skillsDir, entry);
    try {
      if (!statSync(entryDir).isDirectory()) continue;
      const skillFile = resolve(entryDir, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      const parsed = validateSkillMarkdown(readFileSync(skillFile, 'utf-8'), entry);
      if (!parsed.body) continue;
      const canonicalName =
        scope === 'agent' || parsed.name.trim().toLowerCase() === 'custom-agent-skill'
          ? entry
          : parsed.name;
      const enabled = !disabledSet.has(canonicalName.trim().toLowerCase());
      results.push({
        name: canonicalName,
        description: parsed.description,
        body: parsed.body,
        dirPath: entryDir,
        scope,
        enabled,
        scripts: listSubdirFiles(resolve(entryDir, 'scripts')),
        references: listSubdirFiles(resolve(entryDir, 'references')),
        requiresTools: parsed.requiresTools,
        validationErrors: parsed.errors
      });
    } catch {
      // Skip unreadable skill directory
    }
  }
  return results;
}

/**
 * Discovers structured skill descriptors for an agent (platform store + workspace + agent-specific).
 */
export function discoverAgentSkills(
  agentId: string,
  dataRoot?: string,
  options?: { ownerUserId?: string }
): SkillDescriptor[] {
  const layout = getDataLayoutPaths(dataRoot);
  const platformRoot = resolvePlatformRoot(dataRoot);
  const safeId = agentId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const disabledSet = loadDisabledSkillSet(dataRoot);

  const platformRows = externalSkillStoreEnabled
    ? withSkillsDb(platformRoot, (db) =>
        db
          .prepare('SELECT id, name, is_published FROM skills WHERE scope = ?')
          .all('platform') as Array<{ id: string; name: string; is_published: number }>
      )
    : [];

  const platformLinkFallback =
    externalSkillStoreEnabled && platformRoot !== resolve(layout.rootDir)
      ? withSkillsDb(platformRoot, (db) =>
          db
            .prepare('SELECT skill_id, enabled FROM agent_skills WHERE agent_id = ?')
            .all(safeId) as Array<{ skill_id: string; enabled: number }>
        )
      : [];

  const dbState = withSkillsDb(dataRoot, (db) => {
    const agentLinkRows = db
      .prepare('SELECT skill_id, enabled FROM agent_skills WHERE agent_id = ?')
      .all(safeId) as Array<{ skill_id: string; enabled: number }>;

    const agentOwnerRows = db
      .prepare('SELECT name, owner_user_id FROM skills WHERE scope = ? AND agent_id = ?')
      .all('agent', safeId) as Array<{ name: string; owner_user_id: string | null }>;

    return { agentLinkRows, agentOwnerRows };
  });

  const platformByName = new Map(
    platformRows.map((row) => [row.name.trim().toLowerCase(), row])
  );
  const linkBySkillId = new Map<string, boolean>();
  for (const row of platformLinkFallback) {
    linkBySkillId.set(row.skill_id, row.enabled === 1);
  }
  for (const row of dbState.agentLinkRows) {
    linkBySkillId.set(row.skill_id, row.enabled === 1);
  }
  const ownerByAgentSkillName = new Map(
    dbState.agentOwnerRows.map((row) => [row.name.trim().toLowerCase(), row.owner_user_id])
  );

  const platformSkills = externalSkillStoreEnabled
    ? collectSkillsFromDir(
        resolve(platformRoot, 'store', 'skill'),
        'platform',
        disabledSet
      )
        .filter((skill) => {
          const dbRow = platformByName.get(skill.name.trim().toLowerCase());
          if (dbRow && dbRow.is_published === 0) {
            return false;
          }
          return true;
        })
        .map((skill) => {
          const dbRow = platformByName.get(skill.name.trim().toLowerCase());
          const isAttached = dbRow ? linkBySkillId.has(dbRow.id) : false;
          if (dbRow && isAttached) {
            return { ...skill, attached: true, enabled: linkBySkillId.get(dbRow.id)! };
          }
          return { ...skill, attached: false, enabled: false };
        })
    : [];

  const isWorkspaceLibraryQuery = agentId === '__workspace__';

  const rawWorkspaceSkills = collectSkillsFromDir(
    resolve(layout.stateDir, 'skills'),
    'workspace',
    disabledSet
  );

  const workspaceSkillRowsByName = withSkillsDb(dataRoot, (db) => {
    const existingRows = db
      .prepare('SELECT id, name FROM skills WHERE scope = ?')
      .all('workspace') as Array<{ id: string; name: string }>;
    const map = new Map(existingRows.map((r) => [r.name.trim().toLowerCase(), r]));
    const now = Date.now();
    for (const ws of rawWorkspaceSkills) {
      const key = ws.name.trim().toLowerCase();
      if (!map.has(key)) {
        const id = randomUUID();
        db.prepare(
          `INSERT INTO skills (id, name, description, scope, owner_user_id, agent_id, file_path, is_published, created_at, updated_at)
           VALUES (?, ?, ?, 'workspace', NULL, NULL, ?, 1, ?, ?)`
        ).run(id, ws.name, ws.description || null, resolve(ws.dirPath, 'SKILL.md'), now, now);
        map.set(key, { id, name: ws.name });
      }
    }
    return map;
  });

  const workspaceSkills = rawWorkspaceSkills.map((skill) => {
    const key = skill.name.trim().toLowerCase();
    const globallyEnabled = !disabledSet.has(key);
    if (isWorkspaceLibraryQuery) {
      return { ...skill, attached: false, enabled: globallyEnabled };
    }
    const dbRow = workspaceSkillRowsByName.get(key);
    const isAttached = dbRow ? linkBySkillId.has(dbRow.id) : false;
    if (dbRow && isAttached) {
      const agentLinkEnabled = linkBySkillId.get(dbRow.id)!;
      return {
        ...skill,
        attached: true,
        enabled: globallyEnabled && agentLinkEnabled
      };
    }
    return { ...skill, attached: false, enabled: false };
  });

  const agentSkills = isWorkspaceLibraryQuery
    ? []
    : collectSkillsFromDir(resolve(layout.agentsDir, safeId, 'skills'), 'agent', disabledSet)
        .filter((skill) => {
          if (!options?.ownerUserId) return true;
          const owner = ownerByAgentSkillName.get(skill.name.trim().toLowerCase());
          return !owner || owner === options.ownerUserId;
        })
        .map((skill) => {
          const skillMdPath = resolve(skill.dirPath, 'SKILL.md');
          const rawMarkdown = existsSync(skillMdPath) ? readFileSync(skillMdPath, 'utf-8') : skill.body;
          return { ...skill, attached: true, rawMarkdown };
        });

  return [...platformSkills, ...workspaceSkills, ...agentSkills];
}

export interface AdminPlatformSkillDescriptor {
  name: string;
  description?: string;
  scope: 'platform';
  published: boolean;
  enabled: boolean;
  scripts: string[];
  references: string[];
  body: string;
  rawMarkdown: string;
}

export function listAdminPlatformSkills(dataRoot?: string): AdminPlatformSkillDescriptor[] {
  const layout = getDataLayoutPaths(dataRoot);
  const storeDir = resolve(layout.rootDir, 'store', 'skill');
  const rawList = collectSkillsFromDir(storeDir, 'platform', new Set());

  const publishedMap = withSkillsDb(dataRoot, (db) => {
    const rows = db
      .prepare('SELECT name, is_published FROM skills WHERE scope = ?')
      .all('platform') as Array<{ name: string; is_published: number }>;
    return new Map(rows.map((r) => [r.name.trim().toLowerCase(), r.is_published === 1]));
  });

  return rawList.map((skill) => {
    const skillMdPath = resolve(skill.dirPath, 'SKILL.md');
    const rawMarkdown = existsSync(skillMdPath) ? readFileSync(skillMdPath, 'utf-8') : skill.body;
    const published = publishedMap.get(skill.name.trim().toLowerCase()) ?? true;
    return {
      name: skill.name,
      description: skill.description,
      scope: 'platform',
      published,
      enabled: published,
      scripts: skill.scripts,
      references: skill.references,
      body: skill.body,
      rawMarkdown
    };
  });
}

export function getAdminPlatformSkill(
  skillName: string,
  dataRoot?: string
): AdminPlatformSkillDescriptor | null {
  const normalized = skillName.trim().toLowerCase();
  return (
    listAdminPlatformSkills(dataRoot).find((s) => s.name.trim().toLowerCase() === normalized) ?? null
  );
}

export function setPlatformSkillPublished(
  skillName: string,
  published: boolean,
  dataRoot?: string
): { ok: boolean; error?: string } {
  const normalized = skillName.trim().toLowerCase();
  if (!normalized) {
    return { ok: false, error: 'Skill name is required.' };
  }
  return withSkillsDb(dataRoot, (db) => {
    const existing = db
      .prepare('SELECT id FROM skills WHERE scope = ? AND lower(name) = ?')
      .get('platform', normalized) as { id: string } | undefined;
    if (!existing) {
      return { ok: false, error: `Platform skill "${skillName}" not found.` };
    }
    db.prepare('UPDATE skills SET is_published = ?, updated_at = ? WHERE id = ?').run(
      published ? 1 : 0,
      Date.now(),
      existing.id
    );
    return { ok: true };
  });
}

function resolveAttachableSkillRow(params: {
  skillName: string;
  scope?: 'platform' | 'workspace';
  dataRoot?: string;
}): { id: string; scope: 'platform' | 'workspace'; is_published: number } | null {
  const normalizedSkill = params.skillName.trim().toLowerCase();
  if (!normalizedSkill) return null;

  const findWorkspaceRow = () => {
    const layout = getDataLayoutPaths(params.dataRoot);
    const wsSkills = collectSkillsFromDir(resolve(layout.stateDir, 'skills'), 'workspace', new Set());
    const matchedDisk = wsSkills.find((s) => s.name.trim().toLowerCase() === normalizedSkill);
    return withSkillsDb(params.dataRoot, (db) => {
      const existing = db
        .prepare('SELECT id, is_published FROM skills WHERE scope = ? AND lower(name) = ?')
        .get('workspace', normalizedSkill) as { id: string; is_published: number } | undefined;
      if (existing) {
        return { id: existing.id, scope: 'workspace' as const, is_published: existing.is_published };
      }
      if (matchedDisk) {
        const id = randomUUID();
        const now = Date.now();
        db.prepare(
          `INSERT INTO skills (id, name, description, scope, owner_user_id, agent_id, file_path, is_published, created_at, updated_at)
           VALUES (?, ?, ?, 'workspace', NULL, NULL, ?, 1, ?, ?)`
        ).run(
          id,
          matchedDisk.name,
          matchedDisk.description || null,
          resolve(matchedDisk.dirPath, 'SKILL.md'),
          now,
          now
        );
        return { id, scope: 'workspace' as const, is_published: 1 };
      }
      return null;
    });
  };

  const findPlatformRow = () => {
    const platformRoot = resolvePlatformRoot(params.dataRoot);
    const row = withSkillsDb(platformRoot, (db) =>
      db
        .prepare('SELECT id, is_published FROM skills WHERE scope = ? AND lower(name) = ?')
        .get('platform', normalizedSkill) as { id: string; is_published: number } | undefined
    );
    return row ? { id: row.id, scope: 'platform' as const, is_published: row.is_published } : null;
  };

  if (params.scope === 'workspace') {
    return findWorkspaceRow();
  }
  if (params.scope === 'platform') {
    return findPlatformRow();
  }
  return findPlatformRow() || findWorkspaceRow();
}

export function attachSkillToAgent(params: {
  agentId: string;
  skillName: string;
  scope?: 'platform' | 'workspace';
  enabled?: boolean;
  dataRoot?: string;
}): { ok: boolean; error?: string } {
  const safeAgentId = params.agentId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  const normalizedSkill = params.skillName.trim().toLowerCase();
  if (!safeAgentId || !normalizedSkill) {
    return { ok: false, error: 'agentId and skillName are required.' };
  }
  const skillRow = resolveAttachableSkillRow({
    skillName: params.skillName,
    scope: params.scope,
    dataRoot: params.dataRoot
  });
  if (!skillRow) {
    return { ok: false, error: `Skill "${params.skillName}" not found.` };
  }
  if (skillRow.scope === 'platform' && skillRow.is_published === 0) {
    return { ok: false, error: `Platform skill "${params.skillName}" is unpublished.` };
  }
  return withSkillsDb(params.dataRoot, (db) => {
    const enabledVal = params.enabled === false ? 0 : 1;
    db.prepare(
      `INSERT INTO agent_skills (agent_id, skill_id, enabled, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, skill_id) DO UPDATE SET enabled = excluded.enabled`
    ).run(safeAgentId, skillRow.id, enabledVal, Date.now());
    return { ok: true };
  });
}

export function detachSkillFromAgent(params: {
  agentId: string;
  skillName: string;
  scope?: 'platform' | 'workspace';
  dataRoot?: string;
}): { ok: boolean; error?: string } {
  const safeAgentId = params.agentId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  const normalizedSkill = params.skillName.trim().toLowerCase();
  if (!safeAgentId || !normalizedSkill) {
    return { ok: false, error: 'agentId and skillName are required.' };
  }
  const skillRow = resolveAttachableSkillRow({
    skillName: params.skillName,
    scope: params.scope,
    dataRoot: params.dataRoot
  });
  if (!skillRow) {
    return { ok: false, error: `Skill "${params.skillName}" not found.` };
  }
  withSkillsDb(params.dataRoot, (db) => {
    db.prepare('DELETE FROM agent_skills WHERE agent_id = ? AND skill_id = ?').run(
      safeAgentId,
      skillRow.id
    );
  });
  const platformRoot = resolvePlatformRoot(params.dataRoot);
  if (skillRow.scope === 'platform' && platformRoot !== resolve(getDataLayoutPaths(params.dataRoot).rootDir)) {
    withSkillsDb(platformRoot, (db) => {
      db.prepare('DELETE FROM agent_skills WHERE agent_id = ? AND skill_id = ?').run(
        safeAgentId,
        skillRow.id
      );
    });
  }
  return { ok: true };
}

export function setAgentSkillRelationEnabled(params: {
  agentId: string;
  skillName: string;
  scope?: 'platform' | 'workspace';
  enabled: boolean;
  dataRoot?: string;
}): { ok: boolean; error?: string } {
  const safeAgentId = params.agentId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  const normalizedSkill = params.skillName.trim().toLowerCase();
  if (!safeAgentId || !normalizedSkill) {
    return { ok: false, error: 'agentId and skillName are required.' };
  }
  const skillRow = resolveAttachableSkillRow({
    skillName: params.skillName,
    scope: params.scope,
    dataRoot: params.dataRoot
  });
  if (!skillRow) {
    return { ok: false, error: `Skill "${params.skillName}" not found.` };
  }
  return withSkillsDb(params.dataRoot, (db) => {
    const existing = db
      .prepare('SELECT 1 FROM agent_skills WHERE agent_id = ? AND skill_id = ?')
      .get(safeAgentId, skillRow.id);
    if (!existing) {
      db.prepare(
        'INSERT INTO agent_skills (agent_id, skill_id, enabled, created_at) VALUES (?, ?, ?, ?)'
      ).run(safeAgentId, skillRow.id, params.enabled ? 1 : 0, Date.now());
    } else {
      db.prepare('UPDATE agent_skills SET enabled = ? WHERE agent_id = ? AND skill_id = ?').run(
        params.enabled ? 1 : 0,
        safeAgentId,
        skillRow.id
      );
    }
    return { ok: true };
  });
}

/**
 * Extracts explicit `/skill-name` triggers from a user message.
 */
export function extractExplicitSkillTriggers(
  messageText: string,
  skills: SkillDescriptor[]
): SkillDescriptor[] {
  if (!messageText || skills.length === 0) return [];
  const matches = messageText.match(/(?:^|\s)\/([a-zA-Z0-9._-]+)/g) || [];
  const requested = new Set(matches.map((m) => m.trim().slice(1).toLowerCase()));
  if (requested.size === 0) return [];
  return skills.filter((s) => s.enabled && requested.has(s.name.trim().toLowerCase()));
}

/**
 * Loads full instructions, scripts list, and reference files for a specific skill.
 */
export function loadSkillContent(
  agentId: string,
  skillName: string,
  dataRoot?: string,
  referenceName?: string
): string | null {
  const normalized = skillName.trim().toLowerCase();
  const skills = discoverAgentSkills(agentId, dataRoot).filter((s) => s.enabled);
  const skill = skills.find((s) => s.name.trim().toLowerCase() === normalized);
  if (!skill) return null;

  if (referenceName) {
    const safeRef = referenceName.replace(/[/\\..]+/g, '');
    const refPath = resolve(skill.dirPath, 'references', safeRef);
    if (!existsSync(refPath)) return null;
    return readFileSync(refPath, 'utf-8');
  }

  const parts = [
    `### ${skill.name}${skill.description ? `\n_${skill.description}_` : ''}`,
    skill.body
  ];
  if (skill.scripts.length > 0) {
    parts.push(`Available scripts: ${skill.scripts.join(', ')}`);
  }
  if (skill.references.length > 0) {
    parts.push(`Available references: ${skill.references.join(', ')}`);
  }
  if (skill.requiresTools.length > 0) {
    parts.push(`Required tools: ${skill.requiresTools.join(', ')}`);
  }
  return parts.join('\n\n');
}

/**
 * Loads workspace-level and agent-specific `SKILL.md` files into a bounded prompt block.
 * Automatically switches to progressive disclosure catalog when full content exceeds MAX_SKILLS_CHARS.
 */
export function loadAgentSkillsMarkdown(
  agentId: string,
  dataRoot?: string,
  options: { explicitSkillNames?: string[] } = {}
): string {
  const merged = discoverAgentSkills(agentId, dataRoot).filter(
    (s) => s.enabled && s.validationErrors.length === 0
  );
  if (merged.length === 0) return '';

  const explicitSet = new Set(
    (options.explicitSkillNames || []).map((n) => n.trim().toLowerCase())
  );

  const rendered = merged
    .map((skill) => {
      const header = skill.description ? `### ${skill.name}\n_${skill.description}_` : `### ${skill.name}`;
      return `${header}\n${skill.body}`;
    })
    .join('\n\n');

  if (rendered.length <= MAX_SKILLS_CHARS) {
    return rendered;
  }

  // Progressive disclosure: inject compact catalog + full body only for explicitly triggered skills
  const catalogLines = merged.map((s) => {
    const meta = s.scripts.length > 0 ? ` [scripts: ${s.scripts.join(', ')}]` : '';
    return `- **${s.name}**: ${s.description || 'Skill instructions available'}${meta}`;
  });
  const explicitBlocks = merged
    .filter((s) => explicitSet.has(s.name.trim().toLowerCase()))
    .map((s) => `### ${s.name} (Active)\n${s.body}`);

  const sections = [
    'Use the `load_skill` tool to read full instructions for any skill below when relevant:',
    catalogLines.join('\n')
  ];
  if (explicitBlocks.length > 0) {
    sections.push(explicitBlocks.join('\n\n'));
  }

  const output = sections.join('\n\n');
  return output.length <= MAX_SKILLS_CHARS
    ? output
    : `${output.slice(0, MAX_SKILLS_CHARS)}\n\n[Skills catalog truncated]`;
}

const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function resolveScopedSkillDir(params: {
  name: string;
  scope: SkillScope;
  agentId?: string;
  dataRoot?: string;
}): { ok: true; skillDir: string; normalizedName: string } | { ok: false; error: string } {
  const normalizedName = params.name.trim();
  if (!VALID_SKILL_NAME_RE.test(normalizedName) || normalizedName.includes('..')) {
    return {
      ok: false,
      error: 'Invalid skill name. Use 1-64 alphanumeric, dot, underscore, or hyphen characters.'
    };
  }
  const layout = getDataLayoutPaths(params.dataRoot);
  let baseDir: string;
  if (params.scope === 'platform') {
    baseDir = resolve(layout.rootDir, 'store', 'skill');
  } else if (params.scope === 'agent') {
    const safeAgentId = (params.agentId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeAgentId) {
      return { ok: false, error: 'agentId is required for agent-scoped skills.' };
    }
    baseDir = resolve(layout.agentsDir, safeAgentId, 'skills');
  } else {
    baseDir = resolve(layout.stateDir, 'skills');
  }
  const skillDir = resolve(baseDir, normalizedName);
  if (skillDir !== baseDir && !skillDir.startsWith(`${baseDir}${sep}`)) {
    return { ok: false, error: 'Invalid skill name: path boundary violation.' };
  }
  return { ok: true, skillDir, normalizedName };
}

function syncFrontmatterSkillName(markdown: string, canonicalName: string): string {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n?[\s\S]*)$/);
  if (!fmMatch) return markdown;
  const frontmatter = fmMatch[1];
  const rest = fmMatch[2];
  const updatedFm = /^name:\s*.+$/im.test(frontmatter)
    ? frontmatter.replace(/^name:\s*.+$/im, `name: ${canonicalName}`)
    : `name: ${canonicalName}\n${frontmatter}`;
  return `---\n${updatedFm}\n---${rest}`;
}

export function saveSkillMarkdown(params: {
  name: string;
  markdown: string;
  scope?: SkillScope;
  agentId?: string;
  ownerUserId?: string;
  published?: boolean;
  dataRoot?: string;
}): { ok: boolean; skillDir?: string; error?: string } {
  const scope: SkillScope =
    params.scope === 'platform' ? 'platform' : params.scope === 'agent' ? 'agent' : 'workspace';
  const resolved = resolveScopedSkillDir({
    name: params.name,
    scope,
    agentId: params.agentId,
    dataRoot: params.dataRoot
  });
  if (!resolved.ok) return resolved;

  const syncedMarkdown = syncFrontmatterSkillName(params.markdown, resolved.normalizedName);
  const validated = validateSkillMarkdown(syncedMarkdown, resolved.normalizedName);
  if (!validated.valid) {
    return { ok: false, error: validated.errors.join(' ') || 'Invalid SKILL.md content.' };
  }

  mkdirSync(resolved.skillDir, { recursive: true });
  const filePath = resolve(resolved.skillDir, 'SKILL.md');
  writeFileSync(filePath, syncedMarkdown, 'utf-8');

  const safeAgentId =
    scope === 'agent'
      ? (params.agentId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_') || null
      : null;
  const ownerUserId = scope === 'platform' ? null : (params.ownerUserId ?? null);
  const now = Date.now();

  withSkillsDb(params.dataRoot, (db) => {
    const existing =
      scope === 'platform'
        ? (db
            .prepare('SELECT id, is_published FROM skills WHERE scope = ? AND name = ?')
            .get('platform', resolved.normalizedName) as { id: string; is_published: number } | undefined)
        : scope === 'agent'
          ? (db
              .prepare(
                'SELECT id, is_published FROM skills WHERE scope = ? AND name = ? AND COALESCE(agent_id, \'\') = ? AND COALESCE(owner_user_id, \'\') = ?'
              )
              .get('agent', resolved.normalizedName, safeAgentId ?? '', ownerUserId ?? '') as
              | { id: string; is_published: number }
              | undefined)
          : (db
              .prepare(
                'SELECT id, is_published FROM skills WHERE scope = ? AND name = ? AND COALESCE(owner_user_id, \'\') = ?'
              )
              .get('workspace', resolved.normalizedName, ownerUserId ?? '') as
              | { id: string; is_published: number }
              | undefined);

    if (existing) {
      const nextPublished =
        typeof params.published === 'boolean' ? (params.published ? 1 : 0) : existing.is_published;
      db.prepare(
        'UPDATE skills SET description = ?, file_path = ?, is_published = ?, updated_at = ? WHERE id = ?'
      ).run(validated.description ?? null, filePath, nextPublished, now, existing.id);
    } else {
      const id = randomUUID();
      const isPublished = params.published === false ? 0 : 1;
      db.prepare(
        `INSERT INTO skills (id, name, description, scope, owner_user_id, agent_id, file_path, is_published, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        resolved.normalizedName,
        validated.description ?? null,
        scope,
        ownerUserId,
        safeAgentId,
        filePath,
        isPublished,
        now,
        now
      );
      if (scope === 'agent' && safeAgentId) {
        db.prepare(
          'INSERT OR IGNORE INTO agent_skills (agent_id, skill_id, enabled, created_at) VALUES (?, ?, 1, ?)'
        ).run(safeAgentId, id, now);
      }
    }
  });

  return { ok: true, skillDir: resolved.skillDir };
}

export function deleteSkill(params: {
  name: string;
  scope?: SkillScope;
  agentId?: string;
  ownerUserId?: string;
  dataRoot?: string;
}): { ok: boolean; error?: string } {
  const scope: SkillScope =
    params.scope === 'platform' ? 'platform' : params.scope === 'agent' ? 'agent' : 'workspace';
  const resolved = resolveScopedSkillDir({
    name: params.name,
    scope,
    agentId: params.agentId,
    dataRoot: params.dataRoot
  });
  if (!resolved.ok) return resolved;

  if (!existsSync(resolved.skillDir)) {
    return { ok: false, error: `Skill "${resolved.normalizedName}" not found.` };
  }
  rmSync(resolved.skillDir, { recursive: true, force: true });

  const safeAgentId =
    scope === 'agent'
      ? (params.agentId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_') || ''
      : '';
  const ownerUserId = scope === 'platform' ? '' : (params.ownerUserId ?? '');

  withSkillsDb(params.dataRoot, (db) => {
    if (scope === 'platform') {
      db.prepare('DELETE FROM skills WHERE scope = ? AND name = ?').run(
        'platform',
        resolved.normalizedName
      );
    } else if (scope === 'agent') {
      db.prepare(
        'DELETE FROM skills WHERE scope = ? AND name = ? AND COALESCE(agent_id, \'\') = ? AND COALESCE(owner_user_id, \'\') = ?'
      ).run('agent', resolved.normalizedName, safeAgentId, ownerUserId);
    } else {
      db.prepare(
        'DELETE FROM skills WHERE scope = ? AND name = ? AND COALESCE(owner_user_id, \'\') = ?'
      ).run('workspace', resolved.normalizedName, ownerUserId);
    }
  });

  return { ok: true };
}

export const SKILL_OPENAI_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'load_skill',
      description: 'Load full instructions, available scripts, or a reference file for an agent skill.',
      parameters: {
        type: 'object',
        properties: {
          skill_name: { type: 'string', description: 'Exact name of the skill to load.' },
          reference_name: {
            type: 'string',
            description: 'Optional filename inside the skill references/ directory.'
          }
        },
        required: ['skill_name']
      }
    }
  }
];

export const SKILL_MANAGE_OPENAI_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'skill_manage',
      description:
        'List, create, update, or delete agent-scoped or workspace-scoped SKILL.md SOPs autonomously.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'update', 'delete'],
            description: 'Skill management operation.'
          },
          name: {
            type: 'string',
            description: 'Skill slug name (required for create, update, delete).'
          },
          scope: {
            type: 'string',
            enum: ['agent', 'workspace'],
            description: 'Target scope (default "agent"). Platform skills cannot be mutated.'
          },
          description: {
            type: 'string',
            description: 'Short description for SKILL.md frontmatter (required for create/update).'
          },
          instructions: {
            type: 'string',
            description: 'Markdown instructions body (required for create/update).'
          }
        },
        required: ['action']
      }
    }
  }
];

export function executeSkillManageTool(params: {
  agentId: string;
  dataRoot?: string;
  ownerUserId?: string;
  args: Record<string, unknown>;
}): { ok: boolean; output: string } {
  const action = typeof params.args.action === 'string' ? params.args.action.trim().toLowerCase() : 'list';
  const rawScope = typeof params.args.scope === 'string' ? params.args.scope.trim().toLowerCase() : 'agent';

  if (rawScope === 'platform') {
    return {
      ok: false,
      output: '[skill_manage] Error: platform-scoped skills cannot be modified by agents.'
    };
  }
  const scope: 'agent' | 'workspace' = rawScope === 'workspace' ? 'workspace' : 'agent';

  if (action === 'list') {
    const skills = discoverAgentSkills(params.agentId, params.dataRoot);
    if (skills.length === 0) {
      return { ok: true, output: '[skill_manage] No skills installed.' };
    }
    const lines = skills.map(
      (s) => `- ${s.name} [${s.scope}]${s.description ? `: ${s.description}` : ''}`
    );
    return {
      ok: true,
      output: `[skill_manage] Installed skills (${skills.length}):\n${lines.join('\n')}`
    };
  }

  const name = typeof params.args.name === 'string' ? params.args.name.trim() : '';
  if (!name) {
    return { ok: false, output: `[skill_manage] Error: name is required for action="${action}".` };
  }

  if (action === 'create' || action === 'update') {
    const description =
      typeof params.args.description === 'string' ? params.args.description.trim() : '';
    const instructions =
      typeof params.args.instructions === 'string' ? params.args.instructions.trim() : '';
    if (!description || !instructions) {
      return {
        ok: false,
        output: `[skill_manage] Error: description and instructions are required for action="${action}".`
      };
    }
    const markdown = `---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}\n`;
    const res = saveSkillMarkdown({
      name,
      markdown,
      scope,
      agentId: scope === 'agent' ? params.agentId : undefined,
      ownerUserId: params.ownerUserId,
      dataRoot: params.dataRoot
    });
    if (!res.ok) {
      return { ok: false, output: `[skill_manage] Error: ${res.error || 'failed to save skill.'}` };
    }
    return {
      ok: true,
      output: `[skill_manage] ${action === 'create' ? 'Created' : 'Updated'} ${scope} skill "${name}".`
    };
  }

  if (action === 'delete') {
    const res = deleteSkill({
      name,
      scope,
      agentId: scope === 'agent' ? params.agentId : undefined,
      ownerUserId: params.ownerUserId,
      dataRoot: params.dataRoot
    });
    if (!res.ok) {
      return { ok: false, output: `[skill_manage] Error: ${res.error || 'failed to delete skill.'}` };
    }
    return {
      ok: true,
      output: `[skill_manage] Deleted ${scope} skill "${name}".`
    };
  }

  return { ok: false, output: `[skill_manage] Error: unsupported action "${action}".` };
}
