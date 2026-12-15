import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';

export interface BrainToolTrace {
  id: string;
  tool: string;
  label: string;
  status: 'running' | 'ok' | 'error';
  durationMs?: number;
  summary: string;
  detail?: string;
}

export interface BrainDiffHunk {
  id: string;
  filePath: string;
  summary: string;
  before: string;
  after: string;
  status: 'pending' | 'accepted' | 'rejected';
  checkpointId?: string;
}

export interface BrainArtifact {
  id: string;
  kind: 'plan' | 'diff' | 'walkthrough';
  /** The validated orders of a plan, as the control plane accepted them: what a run dispatches. */
  orders?: string[];
  title: string;
  summary: string;
  steps?: Array<{
    id: string;
    title: string;
    verticalCode?: string;
    cliId?: string;
    comment?: string;
    status: 'pending' | 'approved' | 'running' | 'done';
  }>;
  diffs?: BrainDiffHunk[];
}

export interface BrainTurnMetrics {
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  provider?: string;
  toolRounds?: number;
}

// Frozen at turn save time: the composed instruction that produced an assistant answer,
// so "why did it answer this way" is answerable after the fact, not only live over SSE.
export interface BrainTurnContextSnapshot {
  model: string;
  provider: string;
  systemPromptChars: number;
  systemPrompt: string;
  systemPromptTruncated: boolean;
  historyTurns: number;
  workspaceSummary?: string;
  memory: Array<{ title: string; type: string; scope: string }>;
  stack: { skills: string[]; mcps: string[]; plugins: string[] };
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface RichBrainTurn {
  id: string;
  sessionId: string;
  projectId?: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  toolCalls: BrainToolTrace[];
  artifacts: BrainArtifact[];
  model?: string;
  verticalId?: string;
  attachments?: Array<{ name: string; mimeType: string; sizeBytes: number }>;
  metrics?: BrainTurnMetrics;
  contextSnapshot?: BrainTurnContextSnapshot;
  createdAt: string;
}

export interface CheckpointFileSnapshot {
  filePath: string;
  existed: boolean;
  content: string;
}

export interface BrainCheckpoint {
  id: string;
  sessionId: string;
  turnId?: string;
  projectId?: string;
  label: string;
  files: CheckpointFileSnapshot[];
  createdAt: string;
}

export interface BrainSessionSummary {
  sessionId: string;
  lastTurnAt: string;
  turnCount: number;
  preview: string;
  title?: string;
  pinned: boolean;
  projectId?: string;
}

export interface SessionTelemetrySummary {
  sessionId: string;
  turnCount: number;
  toolCallCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalDurationMs: number;
  providers: string[];
  estimatedCostUsd: number;
}

interface SqliteStatementLike {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Array<Record<string, unknown>>;
}

interface SqliteDatabaseLike {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatementLike;
  close: () => void;
}

const require = createRequire(import.meta.url);

function openDatabaseSync(dbPath: string): SqliteDatabaseLike | null {
  try {
    const mod = require('node:sqlite') as { DatabaseSync?: new (path: string) => SqliteDatabaseLike };
    if (!mod?.DatabaseSync) return null;
    mkdirSync(dirname(dbPath), { recursive: true });
    return new mod.DatabaseSync(dbPath);
  } catch {
    return null;
  }
}

/**
 * Real SQLite WAL persistence adapter backed by Node's built-in `node:sqlite`.
 * Uses strictly parameterized prepared statements across normalized tables for
 * state snapshots, queryable audit logs, rich streaming turns, checkpoints,
 * and conversation metadata.
 */
export class KeplerSqliteAdapter {
  readonly dbPath: string;
  readonly active: boolean;
  private db: SqliteDatabaseLike | null;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? process.env.KEPLER_DB_PATH?.trim() ?? resolve(process.cwd(), 'data', 'kepler.sqlite');
    this.db = openDatabaseSync(this.dbPath);
    this.active = Boolean(this.db);
    if (this.db) {
      this.initSchema();
    }
  }

  private initSchema(): void {
    if (!this.db) return;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS workspace_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        outcome TEXT NOT NULL,
        details TEXT NOT NULL,
        hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_events_ts ON audit_events(timestamp DESC);

      CREATE TABLE IF NOT EXISTS brain_stream_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        thinking TEXT,
        tool_calls_json TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        model TEXT,
        vertical_id TEXT,
        attachments_json TEXT,
        metrics_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_brain_turns_session ON brain_stream_turns(session_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS brain_checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        project_id TEXT,
        label TEXT NOT NULL,
        files_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_brain_checkpoints_session ON brain_checkpoints(session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS conversation_meta (
        session_id TEXT PRIMARY KEY,
        title TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS herdr_terminal_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        stream TEXT NOT NULL,
        text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_herdr_logs_session ON herdr_terminal_logs(session_id, id DESC);

      CREATE TABLE IF NOT EXISTS repo_study_reports_wal (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_repo_study_created ON repo_study_reports_wal(created_at DESC);

      CREATE TABLE IF NOT EXISTS herdr_machines_wal (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Normalized relational tables for multi-entity concurrency & fast indexed queries
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_id TEXT,
        monthly_budget_usd REAL NOT NULL DEFAULT 0,
        spent_usd REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS repositories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        full_name TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        local_path TEXT,
        sync_status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_repositories_project ON repositories(project_id);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        assigned_agent_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        total_runs INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS brain_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    // Safe migration for pre-existing databases created before metrics_json existed
    try {
      this.db.exec('ALTER TABLE brain_stream_turns ADD COLUMN metrics_json TEXT');
    } catch {
      // Column already exists
    }
    // Safe migration for pre-existing databases created before context_json existed
    try {
      this.db.exec('ALTER TABLE brain_stream_turns ADD COLUMN context_json TEXT');
    } catch {
      // Column already exists
    }
  }

  readStateSnapshot(): string | null {
    if (!this.db) return null;
    const row = this.db.prepare('SELECT value FROM workspace_kv WHERE key = ?').get('state_v1');
    return typeof row?.value === 'string' ? row.value : null;
  }

  writeStateSnapshot(snapshotJson: string): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO workspace_kv (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run('state_v1', snapshotJson, new Date().toISOString());
  }

  syncNormalizedEntities(input: {
    projects?: Array<{ id: string; key: string; name: string; status: string; ownerId?: string; monthlyBudgetUsd?: number; spentUsd?: number; updatedAt: string }>;
    repositories?: Array<{ id: string; projectId: string; provider: string; fullName: string; defaultBranch: string; localPath?: string; syncStatus: string; updatedAt: string }>;
    tasks?: Array<{ id: string; key: string; projectId: string; title: string; status: string; priority: string; assignedAgentId?: string; updatedAt: string }>;
    agents?: Array<{ id: string; name: string; type: string; provider: string; model: string; status: string; totalRuns?: number; totalCostUsd?: number; updatedAt: string }>;
    brainSessions?: Array<{ id: string; projectId?: string; title?: string; status?: string; mode?: string; updatedAt?: string; createdAt?: string }>;
  }): void {
    if (!this.db) return;
    const syncList = <T extends { id: string }>(
      table: 'projects' | 'repositories' | 'tasks' | 'agents' | 'brain_sessions',
      items: T[] | undefined,
      upsertSql: string,
      mapRow: (item: T) => unknown[],
    ) => {
      if (!Array.isArray(items)) return;
      const upsert = this.db!.prepare(upsertSql);
      const keepIds = new Set<string>();
      for (const item of items) {
        if (!item?.id) continue;
        keepIds.add(item.id);
        upsert.run(...mapRow(item));
      }
      const existing = this.db!.prepare(`SELECT id FROM ${table}`).all();
      const del = this.db!.prepare(`DELETE FROM ${table} WHERE id = ?`);
      for (const row of existing) {
        const id = String(row.id ?? '');
        if (id && !keepIds.has(id)) {
          del.run(id);
        }
      }
    };

    try {
      const nowIso = new Date().toISOString();
      this.db.exec('BEGIN IMMEDIATE');
      syncList(
        'projects',
        input.projects,
        `INSERT INTO projects (id, key, name, status, owner_id, monthly_budget_usd, spent_usd, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET key = excluded.key, name = excluded.name, status = excluded.status, owner_id = excluded.owner_id, monthly_budget_usd = excluded.monthly_budget_usd, spent_usd = excluded.spent_usd, updated_at = excluded.updated_at`,
        (p) => [
          String(p.id),
          String(p.key ?? p.id),
          String(p.name ?? p.key ?? 'Project'),
          String(p.status ?? 'active'),
          p.ownerId ?? null,
          Number(p.monthlyBudgetUsd ?? 0),
          Number(p.spentUsd ?? 0),
          String(p.updatedAt ?? nowIso),
        ],
      );
      syncList(
        'repositories',
        input.repositories,
        `INSERT INTO repositories (id, project_id, provider, full_name, default_branch, local_path, sync_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, provider = excluded.provider, full_name = excluded.full_name, default_branch = excluded.default_branch, local_path = excluded.local_path, sync_status = excluded.sync_status, updated_at = excluded.updated_at`,
        (r) => [
          String(r.id),
          String(r.projectId ?? ''),
          String(r.provider ?? 'github'),
          String(r.fullName ?? r.id),
          String(r.defaultBranch ?? 'main'),
          r.localPath ?? null,
          String(r.syncStatus ?? 'idle'),
          String(r.updatedAt ?? nowIso),
        ],
      );
      syncList(
        'tasks',
        input.tasks,
        `INSERT INTO tasks (id, key, project_id, title, status, priority, assigned_agent_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET key = excluded.key, project_id = excluded.project_id, title = excluded.title, status = excluded.status, priority = excluded.priority, assigned_agent_id = excluded.assigned_agent_id, updated_at = excluded.updated_at`,
        (t) => [
          String(t.id),
          String(t.key ?? t.id),
          String(t.projectId ?? ''),
          String(t.title ?? 'Untitled task'),
          String(t.status ?? 'todo'),
          String(t.priority ?? 'medium'),
          t.assignedAgentId ?? null,
          String(t.updatedAt ?? nowIso),
        ],
      );
      syncList(
        'agents',
        input.agents,
        `INSERT INTO agents (id, name, type, provider, model, status, total_runs, total_cost_usd, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, type = excluded.type, provider = excluded.provider, model = excluded.model, status = excluded.status, total_runs = excluded.total_runs, total_cost_usd = excluded.total_cost_usd, updated_at = excluded.updated_at`,
        (a) => [
          String(a.id),
          String(a.name ?? a.id),
          String(a.type ?? 'coder'),
          String(a.provider ?? 'gemini'),
          String(a.model ?? 'default'),
          String(a.status ?? 'idle'),
          Number(a.totalRuns ?? 0),
          Number(a.totalCostUsd ?? 0),
          String(a.updatedAt ?? nowIso),
        ],
      );
      syncList(
        'brain_sessions',
        input.brainSessions,
        `INSERT INTO brain_sessions (id, project_id, title, status, mode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, title = excluded.title, status = excluded.status, mode = excluded.mode, updated_at = excluded.updated_at`,
        (b) => [
          String(b.id),
          b.projectId ?? null,
          String(b.title ?? 'Session'),
          String(b.status ?? 'active'),
          String(b.mode ?? 'plan'),
          String(b.updatedAt ?? b.createdAt ?? nowIso),
        ],
      );
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  listProjectsSql(): Array<{ id: string; key: string; name: string; status: string; ownerId: string | null; monthlyBudgetUsd: number; spentUsd: number; updatedAt: string }> {
    if (!this.db) return [];
    const rows = this.db.prepare('SELECT id, key, name, status, owner_id, monthly_budget_usd, spent_usd, updated_at FROM projects ORDER BY updated_at DESC').all();
    return rows.map((r) => ({
      id: String(r.id),
      key: String(r.key),
      name: String(r.name),
      status: String(r.status),
      ownerId: typeof r.owner_id === 'string' ? r.owner_id : null,
      monthlyBudgetUsd: Number(r.monthly_budget_usd ?? 0),
      spentUsd: Number(r.spent_usd ?? 0),
      updatedAt: String(r.updated_at ?? ''),
    }));
  }

  listTasksSql(projectId?: string): Array<{ id: string; key: string; projectId: string; title: string; status: string; priority: string; assignedAgentId: string | null; updatedAt: string }> {
    if (!this.db) return [];
    const rows = projectId
      ? this.db.prepare('SELECT id, key, project_id, title, status, priority, assigned_agent_id, updated_at FROM tasks WHERE project_id = ? ORDER BY updated_at DESC').all(projectId)
      : this.db.prepare('SELECT id, key, project_id, title, status, priority, assigned_agent_id, updated_at FROM tasks ORDER BY updated_at DESC').all();
    return rows.map((r) => ({
      id: String(r.id),
      key: String(r.key),
      projectId: String(r.project_id),
      title: String(r.title),
      status: String(r.status),
      priority: String(r.priority),
      assignedAgentId: typeof r.assigned_agent_id === 'string' ? r.assigned_agent_id : null,
      updatedAt: String(r.updated_at ?? ''),
    }));
  }

  appendAuditEvent(entry: {
    id: string;
    timestamp: string;
    actorEmail: string;
    actorRole: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    outcome: string;
    details: string;
    hash: string;
  }): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO audit_events
         (id, timestamp, actor_email, actor_role, action, resource_type, resource_id, outcome, details, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.timestamp,
        entry.actorEmail,
        entry.actorRole,
        entry.action,
        entry.resourceType,
        entry.resourceId ?? null,
        entry.outcome,
        entry.details,
        entry.hash,
      );
  }

  saveBrainTurn(turn: RichBrainTurn): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO brain_stream_turns
         (id, session_id, project_id, role, content, thinking, tool_calls_json, artifacts_json, model, vertical_id, attachments_json, metrics_json, context_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           thinking = excluded.thinking,
           tool_calls_json = excluded.tool_calls_json,
           artifacts_json = excluded.artifacts_json,
           metrics_json = excluded.metrics_json,
           context_json = excluded.context_json`,
      )
      .run(
        turn.id,
        turn.sessionId,
        turn.projectId ?? null,
        turn.role,
        turn.content,
        turn.thinking ?? null,
        JSON.stringify(turn.toolCalls ?? []),
        JSON.stringify(turn.artifacts ?? []),
        turn.model ?? null,
        turn.verticalId ?? null,
        JSON.stringify(turn.attachments ?? []),
        turn.metrics ? JSON.stringify(turn.metrics) : null,
        turn.contextSnapshot ? JSON.stringify(turn.contextSnapshot) : null,
        turn.createdAt,
      );
  }

  listBrainTurns(sessionId: string): RichBrainTurn[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare('SELECT * FROM brain_stream_turns WHERE session_id = ? ORDER BY created_at ASC LIMIT 200')
      .all(sessionId);
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      projectId: typeof row.project_id === 'string' ? row.project_id : undefined,
      role: row.role === 'user' ? 'user' : 'assistant',
      content: String(row.content ?? ''),
      thinking: typeof row.thinking === 'string' ? row.thinking : undefined,
      toolCalls: safeJsonParse<BrainToolTrace[]>(row.tool_calls_json, []),
      artifacts: safeJsonParse<BrainArtifact[]>(row.artifacts_json, []),
      model: typeof row.model === 'string' ? row.model : undefined,
      verticalId: typeof row.vertical_id === 'string' ? row.vertical_id : undefined,
      attachments: safeJsonParse<Array<{ name: string; mimeType: string; sizeBytes: number }>>(
        row.attachments_json,
        [],
      ),
      metrics: safeJsonParse<BrainTurnMetrics | undefined>(row.metrics_json, undefined),
      contextSnapshot: safeJsonParse<BrainTurnContextSnapshot | undefined>(row.context_json, undefined),
      createdAt: String(row.created_at ?? ''),
    }));
  }

  deleteBrainTurnsAfter(sessionId: string, keepUpToTurnId: string): number {
    if (!this.db) return 0;
    const target = this.db
      .prepare('SELECT created_at FROM brain_stream_turns WHERE session_id = ? AND id = ?')
      .get(sessionId, keepUpToTurnId);
    if (!target || typeof target.created_at !== 'string') return 0;
    const beforeRows = this.db
      .prepare('SELECT COUNT(*) as c FROM brain_stream_turns WHERE session_id = ?')
      .get(sessionId);
    this.db
      .prepare('DELETE FROM brain_stream_turns WHERE session_id = ? AND created_at > ?')
      .run(sessionId, target.created_at);
    const afterRows = this.db
      .prepare('SELECT COUNT(*) as c FROM brain_stream_turns WHERE session_id = ?')
      .get(sessionId);
    return Math.max(0, Number(beforeRows?.c ?? 0) - Number(afterRows?.c ?? 0));
  }

  /**
   * Persists Accept / Reject / Pending state & checkpoint ID on a diff hunk stored in brain_stream_turns.
   */
  updateArtifactHunkStatus(params: {
    sessionId?: string;
    turnId?: string;
    artifactId?: string;
    hunkId: string;
    status: 'pending' | 'accepted' | 'rejected';
    checkpointId?: string;
  }): boolean {
    if (!this.db || !params.hunkId) return false;
    const rows = params.turnId
      ? this.db.prepare('SELECT id, artifacts_json FROM brain_stream_turns WHERE id = ?').all(params.turnId)
      : params.sessionId
        ? this.db
            .prepare('SELECT id, artifacts_json FROM brain_stream_turns WHERE session_id = ? ORDER BY created_at DESC LIMIT 60')
            .all(params.sessionId)
        : [];
    const updateStmt = this.db.prepare('UPDATE brain_stream_turns SET artifacts_json = ? WHERE id = ?');
    for (const row of rows) {
      const turnId = String(row.id ?? '');
      const artifacts = safeJsonParse<BrainArtifact[]>(row.artifacts_json, []);
      let matched = false;
      const nextArtifacts = artifacts.map((art) => {
        if (params.artifactId && art.id !== params.artifactId) return art;
        if (!Array.isArray(art.diffs)) return art;
        const nextDiffs = art.diffs.map((h) => {
          if (h.id !== params.hunkId) return h;
          matched = true;
          return {
            ...h,
            status: params.status,
            ...(params.checkpointId !== undefined ? { checkpointId: params.checkpointId } : {}),
          };
        });
        return { ...art, diffs: nextDiffs };
      });
      if (matched) {
        updateStmt.run(JSON.stringify(nextArtifacts), turnId);
        return true;
      }
    }
    return false;
  }

  getSessionTelemetry(sessionId: string): SessionTelemetrySummary {
    const turns = this.listBrainTurns(sessionId);
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalDurationMs = 0;
    let toolCallCount = 0;
    const providers = new Set<string>();
    for (const turn of turns) {
      if (Array.isArray(turn.toolCalls)) toolCallCount += turn.toolCalls.length;
      if (turn.metrics) {
        totalInputTokens += Number(turn.metrics.inputTokens ?? 0);
        totalOutputTokens += Number(turn.metrics.outputTokens ?? 0);
        totalDurationMs += Number(turn.metrics.durationMs ?? 0);
        if (turn.metrics.provider) providers.add(turn.metrics.provider);
      }
    }
    // Conservative blended open-market token estimate for quiet Review telemetry
    const estimatedCostUsd = Number(
      ((totalInputTokens / 1_000_000) * 1.25 + (totalOutputTokens / 1_000_000) * 5.0).toFixed(4),
    );
    return {
      sessionId,
      turnCount: turns.length,
      toolCallCount,
      totalInputTokens,
      totalOutputTokens,
      totalDurationMs,
      providers: Array.from(providers),
      estimatedCostUsd,
    };
  }

  // Time-Travel Checkpoints
  saveCheckpoint(cp: BrainCheckpoint): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO brain_checkpoints (id, session_id, turn_id, project_id, label, files_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET label = excluded.label, files_json = excluded.files_json`,
      )
      .run(
        cp.id,
        cp.sessionId,
        cp.turnId ?? null,
        cp.projectId ?? null,
        cp.label,
        JSON.stringify(cp.files ?? []),
        cp.createdAt,
      );
  }

  listCheckpoints(sessionId: string): BrainCheckpoint[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare('SELECT * FROM brain_checkpoints WHERE session_id = ? ORDER BY created_at DESC LIMIT 50')
      .all(sessionId);
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      turnId: typeof row.turn_id === 'string' ? row.turn_id : undefined,
      projectId: typeof row.project_id === 'string' ? row.project_id : undefined,
      label: String(row.label ?? 'Checkpoint'),
      files: safeJsonParse<CheckpointFileSnapshot[]>(row.files_json, []),
      createdAt: String(row.created_at ?? ''),
    }));
  }

  getCheckpoint(id: string): BrainCheckpoint | null {
    if (!this.db) return null;
    const row = this.db.prepare('SELECT * FROM brain_checkpoints WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      turnId: typeof row.turn_id === 'string' ? row.turn_id : undefined,
      projectId: typeof row.project_id === 'string' ? row.project_id : undefined,
      label: String(row.label ?? 'Checkpoint'),
      files: safeJsonParse<CheckpointFileSnapshot[]>(row.files_json, []),
      createdAt: String(row.created_at ?? ''),
    };
  }

  // Conversation Metadata (Rename, Pin, Delete, Fork, Full-Text Search)
  upsertConversationMeta(
    sessionId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; projectId?: string },
  ): void {
    if (!this.db) return;
    const existing = this.db
      .prepare('SELECT title, pinned, archived, project_id FROM conversation_meta WHERE session_id = ?')
      .get(sessionId);
    const title = patch.title !== undefined ? patch.title : (typeof existing?.title === 'string' ? existing.title : null);
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : Number(existing?.pinned ?? 0);
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : Number(existing?.archived ?? 0);
    const projectId =
      patch.projectId !== undefined
        ? patch.projectId
        : (typeof existing?.project_id === 'string' ? existing.project_id : null);
    this.db
      .prepare(
        `INSERT INTO conversation_meta (session_id, title, pinned, archived, project_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title,
           pinned = excluded.pinned,
           archived = excluded.archived,
           project_id = excluded.project_id,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, title, pinned, archived, projectId, new Date().toISOString());
  }

  deleteConversation(sessionId: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM brain_stream_turns WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM brain_checkpoints WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM conversation_meta WHERE session_id = ?').run(sessionId);
  }

  forkConversation(sourceSessionId: string, newSessionId: string, title?: string): number {
    if (!this.db) return 0;
    const turns = this.listBrainTurns(sourceSessionId);
    let copied = 0;
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      this.saveBrainTurn({
        ...t,
        id: `${t.id}-f${i}-${Date.now().toString(36).slice(-4)}`,
        sessionId: newSessionId,
      });
      copied += 1;
    }
    if (title) {
      this.upsertConversationMeta(newSessionId, { title, projectId: turns[0]?.projectId });
    }
    return copied;
  }

  searchBrainConversations(query: string, limit = 25): BrainSessionSummary[] {
    if (!this.db) return [];
    const q = query.trim();
    if (!q) return this.listBrainSessionIds(limit);
    const pattern = `%${q.replace(/[%_]/g, '')}%`;
    const rows = this.db
      .prepare(
        `SELECT b1.session_id,
                MAX(b1.created_at) as last_at,
                COUNT(*) as cnt,
                MAX(b1.project_id) as project_id,
                m.title as custom_title,
                COALESCE(m.pinned, 0) as pinned,
                (SELECT content FROM brain_stream_turns b2 WHERE b2.session_id = b1.session_id AND b2.role = 'user' ORDER BY created_at ASC LIMIT 1) as first_prompt
         FROM brain_stream_turns b1
         LEFT JOIN conversation_meta m ON m.session_id = b1.session_id
         WHERE COALESCE(m.archived, 0) = 0
           AND (b1.content LIKE ? OR COALESCE(m.title, '') LIKE ?)
         GROUP BY b1.session_id
         ORDER BY pinned DESC, last_at DESC
         LIMIT ?`,
      )
      .all(pattern, pattern, limit);
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      lastTurnAt: String(r.last_at ?? ''),
      turnCount: Number(r.cnt ?? 0),
      preview: typeof r.first_prompt === 'string' ? r.first_prompt.slice(0, 120) : '',
      title: typeof r.custom_title === 'string' && r.custom_title.trim() ? r.custom_title.trim() : undefined,
      pinned: Number(r.pinned ?? 0) === 1,
      projectId: typeof r.project_id === 'string' ? r.project_id : undefined,
    }));
  }

  listBrainSessionIds(limit = 40): BrainSessionSummary[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare(
        `SELECT b1.session_id,
                MAX(b1.created_at) as last_at,
                COUNT(*) as cnt,
                MAX(b1.project_id) as project_id,
                m.title as custom_title,
                COALESCE(m.pinned, 0) as pinned,
                (SELECT content FROM brain_stream_turns b2 WHERE b2.session_id = b1.session_id AND b2.role = 'user' ORDER BY created_at ASC LIMIT 1) as first_prompt
         FROM brain_stream_turns b1
         LEFT JOIN conversation_meta m ON m.session_id = b1.session_id
         WHERE COALESCE(m.archived, 0) = 0
         GROUP BY b1.session_id
         ORDER BY pinned DESC, last_at DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      lastTurnAt: String(r.last_at ?? ''),
      turnCount: Number(r.cnt ?? 0),
      preview: typeof r.first_prompt === 'string' ? r.first_prompt.slice(0, 120) : '',
      title: typeof r.custom_title === 'string' && r.custom_title.trim() ? r.custom_title.trim() : undefined,
      pinned: Number(r.pinned ?? 0) === 1,
      projectId: typeof r.project_id === 'string' ? r.project_id : undefined,
    }));
  }

  saveAuthSession(entry: { tokenHash: string; userId: string; createdAt: number; expiresAt: number }): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at`,
      )
      .run(entry.tokenHash, entry.userId, entry.createdAt, entry.expiresAt);
  }

  findAuthSession(tokenHash: string): { userId: string; createdAt: number; expiresAt: number } | null {
    if (!this.db) return null;
    const row = this.db
      .prepare('SELECT user_id, created_at, expires_at FROM auth_sessions WHERE token_hash = ?')
      .get(tokenHash);
    if (!row || typeof row.user_id !== 'string') return null;
    return {
      userId: row.user_id,
      createdAt: Number(row.created_at ?? 0),
      expiresAt: Number(row.expires_at ?? 0),
    };
  }

  deleteAuthSession(tokenHash: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteAuthSessionsForUser(userId: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId);
  }

  pruneExpiredAuthSessions(nowMs = Date.now()): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(nowMs);
  }

  appendHerdrTerminalLines(
    sessionId: string,
    lines: Array<{ timestamp: string; stream: 'stdout' | 'stderr' | 'system' | 'prompt'; text: string }>,
  ): void {
    if (!this.db || lines.length === 0) return;
    const stmt = this.db.prepare(
      'INSERT INTO herdr_terminal_logs (session_id, timestamp, stream, text) VALUES (?, ?, ?, ?)',
    );
    for (const line of lines) {
      stmt.run(sessionId, line.timestamp, line.stream, line.text);
    }
    // Keep at most 2000 rows per session in SQLite WAL
    this.db
      .prepare(
        `DELETE FROM herdr_terminal_logs
         WHERE session_id = ?
           AND id NOT IN (
             SELECT id FROM herdr_terminal_logs WHERE session_id = ? ORDER BY id DESC LIMIT 2000
           )`,
      )
      .run(sessionId, sessionId);
  }

  listHerdrTerminalLines(
    sessionId: string,
    limit = 400,
  ): Array<{ timestamp: string; stream: 'stdout' | 'stderr' | 'system' | 'prompt'; text: string }> {
    if (!this.db) return [];
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT timestamp, stream, text
         FROM (
           SELECT id, timestamp, stream, text
           FROM herdr_terminal_logs
           WHERE session_id = ?
           ORDER BY id DESC
           LIMIT ?
         )
         ORDER BY id ASC`,
      )
      .all(sessionId, safeLimit);
    return rows.map((row) => ({
      timestamp: String(row.timestamp ?? ''),
      stream:
        row.stream === 'stderr' || row.stream === 'system' || row.stream === 'prompt' ? row.stream : 'stdout',
      text: String(row.text ?? ''),
    }));
  }

  deleteHerdrTerminalLines(sessionId: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM herdr_terminal_logs WHERE session_id = ?').run(sessionId);
  }

  saveRepoStudyReportWal(id: string, payload: unknown, createdAt: string): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO repo_study_reports_wal (id, json, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json`,
      )
      .run(id, JSON.stringify(payload), createdAt);
  }

  listRepoStudyReportsWal<T>(limit = 30): T[] {
    if (!this.db) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT json FROM repo_study_reports_wal ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit);
    const out: T[] = [];
    for (const row of rows) {
      const parsed = safeJsonParse<T | null>(row.json, null);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  deleteRepoStudyReportWal(id: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM repo_study_reports_wal WHERE id = ?').run(id);
  }

  saveHerdrMachineWal(id: string, payload: unknown, updatedAt: string): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO herdr_machines_wal (id, json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      )
      .run(id, JSON.stringify(payload), updatedAt);
  }

  listHerdrMachinesWal<T>(): T[] {
    if (!this.db) return [];
    const rows = this.db.prepare('SELECT json FROM herdr_machines_wal ORDER BY updated_at DESC').all();
    const out: T[] = [];
    for (const row of rows) {
      const parsed = safeJsonParse<T | null>(row.json, null);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  deleteHerdrMachineWal(id: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM herdr_machines_wal WHERE id = ?').run(id);
  }

  getStats(): {
    engine: 'sqlite-wal' | 'json-fallback';
    dbPath: string;
    auditRows: number;
    streamTurns: number;
    checkpoints: number;
    herdrLogRows: number;
  } {
    if (!this.db) {
      return { engine: 'json-fallback', dbPath: this.dbPath, auditRows: 0, streamTurns: 0, checkpoints: 0, herdrLogRows: 0 };
    }
    const auditRow = this.db.prepare('SELECT COUNT(*) as c FROM audit_events').get();
    const turnsRow = this.db.prepare('SELECT COUNT(*) as c FROM brain_stream_turns').get();
    const cpRow = this.db.prepare('SELECT COUNT(*) as c FROM brain_checkpoints').get();
    const herdrRow = this.db.prepare('SELECT COUNT(*) as c FROM herdr_terminal_logs').get();
    return {
      engine: 'sqlite-wal',
      dbPath: this.dbPath,
      auditRows: Number(auditRow?.c ?? 0),
      streamTurns: Number(turnsRow?.c ?? 0),
      checkpoints: Number(cpRow?.c ?? 0),
      herdrLogRows: Number(herdrRow?.c ?? 0),
    };
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // Ignore close error on shutdown
    }
    this.db = null;
  }
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
