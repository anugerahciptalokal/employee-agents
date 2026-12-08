import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { randomUUID } from 'crypto';
import type {
  Channel,
  Agent,
  Message,
  QuotedMessage,
  CreateChannelResult,
  CreateAgentResult,
  FileAttachment,
  InteractiveQuestionData
} from '@employee-agents/contracts/types';
import {
  isValidUuid,
  legacyIdToDeterministicUuid,
  LOCAL_USER_SENDER_UUID
} from '@employee-agents/contracts/uuid';
import { getDataLayoutPaths, migrateLegacyDataLayout } from './data-root';
import {
  computeNextRoutineRunAt,
  normalizeDayOfWeek,
  normalizeScheduleTime,
  normalizeTimezone,
  type RoutineScheduleType,
  type RoutineTargetType
} from '../server/routine-schedule';
import { redactSecrets } from '../service/providers/redaction';

export interface WorkspaceDatabaseOptions {
  secretRedactor?: (text: string) => string;
}

export interface ArtifactRecord {
  id: string;
  conversationId: string;
  agentId: string | null;
  title: string;
  fileName: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  version?: number;
  parentArtifactId?: string | null;
  createdAt: number;
}

export interface WorkflowRecord {
  id: string;
  name: string;
  targetType: RoutineTargetType;
  targetId: string;
  agentId: string;
  prompt: string;
  scheduleType: RoutineScheduleType;
  scheduleTime: string | null;
  scheduleDayOfWeek: number | null;
  timezone: string;
  intervalMs: number;
  enabled: boolean;
  lastRunAt: number | null;
  nextRunAt: number;
  createdAt: number;
  lastStatus: 'success' | 'error' | null;
  lastError: string | null;
  consecutiveFailures: number;
}

export interface WorkflowRunRecord {
  id: string;
  workflowId: string;
  targetType: RoutineTargetType;
  targetId: string;
  agentId: string;
  status: 'running' | 'success' | 'error';
  triggerType: 'scheduled' | 'manual';
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export interface UsageRecordInput {
  conversationId?: string | null;
  agentId?: string | null;
  model?: string | null;
  provider?: string | null;
  gatewayId?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
}

export interface UsageModelSummary {
  provider: string;
  model: string;
  requests: number;
  untrackedRequests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageSummary {
  since: number | null;
  totals: {
    requests: number;
    untrackedRequests: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
  };
  models: UsageModelSummary[];
}

export interface PairedDeviceRecord {
  id: string;
  deviceName: string;
  platform: string;
  clientType: string;
  pairedAt: number;
  lastActiveAt: number;
  ipAddress?: string;
  isRevoked: number;
}

export class WorkspaceDatabase {
  private db: Database.Database;
  private readonly redactText: (text: string) => string;

  constructor(dbPath?: string, options: WorkspaceDatabaseOptions = {}) {
    if (!dbPath) {
      migrateLegacyDataLayout();
    }

    const layout = getDataLayoutPaths();
    const targetPath = dbPath || layout.dbPath;
    const targetDir = dirname(targetPath);
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }

    this.db = new Database(targetPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = OFF');
    this.redactText = options.secretRedactor ?? ((text: string) => redactSecrets(text));

    this.initTables();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        description TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        leader_agent_id TEXT,
        agent_ids TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        model TEXT NOT NULL,
        system_prompt TEXT,
        allowed_tools_json TEXT,
        denied_tools_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        content TEXT NOT NULL,
        reply_to_json TEXT,
        request_id TEXT,
        attachment_path TEXT,
        is_starred INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (channel_id) REFERENCES channels(id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_id ON messages(channel_id);

      CREATE TABLE IF NOT EXISTS workspace_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paired_devices (
        id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        client_type TEXT NOT NULL,
        paired_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        ip_address TEXT,
        is_revoked INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_paired_devices_active ON paired_devices(is_revoked, last_active_at);
      DELETE FROM paired_devices WHERE client_type = 'browser' OR platform = 'web';

      CREATE TABLE IF NOT EXISTS agent_memories (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        text TEXT NOT NULL,
        source_turn_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_memories_owner ON agent_memories(owner_id, owner_type);

      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        conversation_id TEXT,
        agent_id TEXT,
        model TEXT,
        provider TEXT,
        gateway_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_usage_events_created_at ON usage_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_events_model ON usage_events(model);

      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL,
        compacted_until_message_id TEXT NOT NULL,
        compacted_message_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turn_traces (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        agent_id TEXT,
        model TEXT,
        status TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        tool_calls_json TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_turn_traces_created_at ON turn_traces(created_at DESC);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        agent_id TEXT,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'superadmin',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        admin_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_conversation_id ON artifacts(conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT 'agent',
        target_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        schedule_type TEXT NOT NULL DEFAULT 'interval',
        schedule_time TEXT,
        schedule_day_of_week INTEGER,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        interval_ms INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        next_run_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_status TEXT,
        last_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_workflows_next_run ON workflows(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        trigger_type TEXT NOT NULL DEFAULT 'scheduled',
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow_id ON workflow_runs(workflow_id, started_at DESC);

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
        PRIMARY KEY (agent_id, skill_id),
        FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
      );
    `);

    try {
      this.db.exec('ALTER TABLE messages ADD COLUMN reply_to_json TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE messages ADD COLUMN request_id TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE messages ADD COLUMN attachment_path TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE messages ADD COLUMN interactive_question_json TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_messages_channel_request_id ON messages(channel_id, request_id);'
      );
    } catch {
      // Index already exists
    }

    try {
      this.db.exec('ALTER TABLE agents ADD COLUMN allowed_tools_json TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE agents ADD COLUMN denied_tools_json TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE artifacts ADD COLUMN parent_artifact_id TEXT;');
    } catch {
      // Column already exists
    }

    try {
      this.db.exec('ALTER TABLE turn_traces ADD COLUMN tool_calls_json TEXT;');
    } catch {
      // Column already exists
    }

    const workflowColumnMigrations = [
      "ALTER TABLE workflows ADD COLUMN target_type TEXT NOT NULL DEFAULT 'agent';",
      "ALTER TABLE workflows ADD COLUMN target_id TEXT NOT NULL DEFAULT '';",
      "ALTER TABLE workflows ADD COLUMN schedule_type TEXT NOT NULL DEFAULT 'interval';",
      'ALTER TABLE workflows ADD COLUMN schedule_time TEXT;',
      'ALTER TABLE workflows ADD COLUMN schedule_day_of_week INTEGER;',
      "ALTER TABLE workflows ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC';",
      'ALTER TABLE workflows ADD COLUMN last_status TEXT;',
      'ALTER TABLE workflows ADD COLUMN last_error TEXT;',
      'ALTER TABLE workflows ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;'
    ];
    for (const ddl of workflowColumnMigrations) {
      try {
        this.db.exec(ddl);
      } catch {
        // Column already exists
      }
    }
    try {
      this.db.exec("UPDATE workflows SET target_id = agent_id WHERE target_id = '' AND agent_id != '';");
    } catch {
      // Ignore backfill failure
    }

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS agent_memories_fts
        USING fts5(id UNINDEXED, owner_id UNINDEXED, owner_type UNINDEXED, text);
      `);
      this.db.exec(`
        INSERT INTO agent_memories_fts(id, owner_id, owner_type, text)
        SELECT m.id, m.owner_id, m.owner_type, m.text
        FROM agent_memories m
        WHERE NOT EXISTS (SELECT 1 FROM agent_memories_fts f WHERE f.id = m.id);
      `);
    } catch {
      // FTS5 unavailable in this SQLite build; searchMemories falls back to LIKE
    }

    this.migrateLegacyIdsToUuid();
  }

  /**
   * Transactional, idempotent, collision-checked migration of any legacy non-UUID
   * identifiers in SQLite (`agents`, `channels`, `messages`) to canonical RFC 4122 UUIDs.
   * Existing canonical UUIDs are preserved unchanged (normalized to lowercase).
   * If a collision is detected, the transaction aborts and throws without modifying data.
   */
  public migrateLegacyIdsToUuid(): {
    migratedAgents: number;
    migratedChannels: number;
    migratedMessages: number;
  } {
    const migrateTx = this.db.transaction(() => {
      const agentRows = this.db
        .prepare('SELECT id FROM agents')
        .all() as Array<{ id: string }>;
      const channelRows = this.db
        .prepare('SELECT id, leader_agent_id, agent_ids FROM channels')
        .all() as Array<{
          id: string;
          leader_agent_id: string | null;
          agent_ids: string | null;
        }>;
      const messageRows = this.db
        .prepare('SELECT id, channel_id, sender_id, reply_to_json, request_id FROM messages')
        .all() as Array<{
          id: string;
          channel_id: string;
          sender_id: string;
          reply_to_json: string | null;
          request_id: string | null;
        }>;

      // 1. Pre-flight collision audit across primary keys
      const checkPrimaryCollision = (tableName: string, ids: string[]) => {
        const targetToSource = new Map<string, string>();
        for (const rawId of ids) {
          const targetUuid = isValidUuid(rawId)
            ? rawId.trim().toLowerCase()
            : legacyIdToDeterministicUuid(rawId);
          const existingSource = targetToSource.get(targetUuid);
          if (existingSource !== undefined && existingSource !== rawId) {
            throw new Error(
              `UUID migration collision detected in ${tableName}: "${existingSource}" and "${rawId}" both map to "${targetUuid}".`
            );
          }
          targetToSource.set(targetUuid, rawId);
        }
      };

      checkPrimaryCollision(
        'agents',
        agentRows.map((r) => r.id)
      );
      checkPrimaryCollision(
        'channels',
        channelRows.map((r) => r.id)
      );
      checkPrimaryCollision(
        'messages',
        messageRows.map((r) => r.id)
      );

      // Verify no agent and channel map to the same conversation UUID
      const agentTargetSet = new Set(
        agentRows.map((r) =>
          isValidUuid(r.id) ? r.id.trim().toLowerCase() : legacyIdToDeterministicUuid(r.id)
        )
      );
      for (const ch of channelRows) {
        const chTarget = isValidUuid(ch.id)
          ? ch.id.trim().toLowerCase()
          : legacyIdToDeterministicUuid(ch.id);
        if (agentTargetSet.has(chTarget)) {
          throw new Error(
            `UUID migration cross-entity collision detected: channel "${ch.id}" collides with an agent on UUID "${chTarget}".`
          );
        }
      }

      let migratedAgents = 0;
      let migratedChannels = 0;
      let migratedMessages = 0;

      const updateAgentIdStmt = this.db.prepare('UPDATE agents SET id = ? WHERE id = ?');
      for (const a of agentRows) {
        const nextId = isValidUuid(a.id)
          ? a.id.trim().toLowerCase()
          : legacyIdToDeterministicUuid(a.id);
        if (nextId !== a.id) {
          updateAgentIdStmt.run(nextId, a.id);
          migratedAgents++;
        }
      }

      const updateChannelStmt = this.db.prepare(
        'UPDATE channels SET id = ?, leader_agent_id = ?, agent_ids = ? WHERE id = ?'
      );
      for (const c of channelRows) {
        const nextId = isValidUuid(c.id)
          ? c.id.trim().toLowerCase()
          : legacyIdToDeterministicUuid(c.id);
        const nextLeaderId = c.leader_agent_id
          ? isValidUuid(c.leader_agent_id)
            ? c.leader_agent_id.trim().toLowerCase()
            : legacyIdToDeterministicUuid(c.leader_agent_id)
          : null;

        let nextAgentIdsJson = c.agent_ids;
        let agentIdsChanged = false;
        if (c.agent_ids) {
          try {
            const parsed = JSON.parse(c.agent_ids);
            if (Array.isArray(parsed)) {
              const mapped = parsed.map((aid: unknown) => {
                const str = String(aid || '');
                return isValidUuid(str)
                  ? str.trim().toLowerCase()
                  : legacyIdToDeterministicUuid(str);
              });
              const serialized = JSON.stringify(mapped);
              if (serialized !== c.agent_ids) {
                nextAgentIdsJson = serialized;
                agentIdsChanged = true;
              }
            }
          } catch {
            // Keep malformed JSON untouched
          }
        }

        if (nextId !== c.id || nextLeaderId !== c.leader_agent_id || agentIdsChanged) {
          updateChannelStmt.run(nextId, nextLeaderId, nextAgentIdsJson, c.id);
          migratedChannels++;
        }
      }

      const updateMessageStmt = this.db.prepare(
        'UPDATE messages SET id = ?, channel_id = ?, sender_id = ?, reply_to_json = ?, request_id = ? WHERE id = ?'
      );
      for (const m of messageRows) {
        const nextId = isValidUuid(m.id)
          ? m.id.trim().toLowerCase()
          : legacyIdToDeterministicUuid(m.id);
        const nextChannelId = isValidUuid(m.channel_id)
          ? m.channel_id.trim().toLowerCase()
          : legacyIdToDeterministicUuid(m.channel_id);
        const nextSenderId = isValidUuid(m.sender_id)
          ? m.sender_id.trim().toLowerCase()
          : legacyIdToDeterministicUuid(m.sender_id);
        const nextRequestId = m.request_id
          ? isValidUuid(m.request_id)
            ? m.request_id.trim().toLowerCase()
            : legacyIdToDeterministicUuid(m.request_id)
          : null;

        let nextReplyToJson = m.reply_to_json;
        let replyToChanged = false;
        if (m.reply_to_json) {
          try {
            const parsed = JSON.parse(m.reply_to_json) as QuotedMessage;
            if (parsed && typeof parsed.id === 'string') {
              const nextReplyId = isValidUuid(parsed.id)
                ? parsed.id.trim().toLowerCase()
                : legacyIdToDeterministicUuid(parsed.id);
              if (nextReplyId !== parsed.id) {
                nextReplyToJson = JSON.stringify({
                  ...parsed,
                  id: nextReplyId
                });
                replyToChanged = true;
              }
            }
          } catch {
            // Ignore malformed reply_to_json
          }
        }

        if (
          nextId !== m.id ||
          nextChannelId !== m.channel_id ||
          nextSenderId !== m.sender_id ||
          nextRequestId !== m.request_id ||
          replyToChanged
        ) {
          updateMessageStmt.run(
            nextId,
            nextChannelId,
            nextSenderId,
            nextReplyToJson,
            nextRequestId,
            m.id
          );
          migratedMessages++;
        }
      }

      return { migratedAgents, migratedChannels, migratedMessages };
    });

    return migrateTx();
  }

  // Channel Operations
  public getAllChannels(): Channel[] {
    const rows = this.db.prepare(`
      SELECT id, name, description, is_default as isDefault,
             leader_agent_id as leaderAgentId, agent_ids as agentIds,
             created_at as createdAt
      FROM channels
      ORDER BY created_at ASC
    `).all() as Array<{
      id: string;
      name: string;
      description: string | null;
      isDefault: number;
      leaderAgentId: string | null;
      agentIds: string | null;
      createdAt: number;
    }>;

    return rows.map((r) => {
      let parsedAgentIds: string[] | undefined = undefined;
      if (r.agentIds) {
        try {
          parsedAgentIds = JSON.parse(r.agentIds);
        } catch {
          parsedAgentIds = undefined;
        }
      }

      return {
        id: r.id,
        name: r.name,
        description: r.description || undefined,
        isDefault: Boolean(r.isDefault),
        leaderAgentId: r.leaderAgentId || undefined,
        agentIds: parsedAgentIds,
        createdAt: r.createdAt
      };
    });
  }

  public createChannel(
    name: string,
    description?: string,
    agentIds?: string[],
    leaderAgentId?: string,
    id?: string
  ): CreateChannelResult {
    const trimmed = (name || '').trim();

    if (!trimmed || trimmed.length < 1 || trimmed.length > 64) {
      return {
        success: false,
        error: 'Channel name must be between 1 and 64 characters.'
      };
    }

    let channelId: string;
    if (id !== undefined && id.trim() !== '') {
      if (!isValidUuid(id.trim())) {
        return {
          success: false,
          error: 'Channel ID must be a canonical UUID.'
        };
      }
      channelId = id.trim().toLowerCase();
      if (this.getChannelById(channelId) || this.getAgentById(channelId)) {
        return {
          success: false,
          error: 'Channel ID already exists.'
        };
      }
    } else {
      channelId = randomUUID().toLowerCase();
    }

    if (leaderAgentId !== undefined && leaderAgentId.trim() !== '') {
      if (!isValidUuid(leaderAgentId.trim())) {
        return {
          success: false,
          error: 'Leader agent ID must be a canonical UUID.'
        };
      }
    }

    if (agentIds && agentIds.some((aid) => !isValidUuid(aid))) {
      return {
        success: false,
        error: 'All channel member agent IDs must be canonical UUIDs.'
      };
    }

    const existing = this.db.prepare('SELECT id FROM channels WHERE LOWER(name) = LOWER(?)').get(trimmed);
    if (existing) {
      return {
        success: false,
        error: `Channel "${trimmed}" already exists.`
      };
    }

    const normalizedAgentIds = agentIds?.map((aid) => aid.trim().toLowerCase());
    const normalizedLeaderId = leaderAgentId ? leaderAgentId.trim().toLowerCase() : undefined;

    const newChannel: Channel = {
      id: channelId,
      name: trimmed,
      description,
      isDefault: false,
      agentIds: normalizedAgentIds,
      leaderAgentId: normalizedLeaderId,
      createdAt: Date.now()
    };

    this.db.prepare(`
      INSERT INTO channels (id, name, description, is_default, leader_agent_id, agent_ids, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      newChannel.id,
      newChannel.name,
      newChannel.description || null,
      0,
      newChannel.leaderAgentId || null,
      newChannel.agentIds ? JSON.stringify(newChannel.agentIds) : null,
      newChannel.createdAt
    );

    return {
      success: true,
      channel: newChannel
    };
  }

  private parseToolListJson(raw: string | null | undefined): string[] | undefined {
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : undefined;
    } catch {
      return undefined;
    }
  }

  // Agent Operations
  public getAllAgents(): Agent[] {
    const rows = this.db.prepare(`
      SELECT id, name, model, system_prompt as systemPrompt,
             allowed_tools_json as allowedToolsJson,
             denied_tools_json as deniedToolsJson,
             created_at as createdAt
      FROM agents
      ORDER BY created_at ASC
    `).all() as Array<{
      id: string;
      name: string;
      model: string;
      systemPrompt: string | null;
      allowedToolsJson: string | null;
      deniedToolsJson: string | null;
      createdAt: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      model: r.model,
      systemPrompt: r.systemPrompt || undefined,
      allowedTools: this.parseToolListJson(r.allowedToolsJson),
      deniedTools: this.parseToolListJson(r.deniedToolsJson),
      createdAt: r.createdAt
    }));
  }

  public getAgentById(agentId: string): Agent | null {
    if (!agentId || !agentId.trim()) return null;
    const row = this.db
      .prepare(
        `
      SELECT id, name, model, system_prompt as systemPrompt,
             allowed_tools_json as allowedToolsJson,
             denied_tools_json as deniedToolsJson,
             created_at as createdAt
      FROM agents
      WHERE id = ?
    `
      )
      .get(agentId.trim().toLowerCase()) as
      | {
          id: string;
          name: string;
          model: string;
          systemPrompt: string | null;
          allowedToolsJson: string | null;
          deniedToolsJson: string | null;
          createdAt: number;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      model: row.model,
      systemPrompt: row.systemPrompt || undefined,
      allowedTools: this.parseToolListJson(row.allowedToolsJson),
      deniedTools: this.parseToolListJson(row.deniedToolsJson),
      createdAt: row.createdAt
    };
  }

  public getChannelById(channelId: string): Channel | null {
    if (!channelId || !channelId.trim()) return null;
    const row = this.db
      .prepare(
        `
      SELECT id, name, description, is_default as isDefault,
             leader_agent_id as leaderAgentId, agent_ids as agentIds,
             created_at as createdAt
      FROM channels
      WHERE id = ?
    `
      )
      .get(channelId.trim().toLowerCase()) as
      | {
          id: string;
          name: string;
          description: string | null;
          isDefault: number;
          leaderAgentId: string | null;
          agentIds: string | null;
          createdAt: number;
        }
      | undefined;

    if (!row) return null;
    let parsedAgentIds: string[] | undefined = undefined;
    if (row.agentIds) {
      try {
        parsedAgentIds = JSON.parse(row.agentIds);
      } catch {
        parsedAgentIds = undefined;
      }
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description || undefined,
      isDefault: Boolean(row.isDefault),
      leaderAgentId: row.leaderAgentId || undefined,
      agentIds: parsedAgentIds,
      createdAt: row.createdAt
    };
  }

  public createAgent(
    data: Omit<Agent, 'id' | 'createdAt'> & { id?: string; createdAt?: number }
  ): CreateAgentResult {
    const trimmedName = (data.name || '').trim();
    if (!trimmedName || trimmedName.length > 64) {
      return {
        success: false,
        error: 'Agent name must be between 1 and 64 characters.'
      };
    }

    let requestedId: string;
    if (data.id !== undefined && data.id.trim() !== '') {
      if (!isValidUuid(data.id.trim())) {
        return {
          success: false,
          error: 'Agent ID must be a canonical UUID.'
        };
      }
      requestedId = data.id.trim().toLowerCase();
      if (this.getAgentById(requestedId) || this.getChannelById(requestedId)) {
        return {
          success: false,
          error: 'Agent with this ID already exists.'
        };
      }
    } else {
      requestedId = randomUUID().toLowerCase();
    }

    const newAgent: Agent = {
      id: requestedId,
      name: trimmedName,
      model: (data.model || 'claude-3-5-sonnet').trim(),
      systemPrompt: data.systemPrompt,
      allowedTools: data.allowedTools,
      deniedTools: data.deniedTools,
      createdAt: data.createdAt ?? Date.now()
    };

    this.db.prepare(`
      INSERT INTO agents (id, name, model, system_prompt, allowed_tools_json, denied_tools_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      newAgent.id,
      newAgent.name,
      newAgent.model,
      newAgent.systemPrompt || null,
      newAgent.allowedTools ? JSON.stringify(newAgent.allowedTools) : null,
      newAgent.deniedTools ? JSON.stringify(newAgent.deniedTools) : null,
      newAgent.createdAt
    );

    return {
      success: true,
      agent: newAgent
    };
  }

  public deleteAgent(agentId: string): boolean {
    if (!agentId || !agentId.trim()) return false;
    const normalizedId = agentId.trim().toLowerCase();
    const res = this.db
      .prepare('DELETE FROM agents WHERE id = ?')
      .run(normalizedId);
    if (res.changes > 0) {
      this.db.prepare('DELETE FROM messages WHERE channel_id = ?').run(normalizedId);
      this.db.prepare('DELETE FROM artifacts WHERE conversation_id = ? OR agent_id = ?').run(normalizedId, normalizedId);
      this.db.prepare('DELETE FROM agent_memories WHERE owner_id = ?').run(normalizedId);
      try {
        this.db.prepare('DELETE FROM agent_memories_fts WHERE owner_id = ?').run(normalizedId);
      } catch {
        // Ignore if FTS5 unavailable
      }
      const channels = this.db
        .prepare('SELECT id, leader_agent_id, agent_ids FROM channels')
        .all() as Array<{ id: string; leader_agent_id: string | null; agent_ids: string | null }>;
      const updateStmt = this.db.prepare(
        'UPDATE channels SET leader_agent_id = ?, agent_ids = ? WHERE id = ?'
      );
      for (const ch of channels) {
        let nextAgentIds = ch.agent_ids;
        let changed = ch.leader_agent_id === normalizedId;
        const nextLeader = ch.leader_agent_id === normalizedId ? null : ch.leader_agent_id;
        if (ch.agent_ids) {
          try {
            const parsed = JSON.parse(ch.agent_ids);
            if (Array.isArray(parsed)) {
              const filtered = parsed.filter((id) => id !== normalizedId);
              if (filtered.length !== parsed.length) {
                nextAgentIds = JSON.stringify(filtered);
                changed = true;
              }
            }
          } catch {
            // Keep unparseable value untouched
          }
        }
        if (changed) {
          updateStmt.run(nextLeader, nextAgentIds, ch.id);
        }
      }
    }
    return res.changes > 0;
  }

  public deleteChannel(channelId: string): boolean {
    if (!channelId || !channelId.trim()) return false;
    const normalizedId = channelId.trim().toLowerCase();
    const res = this.db
      .prepare('DELETE FROM channels WHERE id = ?')
      .run(normalizedId);
    if (res.changes > 0) {
      this.db.prepare('DELETE FROM messages WHERE channel_id = ?').run(normalizedId);
      this.db.prepare('DELETE FROM artifacts WHERE conversation_id = ? OR agent_id = ?').run(normalizedId, normalizedId);
      this.db.prepare('DELETE FROM agent_memories WHERE owner_id = ?').run(normalizedId);
      try {
        this.db.prepare('DELETE FROM agent_memories_fts WHERE owner_id = ?').run(normalizedId);
      } catch {
        // Ignore if FTS5 unavailable
      }
    }
    return res.changes > 0;
  }

  public updateAgentModel(agentId: string, model: string): boolean {
    const res = this.db
      .prepare('UPDATE agents SET model = ? WHERE id = ?')
      .run(model.trim(), agentId.trim().toLowerCase());
    return res.changes > 0;
  }

  // Message Operations
  private hydrateMessageRow(r: {
    id: string;
    channelId: string;
    senderId: string;
    senderName: string;
    senderType: 'user' | 'agent';
    content: string;
    replyToJson: string | null;
    attachmentPath?: string | null;
    interactiveQuestionJson?: string | null;
    isStarred: number;
    createdAt: number;
  }): Message {
    let replyTo: QuotedMessage | undefined;
    if (r.replyToJson) {
      try {
        const parsed = JSON.parse(r.replyToJson) as QuotedMessage;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.content === 'string') {
          replyTo = {
            id: parsed.id,
            senderName: this.redactText(String(parsed.senderName || '')),
            content: this.redactText(String(parsed.content || '')),
            ...(typeof parsed.attachmentPath === 'string' && parsed.attachmentPath.trim()
              ? { attachmentPath: parsed.attachmentPath.trim() }
              : {}),
            ...(typeof parsed.attachmentName === 'string' && parsed.attachmentName.trim()
              ? { attachmentName: parsed.attachmentName.trim() }
              : {}),
            ...(typeof parsed.attachmentMimeType === 'string' && parsed.attachmentMimeType.trim()
              ? { attachmentMimeType: parsed.attachmentMimeType.trim() }
              : {})
          };
        }
      } catch {
        replyTo = undefined;
      }
    }

    const safeAttachmentPath =
      r.attachmentPath && typeof r.attachmentPath === 'string' && r.attachmentPath.trim()
        ? r.attachmentPath.trim()
        : undefined;

    let attachments: FileAttachment[] | undefined;
    if (safeAttachmentPath) {
      const fileName = safeAttachmentPath.split('/').pop() || 'attachment';
      const isImg = /\.(jpe?g|png|gif|webp|svg)$/i.test(fileName);
      attachments = [
        {
          id: `att-${r.id}`,
          name: fileName,
          originalName: fileName,
          size: 0,
          mimeType: isImg
            ? `image/${fileName.split('.').pop()?.toLowerCase() || 'jpeg'}`
            : 'application/octet-stream',
          relativePath: safeAttachmentPath,
          createdAt: r.createdAt
        }
      ];
    }

    let interactiveQuestion: InteractiveQuestionData | undefined;
    if (r.interactiveQuestionJson) {
      try {
        const parsed = JSON.parse(r.interactiveQuestionJson) as InteractiveQuestionData;
        if (parsed && typeof parsed.question === 'string' && Array.isArray(parsed.options) && parsed.options.length > 0) {
          interactiveQuestion = parsed;
        }
      } catch {
        interactiveQuestion = undefined;
      }
    }

    return {
      id: r.id,
      channelId: r.channelId,
      senderId: r.senderId,
      senderName: r.senderName,
      senderType: r.senderType,
      content: r.content,
      ...(replyTo ? { replyTo } : {}),
      ...(safeAttachmentPath ? { attachmentPath: safeAttachmentPath } : {}),
      ...(attachments ? { attachments } : {}),
      ...(interactiveQuestion ? { interactiveQuestion } : {}),
      isStarred: Boolean(r.isStarred),
      createdAt: r.createdAt
    };
  }

  public getMessages(channelId: string): Message[] {
    if (!channelId || !channelId.trim()) return [];
    const rows = this.db.prepare(`
      SELECT id, channel_id as channelId, sender_id as senderId, sender_name as senderName,
             sender_type as senderType, content, reply_to_json as replyToJson,
             attachment_path as attachmentPath, interactive_question_json as interactiveQuestionJson,
             is_starred as isStarred, created_at as createdAt
      FROM messages
      WHERE channel_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(channelId.trim().toLowerCase()) as Array<{
      id: string;
      channelId: string;
      senderId: string;
      senderName: string;
      senderType: 'user' | 'agent';
      content: string;
      replyToJson: string | null;
      attachmentPath?: string | null;
      interactiveQuestionJson?: string | null;
      isStarred: number;
      createdAt: number;
    }>;

    return rows.map((r) => this.hydrateMessageRow(r));
  }

  public getMessagesPaginated(
    channelId: string,
    options?: { limit?: number; beforeCreatedAt?: number }
  ): { messages: Message[]; hasMore: boolean; totalCount: number } {
    if (!channelId || !channelId.trim()) {
      return { messages: [], hasMore: false, totalCount: 0 };
    }
    const normalizedId = channelId.trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const beforeCreatedAt =
      typeof options?.beforeCreatedAt === 'number' && Number.isFinite(options.beforeCreatedAt)
        ? options.beforeCreatedAt
        : null;

    const countRow = this.db
      .prepare('SELECT COUNT(*) as total FROM messages WHERE channel_id = ?')
      .get(normalizedId) as { total: number } | undefined;
    const totalCount = Number(countRow?.total ?? 0);

    const rows = (
      beforeCreatedAt !== null
        ? this.db
            .prepare(
              `
      SELECT id, channel_id as channelId, sender_id as senderId, sender_name as senderName,
             sender_type as senderType, content, reply_to_json as replyToJson,
             attachment_path as attachmentPath, interactive_question_json as interactiveQuestionJson,
             is_starred as isStarred, created_at as createdAt
      FROM messages
      WHERE channel_id = ? AND created_at < ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `
            )
            .all(normalizedId, beforeCreatedAt, limit + 1)
        : this.db
            .prepare(
              `
      SELECT id, channel_id as channelId, sender_id as senderId, sender_name as senderName,
             sender_type as senderType, content, reply_to_json as replyToJson,
             attachment_path as attachmentPath, interactive_question_json as interactiveQuestionJson,
             is_starred as isStarred, created_at as createdAt
      FROM messages
      WHERE channel_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `
            )
            .all(normalizedId, limit + 1)
    ) as Array<{
      id: string;
      channelId: string;
      senderId: string;
      senderName: string;
      senderType: 'user' | 'agent';
      content: string;
      replyToJson: string | null;
      attachmentPath?: string | null;
      interactiveQuestionJson?: string | null;
      isStarred: number;
      createdAt: number;
    }>;

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    sliced.reverse();
    return {
      messages: sliced.map((r) => this.hydrateMessageRow(r)),
      hasMore,
      totalCount
    };
  }

  public getMessageById(channelId: string, messageId: string): Message | null {
    if (!channelId || !messageId) return null;
    const row = this.db
      .prepare(
        `
      SELECT id, channel_id as channelId, sender_id as senderId, sender_name as senderName,
             sender_type as senderType, content, reply_to_json as replyToJson,
             attachment_path as attachmentPath, interactive_question_json as interactiveQuestionJson,
             is_starred as isStarred, created_at as createdAt
      FROM messages
      WHERE channel_id = ? AND id = ?
    `
      )
      .get(channelId.trim().toLowerCase(), messageId.trim().toLowerCase()) as
      | {
          id: string;
          channelId: string;
          senderId: string;
          senderName: string;
          senderType: 'user' | 'agent';
          content: string;
          replyToJson: string | null;
          attachmentPath?: string | null;
          interactiveQuestionJson?: string | null;
          isStarred: number;
          createdAt: number;
        }
      | undefined;

    if (!row) return null;
    return this.hydrateMessageRow(row);
  }

  /**
   * Returns all messages in a conversation correlated with a given requestId.
   * Used for persistent idempotency and retry deduplication across app restarts.
   */
  public getMessagesByRequestId(channelId: string, requestId: string): Message[] {
    if (!channelId || !requestId) return [];
    const rows = this.db
      .prepare(
        `
      SELECT id, channel_id as channelId, sender_id as senderId, sender_name as senderName,
             sender_type as senderType, content, reply_to_json as replyToJson,
             attachment_path as attachmentPath, interactive_question_json as interactiveQuestionJson,
             is_starred as isStarred, created_at as createdAt
      FROM messages
      WHERE channel_id = ? AND request_id = ?
      ORDER BY created_at ASC, rowid ASC
    `
      )
      .all(channelId.trim().toLowerCase(), requestId.trim().toLowerCase()) as Array<{
      id: string;
      channelId: string;
      senderId: string;
      senderName: string;
      senderType: 'user' | 'agent';
      content: string;
      replyToJson: string | null;
      attachmentPath?: string | null;
      interactiveQuestionJson?: string | null;
      isStarred: number;
      createdAt: number;
    }>;

    return rows.map((r) => this.hydrateMessageRow(r));
  }

  public toggleStarMessage(messageId: string): boolean {
    const normalizedId = (messageId || '').trim().toLowerCase();
    const row = this.db.prepare('SELECT is_starred FROM messages WHERE id = ?').get(normalizedId) as { is_starred: number } | undefined;
    if (!row) return false;
    const nextVal = row.is_starred ? 0 : 1;
    this.db.prepare('UPDATE messages SET is_starred = ? WHERE id = ?').run(nextVal, normalizedId);
    return true;
  }

  public addMessage(
    channelId: string,
    content: string,
    senderType: 'user' | 'agent' = 'user',
    senderName: string = 'You',
    senderId?: string,
    replyTo?: QuotedMessage,
    requestId?: string,
    attachmentPath?: string,
    messageId?: string,
    interactiveQuestion?: InteractiveQuestionData
  ): Message {
    const normalizedChannelId = isValidUuid(channelId)
      ? channelId.trim().toLowerCase()
      : legacyIdToDeterministicUuid(channelId);

    const finalId =
      messageId && isValidUuid(messageId)
        ? messageId.trim().toLowerCase()
        : randomUUID().toLowerCase();

    // Idempotency: return existing message if already inserted with this ID
    const existing = this.db.prepare('SELECT id FROM messages WHERE id = ?').get(finalId);
    if (existing) {
      const found = this.getMessageById(normalizedChannelId, finalId);
      if (found) return found;
    }

    const resolvedSenderId = senderId
      ? isValidUuid(senderId)
        ? senderId.trim().toLowerCase()
        : legacyIdToDeterministicUuid(senderId)
      : senderType === 'user'
        ? LOCAL_USER_SENDER_UUID
        : randomUUID().toLowerCase();

    const normalizedRequestId =
      requestId && isValidUuid(requestId) ? requestId.trim().toLowerCase() : null;

    const sanitizedContent = this.redactText(content);
    const sanitizedSenderName = this.redactText(senderName);
    const sanitizedReplyTo = replyTo
      ? {
          id: isValidUuid(replyTo.id)
            ? replyTo.id.trim().toLowerCase()
            : legacyIdToDeterministicUuid(replyTo.id),
          senderName: this.redactText(String(replyTo.senderName || '')),
          content: this.redactText(String(replyTo.content || '')),
          ...(typeof replyTo.attachmentPath === 'string' && replyTo.attachmentPath.trim()
            ? { attachmentPath: replyTo.attachmentPath.trim() }
            : {}),
          ...(typeof replyTo.attachmentName === 'string' && replyTo.attachmentName.trim()
            ? { attachmentName: replyTo.attachmentName.trim() }
            : {}),
          ...(typeof replyTo.attachmentMimeType === 'string' && replyTo.attachmentMimeType.trim()
            ? { attachmentMimeType: replyTo.attachmentMimeType.trim() }
            : {})
        }
      : undefined;

    const safeAttachmentPath = attachmentPath && typeof attachmentPath === 'string' && attachmentPath.trim()
      ? attachmentPath.trim()
      : undefined;

    const validInteractiveQuestion =
      interactiveQuestion &&
      typeof interactiveQuestion.question === 'string' &&
      Array.isArray(interactiveQuestion.options) &&
      interactiveQuestion.options.length > 0
        ? interactiveQuestion
        : undefined;

    const message: Message = {
      id: finalId,
      channelId: normalizedChannelId,
      senderId: resolvedSenderId,
      senderName: sanitizedSenderName,
      senderType,
      content: sanitizedContent,
      ...(sanitizedReplyTo ? { replyTo: sanitizedReplyTo } : {}),
      ...(safeAttachmentPath ? { attachmentPath: safeAttachmentPath } : {}),
      ...(validInteractiveQuestion ? { interactiveQuestion: validInteractiveQuestion } : {}),
      createdAt: Date.now()
    };

    this.db.prepare(`
      INSERT INTO messages (id, channel_id, sender_id, sender_name, sender_type, content, reply_to_json, request_id, attachment_path, interactive_question_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      message.id,
      message.channelId,
      message.senderId,
      message.senderName,
      message.senderType,
      message.content,
      sanitizedReplyTo ? JSON.stringify(sanitizedReplyTo) : null,
      normalizedRequestId,
      safeAttachmentPath || null,
      validInteractiveQuestion ? JSON.stringify(validInteractiveQuestion) : null,
      message.createdAt
    );

    return message;
  }

  public getWorkspaceState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM workspace_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  public setWorkspaceState(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO workspace_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, value);
  }

  public getActiveConversation(): {
    activeConversationId: string;
    activeConversationType: 'channel' | 'agent';
  } {
    const id = this.getWorkspaceState('active_conversation_id') || '';
    const rawType = this.getWorkspaceState('active_conversation_type');
    const type = rawType === 'agent' ? 'agent' : 'channel';
    return { activeConversationId: id, activeConversationType: type };
  }

  public setActiveConversation(id: string, type: 'channel' | 'agent' = 'channel'): void {
    if (id) {
      this.setWorkspaceState('active_conversation_id', id);
      this.setWorkspaceState('active_conversation_type', type);
    }
  }

  public getPinnedConversationIds(): string[] {
    const raw = this.getWorkspaceState('chat.pinnedConversations');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const unique: string[] = [];
      for (const entry of parsed) {
        if (typeof entry === 'string' && entry.trim() && !unique.includes(entry.trim())) {
          unique.push(entry.trim());
        }
      }
      return unique;
    } catch {
      return [];
    }
  }

  public setConversationPinned(conversationId: string, pinned: boolean): string[] {
    const cleanId = (conversationId || '').trim();
    const current = this.getPinnedConversationIds();
    if (!cleanId) return current;
    const without = current.filter((id) => id !== cleanId);
    const next = pinned ? [cleanId, ...without] : without;
    this.setWorkspaceState('chat.pinnedConversations', JSON.stringify(next));
    return next;
  }

  public registerPairedDevice(device: {
    id: string;
    deviceName: string;
    platform: string;
    clientType: string;
    ipAddress?: string;
  }): void {
    if (device.clientType === 'browser' || device.platform === 'web') {
      return;
    }
    const now = Date.now();
    const existing = this.db.prepare('SELECT id, paired_at FROM paired_devices WHERE id = ?').get(device.id) as
      | { id: string; paired_at: number }
      | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE paired_devices
           SET device_name = ?, platform = ?, client_type = ?, last_active_at = ?, ip_address = COALESCE(?, ip_address), is_revoked = 0
           WHERE id = ?`
        )
        .run(device.deviceName, device.platform, device.clientType, now, device.ipAddress || null, device.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO paired_devices (id, device_name, platform, client_type, paired_at, last_active_at, ip_address, is_revoked)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .run(
          device.id,
          device.deviceName,
          device.platform,
          device.clientType,
          now,
          now,
          device.ipAddress || null
        );
    }
  }

  public getPairedDevices(): PairedDeviceRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, device_name, platform, client_type, paired_at, last_active_at, ip_address, is_revoked FROM paired_devices ORDER BY last_active_at DESC'
      )
      .all() as Array<{
        id: string;
        device_name: string;
        platform: string;
        client_type: string;
        paired_at: number;
        last_active_at: number;
        ip_address: string | null;
        is_revoked: number;
      }>;

    return rows.map((r) => ({
      id: r.id,
      deviceName: r.device_name,
      platform: r.platform,
      clientType: r.client_type,
      pairedAt: r.paired_at,
      lastActiveAt: r.last_active_at,
      ipAddress: r.ip_address || undefined,
      isRevoked: r.is_revoked
    }));
  }

  public getPairedDevice(id: string): PairedDeviceRecord | null {
    const r = this.db
      .prepare(
        'SELECT id, device_name, platform, client_type, paired_at, last_active_at, ip_address, is_revoked FROM paired_devices WHERE id = ?'
      )
      .get(id) as
      | {
          id: string;
          device_name: string;
          platform: string;
          client_type: string;
          paired_at: number;
          last_active_at: number;
          ip_address: string | null;
          is_revoked: number;
        }
      | undefined;

    if (!r) return null;
    return {
      id: r.id,
      deviceName: r.device_name,
      platform: r.platform,
      clientType: r.client_type,
      pairedAt: r.paired_at,
      lastActiveAt: r.last_active_at,
      ipAddress: r.ip_address || undefined,
      isRevoked: r.is_revoked
    };
  }

  public updateDeviceHeartbeat(id: string, ipAddress?: string): boolean {
    const now = Date.now();
    const result = this.db
      .prepare(
        'UPDATE paired_devices SET last_active_at = ?, ip_address = COALESCE(?, ip_address) WHERE id = ?'
      )
      .run(now, ipAddress || null, id);
    return result.changes > 0;
  }

  public renamePairedDevice(id: string, newName: string): boolean {
    const result = this.db
      .prepare('UPDATE paired_devices SET device_name = ? WHERE id = ?')
      .run(newName, id);
    return result.changes > 0;
  }

  public revokePairedDevice(id: string): boolean {
    const result = this.db
      .prepare('UPDATE paired_devices SET is_revoked = 1 WHERE id = ?')
      .run(id);
    return result.changes > 0;
  }

  // --- Agent & Channel Long-Term Memory ---

  public saveMemory(entry: {
    id?: string;
    ownerId: string;
    ownerType: 'agent' | 'channel';
    text: string;
    category?: string;
    sourceTurnId?: string;
  }): {
    id: string;
    ownerId: string;
    ownerType: 'agent' | 'channel';
    category: string;
    text: string;
    sourceTurnId?: string;
    createdAt: number;
    updatedAt: number;
  } {
    const id = entry.id || randomUUID();
    const now = Date.now();
    const category = entry.category || 'fact';
    const text = this.redactText(entry.text.trim());

    this.db
      .prepare(`
        INSERT INTO agent_memories (id, owner_id, owner_type, category, text, source_turn_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = excluded.text,
          category = excluded.category,
          updated_at = excluded.updated_at
      `)
      .run(id, entry.ownerId, entry.ownerType, category, text, entry.sourceTurnId || null, now, now);

    try {
      this.db.prepare('DELETE FROM agent_memories_fts WHERE id = ?').run(id);
      this.db
        .prepare('INSERT INTO agent_memories_fts (id, owner_id, owner_type, text) VALUES (?, ?, ?, ?)')
        .run(id, entry.ownerId, entry.ownerType, text);
    } catch {
      // Ignore if FTS5 table is unavailable
    }

    return {
      id,
      ownerId: entry.ownerId,
      ownerType: entry.ownerType,
      category,
      text,
      sourceTurnId: entry.sourceTurnId,
      createdAt: now,
      updatedAt: now
    };
  }

  public getMemoriesByOwner(ownerId: string, ownerType?: string): Array<{
    id: string;
    ownerId: string;
    ownerType: 'agent' | 'channel';
    category: string;
    text: string;
    sourceTurnId?: string;
    createdAt: number;
    updatedAt: number;
  }> {
    let query = 'SELECT * FROM agent_memories WHERE owner_id = ?';
    const params: any[] = [ownerId];
    if (ownerType) {
      query += ' AND owner_type = ?';
      params.push(ownerType);
    }
    query += ' ORDER BY created_at DESC';

    const rows = this.db.prepare(query).all(...params) as any[];
    return rows.map((r) => ({
      id: r.id,
      ownerId: r.owner_id,
      ownerType: r.owner_type,
      category: r.category,
      text: r.text,
      sourceTurnId: r.source_turn_id || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  public deleteMemory(id: string): boolean {
    const result = this.db.prepare('DELETE FROM agent_memories WHERE id = ?').run(id);
    if (result.changes > 0) {
      try {
        this.db.prepare('DELETE FROM agent_memories_fts WHERE id = ?').run(id);
      } catch {
        // Ignore if FTS5 table is unavailable
      }
    }
    return result.changes > 0;
  }

  public searchMemories(
    ownerId: string,
    query: string,
    ownerType?: 'agent' | 'channel'
  ): Array<{
    id: string;
    ownerId: string;
    ownerType: 'agent' | 'channel';
    category: string;
    text: string;
    createdAt: number;
  }> {
    const tokens = query
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-zA-Z0-9_]/g, ''))
      .filter(Boolean);

    if (tokens.length > 0) {
      try {
        const ftsExpr = tokens.map((t) => `${t}*`).join(' AND ');
        const ftsRows = ownerType
          ? (this.db
              .prepare(
                `SELECT m.* FROM agent_memories_fts f
                 JOIN agent_memories m ON m.id = f.id
                 WHERE f.owner_id = ? AND f.owner_type = ? AND agent_memories_fts MATCH ?
                 ORDER BY bm25(agent_memories_fts), m.created_at DESC`
              )
              .all(ownerId, ownerType, ftsExpr) as any[])
          : (this.db
              .prepare(
                `SELECT m.* FROM agent_memories_fts f
                 JOIN agent_memories m ON m.id = f.id
                 WHERE f.owner_id = ? AND agent_memories_fts MATCH ?
                 ORDER BY bm25(agent_memories_fts), m.created_at DESC`
              )
              .all(ownerId, ftsExpr) as any[]);

        if (ftsRows.length > 0) {
          return ftsRows.map((r) => ({
            id: r.id,
            ownerId: r.owner_id,
            ownerType: r.owner_type,
            category: r.category,
            text: r.text,
            createdAt: r.created_at
          }));
        }
      } catch {
        // Fall back to LIKE query on FTS parse error or unsupported build
      }
    }

    const like = `%${query.toLowerCase()}%`;
    const rows = ownerType
      ? (this.db
          .prepare(
            'SELECT * FROM agent_memories WHERE owner_id = ? AND owner_type = ? AND LOWER(text) LIKE ? ORDER BY created_at DESC'
          )
          .all(ownerId, ownerType, like) as any[])
      : (this.db
          .prepare('SELECT * FROM agent_memories WHERE owner_id = ? AND LOWER(text) LIKE ? ORDER BY created_at DESC')
          .all(ownerId, like) as any[]);

    return rows.map((r) => ({
      id: r.id,
      ownerId: r.owner_id,
      ownerType: r.owner_type,
      category: r.category,
      text: r.text,
      createdAt: r.created_at
    }));
  }

  // --- Context Auto-Compaction Summaries ---

  public saveConversationSummary(
    conversationId: string,
    summary: string,
    compactedUntilMessageId: string,
    count: number
  ): void {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO conversation_summaries (conversation_id, summary, compacted_until_message_id, compacted_message_count, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          summary = excluded.summary,
          compacted_until_message_id = excluded.compacted_until_message_id,
          compacted_message_count = excluded.compacted_message_count,
          updated_at = excluded.updated_at
      `)
      .run(conversationId, summary, compactedUntilMessageId, count, now);
  }

  public getConversationSummary(conversationId: string): {
    conversationId: string;
    summary: string;
    compactedUntilMessageId: string;
    compactedMessageCount: number;
    updatedAt: number;
  } | null {
    const row = this.db
      .prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?')
      .get(conversationId) as any;
    if (!row) return null;
    return {
      conversationId: row.conversation_id,
      summary: row.summary,
      compactedUntilMessageId: row.compacted_until_message_id,
      compactedMessageCount: row.compacted_message_count,
      updatedAt: row.updated_at
    };
  }

  // Usage Tracking Operations
  public recordUsage(input: UsageRecordInput): void {
    const finite = (value?: number | null): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? value : null;

    this.db
      .prepare(
        `INSERT INTO usage_events
         (id, conversation_id, agent_id, model, provider, gateway_id, input_tokens, output_tokens, total_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomUUID().toLowerCase(),
        input.conversationId || null,
        input.agentId || null,
        input.model || null,
        input.provider || null,
        input.gatewayId || null,
        finite(input.inputTokens),
        finite(input.outputTokens),
        finite(input.totalTokens),
        finite(input.costUsd),
        Date.now()
      );
  }

  public getUsageSummary(since?: number | null): UsageSummary {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(provider, 'unknown') AS provider,
                COALESCE(model, 'unknown') AS model,
                COUNT(*) AS requests,
                SUM(CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END) AS untracked_requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_events
         WHERE (? IS NULL OR created_at >= ?)
         GROUP BY provider, model
         ORDER BY total_tokens DESC, requests DESC`
      )
      .all(since ?? null, since ?? null) as Array<{
      provider: string;
      model: string;
      requests: number;
      untracked_requests: number;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      cost_usd: number;
    }>;

    const models: UsageModelSummary[] = rows.map((row) => ({
      provider: row.provider,
      model: row.model,
      requests: row.requests,
      untrackedRequests: row.untracked_requests,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
      costUsd: row.cost_usd
    }));

    const totals = models.reduce(
      (acc, item) => ({
        requests: acc.requests + item.requests,
        untrackedRequests: acc.untrackedRequests + item.untrackedRequests,
        inputTokens: acc.inputTokens + item.inputTokens,
        outputTokens: acc.outputTokens + item.outputTokens,
        totalTokens: acc.totalTokens + item.totalTokens,
        costUsd: acc.costUsd + item.costUsd
      }),
      {
        requests: 0,
        untrackedRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0
      }
    );

    return { since: since ?? null, totals, models };
  }

  public recordTurnTrace(trace: {
    id: string;
    turnId: string;
    conversationId: string;
    agentId?: string;
    model?: string;
    status: 'success' | 'error';
    durationMs: number;
    toolCallsCount: number;
    toolCalls?: Array<{ name: string; label: string; at: number }>;
    errorMessage?: string;
    createdAt: number;
  }): void {
    const toolCallsJson =
      Array.isArray(trace.toolCalls) && trace.toolCalls.length > 0
        ? JSON.stringify(trace.toolCalls)
        : null;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_traces
         (id, turn_id, conversation_id, agent_id, model, status, duration_ms, tool_calls_count, tool_calls_json, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        trace.id,
        trace.turnId,
        trace.conversationId,
        trace.agentId || null,
        trace.model || null,
        trace.status,
        trace.durationMs,
        trace.toolCallsCount,
        toolCallsJson,
        trace.errorMessage || null,
        trace.createdAt
      );
  }

  public listTurnTraces(limit = 50): Array<{
    id: string;
    turnId: string;
    conversationId: string;
    agentId: string | null;
    model: string | null;
    status: string;
    durationMs: number;
    toolCallsCount: number;
    errorMessage: string | null;
    createdAt: number;
  }> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .prepare(
        `SELECT id, turn_id as turnId, conversation_id as conversationId, agent_id as agentId,
                model, status, duration_ms as durationMs, tool_calls_count as toolCallsCount,
                error_message as errorMessage, created_at as createdAt
         FROM turn_traces
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(safeLimit) as Array<{
      id: string;
      turnId: string;
      conversationId: string;
      agentId: string | null;
      model: string | null;
      status: string;
      durationMs: number;
      toolCallsCount: number;
      errorMessage: string | null;
      createdAt: number;
    }>;
  }

  public createArtifactRecord(record: ArtifactRecord): void {
    this.db
      .prepare(
        `INSERT INTO artifacts
         (id, conversation_id, agent_id, title, file_name, relative_path, mime_type, size_bytes, version, parent_artifact_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.conversationId,
        record.agentId,
        record.title,
        record.fileName,
        record.relativePath,
        record.mimeType,
        record.sizeBytes,
        record.version ?? 1,
        record.parentArtifactId ?? null,
        record.createdAt
      );
  }

  public listArtifacts(conversationId?: string): ArtifactRecord[] {
    if (conversationId) {
      return this.db
        .prepare(
          `SELECT id, conversation_id as conversationId, agent_id as agentId, title,
                  file_name as fileName, relative_path as relativePath, mime_type as mimeType,
                  size_bytes as sizeBytes, version, parent_artifact_id as parentArtifactId,
                  created_at as createdAt
           FROM artifacts
           WHERE conversation_id = ?
           ORDER BY created_at DESC`
        )
        .all(conversationId) as ArtifactRecord[];
    }
    return this.db
      .prepare(
        `SELECT id, conversation_id as conversationId, agent_id as agentId, title,
                file_name as fileName, relative_path as relativePath, mime_type as mimeType,
                size_bytes as sizeBytes, version, parent_artifact_id as parentArtifactId,
                created_at as createdAt
         FROM artifacts
         ORDER BY created_at DESC
         LIMIT 100`
      )
      .all() as ArtifactRecord[];
  }

  public getArtifactById(id: string): ArtifactRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, conversation_id as conversationId, agent_id as agentId, title,
                file_name as fileName, relative_path as relativePath, mime_type as mimeType,
                size_bytes as sizeBytes, version, parent_artifact_id as parentArtifactId,
                created_at as createdAt
         FROM artifacts
         WHERE id = ?`
      )
      .get(id) as ArtifactRecord | undefined;
    return row || null;
  }

  private mapWorkflowRow(row: {
    id: string;
    name: string;
    targetType?: string | null;
    targetId?: string | null;
    agentId: string;
    prompt: string;
    scheduleType?: string | null;
    scheduleTime?: string | null;
    scheduleDayOfWeek?: number | null;
    timezone?: string | null;
    intervalMs: number;
    enabled: number;
    lastRunAt: number | null;
    nextRunAt: number;
    createdAt: number;
    lastStatus?: string | null;
    lastError?: string | null;
    consecutiveFailures?: number | null;
  }): WorkflowRecord {
    const targetType: RoutineTargetType = row.targetType === 'channel' ? 'channel' : 'agent';
    const targetId = (row.targetId && row.targetId.trim()) || row.agentId;
    const scheduleType: RoutineScheduleType =
      row.scheduleType === 'daily' || row.scheduleType === 'weekdays' || row.scheduleType === 'weekly'
        ? row.scheduleType
        : 'interval';
    const lastStatus: 'success' | 'error' | null =
      row.lastStatus === 'success' || row.lastStatus === 'error' ? row.lastStatus : null;

    return {
      id: row.id,
      name: row.name,
      targetType,
      targetId,
      agentId: row.agentId,
      prompt: row.prompt,
      scheduleType,
      scheduleTime: row.scheduleTime ?? null,
      scheduleDayOfWeek: typeof row.scheduleDayOfWeek === 'number' ? row.scheduleDayOfWeek : null,
      timezone: normalizeTimezone(row.timezone),
      intervalMs: row.intervalMs,
      enabled: Boolean(row.enabled),
      lastRunAt: row.lastRunAt,
      nextRunAt: row.nextRunAt,
      createdAt: row.createdAt,
      lastStatus,
      lastError: row.lastError ?? null,
      consecutiveFailures: Number(row.consecutiveFailures ?? 0)
    };
  }

  public createWorkflow(input: {
    id?: string;
    name: string;
    targetType?: RoutineTargetType;
    targetId?: string;
    agentId?: string;
    prompt: string;
    scheduleType?: RoutineScheduleType;
    scheduleTime?: string | null;
    scheduleDayOfWeek?: number | null;
    timezone?: string | null;
    intervalMs?: number;
    enabled?: boolean;
    nextRunAt?: number;
  }): WorkflowRecord {
    const now = Date.now();
    const targetType: RoutineTargetType = input.targetType === 'channel' ? 'channel' : 'agent';
    const agentId = (input.agentId ?? '').trim();
    const targetId = (input.targetId ?? '').trim() || agentId;
    const scheduleType: RoutineScheduleType =
      input.scheduleType === 'daily' || input.scheduleType === 'weekdays' || input.scheduleType === 'weekly'
        ? input.scheduleType
        : 'interval';
    const scheduleTime = scheduleType === 'interval' ? null : normalizeScheduleTime(input.scheduleTime);
    const scheduleDayOfWeek = scheduleType === 'weekly' ? normalizeDayOfWeek(input.scheduleDayOfWeek) : null;
    const timezone = normalizeTimezone(input.timezone);
    const intervalMs = Math.max(
      60_000,
      Math.floor(input.intervalMs ?? (scheduleType === 'interval' ? 3_600_000 : 86_400_000))
    );
    const nextRunAt =
      input.nextRunAt ??
      computeNextRoutineRunAt(
        { scheduleType, intervalMs, scheduleTime, scheduleDayOfWeek, timezone },
        now
      );

    const record: WorkflowRecord = {
      id: input.id?.trim() || randomUUID(),
      name: input.name.trim(),
      targetType,
      targetId,
      agentId: targetType === 'agent' ? targetId : agentId,
      prompt: input.prompt,
      scheduleType,
      scheduleTime,
      scheduleDayOfWeek,
      timezone,
      intervalMs,
      enabled: input.enabled ?? true,
      lastRunAt: null,
      nextRunAt,
      createdAt: now,
      lastStatus: null,
      lastError: null,
      consecutiveFailures: 0
    };
    this.db
      .prepare(
        `INSERT INTO workflows
         (id, name, target_type, target_id, agent_id, prompt, schedule_type, schedule_time, schedule_day_of_week, timezone, interval_ms, enabled, last_run_at, next_run_at, created_at, last_status, last_error, consecutive_failures)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.name,
        record.targetType,
        record.targetId,
        record.agentId,
        record.prompt,
        record.scheduleType,
        record.scheduleTime,
        record.scheduleDayOfWeek,
        record.timezone,
        record.intervalMs,
        record.enabled ? 1 : 0,
        record.lastRunAt,
        record.nextRunAt,
        record.createdAt,
        record.lastStatus,
        record.lastError,
        record.consecutiveFailures
      );
    return record;
  }

  public getWorkflow(id: string): WorkflowRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, name, target_type as targetType, target_id as targetId, agent_id as agentId,
                prompt, schedule_type as scheduleType, schedule_time as scheduleTime,
                schedule_day_of_week as scheduleDayOfWeek, timezone, interval_ms as intervalMs,
                enabled, last_run_at as lastRunAt, next_run_at as nextRunAt, created_at as createdAt,
                last_status as lastStatus, last_error as lastError, consecutive_failures as consecutiveFailures
         FROM workflows
         WHERE id = ?`
      )
      .get(id) as Parameters<WorkspaceDatabase['mapWorkflowRow']>[0] | undefined;
    return row ? this.mapWorkflowRow(row) : null;
  }

  public listWorkflows(filter?: {
    targetType?: RoutineTargetType;
    targetId?: string;
  }): WorkflowRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.targetType) {
      clauses.push('target_type = ?');
      params.push(filter.targetType);
    }
    if (filter?.targetId) {
      clauses.push('(target_id = ? OR (target_id = \'\' AND agent_id = ?))');
      params.push(filter.targetId, filter.targetId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, name, target_type as targetType, target_id as targetId, agent_id as agentId,
                prompt, schedule_type as scheduleType, schedule_time as scheduleTime,
                schedule_day_of_week as scheduleDayOfWeek, timezone, interval_ms as intervalMs,
                enabled, last_run_at as lastRunAt, next_run_at as nextRunAt, created_at as createdAt,
                last_status as lastStatus, last_error as lastError, consecutive_failures as consecutiveFailures
         FROM workflows
         ${whereSql}
         ORDER BY created_at DESC`
      )
      .all(...params) as Array<Parameters<WorkspaceDatabase['mapWorkflowRow']>[0]>;
    return rows.map((r) => this.mapWorkflowRow(r));
  }

  public updateWorkflow(
    id: string,
    patch: {
      name?: string;
      targetType?: RoutineTargetType;
      targetId?: string;
      agentId?: string;
      prompt?: string;
      scheduleType?: RoutineScheduleType;
      scheduleTime?: string | null;
      scheduleDayOfWeek?: number | null;
      timezone?: string | null;
      intervalMs?: number;
      enabled?: boolean;
    }
  ): WorkflowRecord | null {
    const existing = this.getWorkflow(id);
    if (!existing) return null;

    const targetType = patch.targetType ?? existing.targetType;
    const targetId = (patch.targetId ?? existing.targetId).trim();
    const agentId =
      targetType === 'agent'
        ? targetId
        : (patch.agentId !== undefined ? patch.agentId : existing.agentId).trim();
    const scheduleType = patch.scheduleType ?? existing.scheduleType;
    const scheduleTime =
      scheduleType === 'interval'
        ? null
        : normalizeScheduleTime(patch.scheduleTime !== undefined ? patch.scheduleTime : existing.scheduleTime);
    const scheduleDayOfWeek =
      scheduleType === 'weekly'
        ? normalizeDayOfWeek(
            patch.scheduleDayOfWeek !== undefined ? patch.scheduleDayOfWeek : existing.scheduleDayOfWeek
          )
        : null;
    const timezone = normalizeTimezone(patch.timezone !== undefined ? patch.timezone : existing.timezone);
    const intervalMs = Math.max(60_000, Math.floor(patch.intervalMs ?? existing.intervalMs));
    const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;

    const scheduleChanged =
      patch.scheduleType !== undefined ||
      patch.scheduleTime !== undefined ||
      patch.scheduleDayOfWeek !== undefined ||
      patch.timezone !== undefined ||
      patch.intervalMs !== undefined ||
      (patch.enabled === true && !existing.enabled);

    const nextRunAt = scheduleChanged
      ? computeNextRoutineRunAt(
          { scheduleType, intervalMs, scheduleTime, scheduleDayOfWeek, timezone },
          Date.now()
        )
      : existing.nextRunAt;

    const consecutiveFailures = patch.enabled === true && !existing.enabled ? 0 : existing.consecutiveFailures;

    this.db
      .prepare(
        `UPDATE workflows
         SET name = ?, target_type = ?, target_id = ?, agent_id = ?, prompt = ?,
             schedule_type = ?, schedule_time = ?, schedule_day_of_week = ?, timezone = ?,
             interval_ms = ?, enabled = ?, next_run_at = ?, consecutive_failures = ?
         WHERE id = ?`
      )
      .run(
        (patch.name ?? existing.name).trim(),
        targetType,
        targetId,
        agentId,
        patch.prompt ?? existing.prompt,
        scheduleType,
        scheduleTime,
        scheduleDayOfWeek,
        timezone,
        intervalMs,
        enabled ? 1 : 0,
        nextRunAt,
        consecutiveFailures,
        id
      );

    return this.getWorkflow(id);
  }

  public markWorkflowRun(
    id: string,
    lastRunAt: number,
    nextRunAt: number,
    outcome?: {
      status: 'success' | 'error';
      error?: string | null;
      consecutiveFailures?: number;
      enabled?: boolean;
    }
  ): void {
    if (!outcome) {
      this.db
        .prepare('UPDATE workflows SET last_run_at = ?, next_run_at = ? WHERE id = ?')
        .run(lastRunAt, nextRunAt, id);
      return;
    }
    this.db
      .prepare(
        `UPDATE workflows
         SET last_run_at = ?, next_run_at = ?, last_status = ?, last_error = ?,
             consecutive_failures = ?, enabled = COALESCE(?, enabled)
         WHERE id = ?`
      )
      .run(
        lastRunAt,
        nextRunAt,
        outcome.status,
        outcome.error ?? null,
        outcome.consecutiveFailures ?? 0,
        outcome.enabled === undefined ? null : outcome.enabled ? 1 : 0,
        id
      );
  }

  public startWorkflowRun(workflow: WorkflowRecord, triggerType: 'scheduled' | 'manual' = 'scheduled'): WorkflowRunRecord {
    const record: WorkflowRunRecord = {
      id: randomUUID(),
      workflowId: workflow.id,
      targetType: workflow.targetType,
      targetId: workflow.targetId,
      agentId: workflow.agentId,
      status: 'running',
      triggerType,
      startedAt: Date.now(),
      finishedAt: null,
      error: null
    };
    this.db
      .prepare(
        `INSERT INTO workflow_runs
         (id, workflow_id, target_type, target_id, agent_id, status, trigger_type, started_at, finished_at, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.workflowId,
        record.targetType,
        record.targetId,
        record.agentId,
        record.status,
        record.triggerType,
        record.startedAt,
        record.finishedAt,
        record.error
      );
    return record;
  }

  public finishWorkflowRun(runId: string, status: 'success' | 'error', error?: string | null): void {
    this.db
      .prepare('UPDATE workflow_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?')
      .run(status, Date.now(), error ?? null, runId);
  }

  public listWorkflowRuns(workflowId: string, limit = 20): WorkflowRunRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.db
      .prepare(
        `SELECT id, workflow_id as workflowId, target_type as targetType, target_id as targetId,
                agent_id as agentId, status, trigger_type as triggerType,
                started_at as startedAt, finished_at as finishedAt, error
         FROM workflow_runs
         WHERE workflow_id = ?
         ORDER BY started_at DESC
         LIMIT ?`
      )
      .all(workflowId, safeLimit) as WorkflowRunRecord[];
  }

  public setWorkflowEnabled(id: string, enabled: boolean): boolean {
    const res = this.db
      .prepare('UPDATE workflows SET enabled = ?, consecutive_failures = CASE WHEN ? = 1 THEN 0 ELSE consecutive_failures END WHERE id = ?')
      .run(enabled ? 1 : 0, enabled ? 1 : 0, id);
    return res.changes > 0;
  }

  public deleteWorkflow(id: string): boolean {
    this.db.prepare('DELETE FROM workflow_runs WHERE workflow_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM workflows WHERE id = ?').run(id);
    return res.changes > 0;
  }

  public searchConversationMessages(params: {
    query: string;
    conversationId?: string;
    conversationIds?: string[];
    limit?: number;
  }): Array<{
    id: string;
    conversationId: string;
    conversationType: 'agent' | 'channel';
    sender: string;
    content: string;
    timestamp: number;
  }> {
    const query = params.query.trim();
    if (!query) return [];
    const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 10)));
    const pattern = `%${query.replace(/[%_]/g, '\\$&')}%`;
    const normalizeConvId = (raw: string): string =>
      isValidUuid(raw) ? raw.trim().toLowerCase() : legacyIdToDeterministicUuid(raw);

    const normalizedList = Array.isArray(params.conversationIds)
      ? Array.from(
          new Set(
            params.conversationIds
              .map((id) => id.trim())
              .filter(Boolean)
              .map(normalizeConvId)
          )
        )
      : params.conversationId?.trim()
        ? [normalizeConvId(params.conversationId)]
        : null;

    if (normalizedList && normalizedList.length === 0) {
      return [];
    }

    let rows: Array<{
      id: string;
      conversationId: string;
      conversationType: 'agent' | 'channel';
      sender: string;
      content: string;
      timestamp: number;
    }>;

    if (normalizedList && normalizedList.length > 0) {
      const placeholders = normalizedList.map(() => '?').join(', ');
      const sql = `SELECT m.id, m.channel_id as conversationId,
                CASE WHEN c.id IS NOT NULL THEN 'channel' ELSE 'agent' END as conversationType,
                m.sender_name as sender, m.content, m.created_at as timestamp
         FROM messages m
         LEFT JOIN channels c ON c.id = m.channel_id
         WHERE m.channel_id IN (${placeholders}) AND m.content LIKE ? ESCAPE '\\' COLLATE NOCASE
         ORDER BY m.created_at DESC
         LIMIT ?`;
      rows = this.db.prepare(sql).all(...normalizedList, pattern, limit) as typeof rows;
    } else {
      const sql = `SELECT m.id, m.channel_id as conversationId,
                CASE WHEN c.id IS NOT NULL THEN 'channel' ELSE 'agent' END as conversationType,
                m.sender_name as sender, m.content, m.created_at as timestamp
         FROM messages m
         LEFT JOIN channels c ON c.id = m.channel_id
         WHERE m.content LIKE ? ESCAPE '\\' COLLATE NOCASE
         ORDER BY m.created_at DESC
         LIMIT ?`;
      rows = this.db.prepare(sql).all(pattern, limit) as typeof rows;
    }

    return rows;
  }

  public getConnection(): Database.Database {
    return this.db;
  }

  public close(): void {
    this.db.close();
  }
}
