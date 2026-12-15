import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KeplerSqliteAdapter } from './sqliteStore';

const dirs: string[] = [];

function createTempAdapter(): KeplerSqliteAdapter {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-sql-test-'));
  dirs.push(dir);
  return new KeplerSqliteAdapter(join(dir, 'kepler.sqlite'));
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('KeplerSqliteAdapter normalized persistence, hunk status & telemetry', () => {
  it('syncs and prunes normalized entities cleanly', () => {
    const db = createTempAdapter();
    if (!db.active) return;

    const now = new Date().toISOString();
    db.syncNormalizedEntities({
      projects: [
        { id: 'proj-1', key: 'CORE', name: 'Core API', status: 'active', monthlyBudgetUsd: 500, spentUsd: 42.5, updatedAt: now },
        { id: 'proj-2', key: 'WEB', name: 'Web App', status: 'active', monthlyBudgetUsd: 200, spentUsd: 10, updatedAt: now },
      ],
      tasks: [
        { id: 't-1', key: 'CORE-1', projectId: 'proj-1', title: 'Add WebSocket PTY', status: 'in_progress', priority: 'high', updatedAt: now },
        { id: 't-2', key: 'WEB-1', projectId: 'proj-2', title: 'Polish theme', status: 'todo', priority: 'medium', updatedAt: now },
      ],
      repositories: [
        { id: 'r-1', projectId: 'proj-1', provider: 'github', fullName: 'autcir/kepler', defaultBranch: 'main', syncStatus: 'synced', updatedAt: now },
      ],
      agents: [
        { id: 'a-1', name: 'Architect', type: 'planner', provider: 'gemini', model: 'gemini-3-flash-preview', status: 'idle', totalRuns: 3, totalCostUsd: 0.12, updatedAt: now },
      ],
      brainSessions: [
        { id: 'sess-1', projectId: 'proj-1', title: 'PTY Upgrade', status: 'active', mode: 'planning', updatedAt: now },
      ],
    });

    expect(db.listProjectsSql().map((p) => p.id)).toEqual(expect.arrayContaining(['proj-1', 'proj-2']));
    expect(db.listTasksSql('proj-1')).toHaveLength(1);
    expect(db.listTasksSql('proj-1')[0]?.key).toBe('CORE-1');

    // Removing proj-2 & t-2 from normalized sync prunes stale rows
    db.syncNormalizedEntities({
      projects: [{ id: 'proj-1', key: 'CORE', name: 'Core API', status: 'active', monthlyBudgetUsd: 500, spentUsd: 42.5, updatedAt: now }],
      tasks: [{ id: 't-1', key: 'CORE-1', projectId: 'proj-1', title: 'Add WebSocket PTY', status: 'done', priority: 'high', updatedAt: now }],
    });

    expect(db.listProjectsSql().map((p) => p.id)).toEqual(['proj-1']);
    expect(db.listTasksSql().map((t) => `${t.id}:${t.status}`)).toEqual(['t-1:done']);
    db.close();
  });

  it('persists diff hunk status and aggregates session telemetry', () => {
    const db = createTempAdapter();
    if (!db.active) return;

    const sessionId = 'sess-telemetry';
    db.saveBrainTurn({
      id: 'turn-1',
      sessionId,
      role: 'assistant',
      content: 'Proposed patch',
      toolCalls: [
        { id: 'tc-1', tool: 'read_workspace_file', label: 'read', status: 'ok', summary: 'Read server.ts' },
        { id: 'tc-2', tool: 'apply_patch', label: 'patch', status: 'ok', summary: 'Updated file' },
      ],
      artifacts: [
        {
          id: 'art-1',
          kind: 'diff',
          title: 'server.ts patch',
          summary: '1 hunk',
          diffs: [
            {
              id: 'hunk-1',
              filePath: 'server.ts',
              summary: 'Update port',
              before: '3001',
              after: '3000',
              status: 'pending',
            },
          ],
        },
      ],
      metrics: {
        durationMs: 1200,
        inputTokens: 1000,
        outputTokens: 500,
        provider: 'anthropic',
        toolRounds: 2,
      },
      createdAt: new Date().toISOString(),
    });

    const updated = db.updateArtifactHunkStatus({
      sessionId,
      turnId: 'turn-1',
      artifactId: 'art-1',
      hunkId: 'hunk-1',
      status: 'accepted',
      checkpointId: 'cp-abc123',
    });
    expect(updated).toBe(true);

    const turns = db.listBrainTurns(sessionId);
    const hunk = turns[0]?.artifacts[0]?.diffs?.[0];
    expect(hunk?.status).toBe('accepted');
    expect(hunk?.checkpointId).toBe('cp-abc123');

    const telemetry = db.getSessionTelemetry(sessionId);
    expect(telemetry.turnCount).toBe(1);
    expect(telemetry.toolCallCount).toBe(2);
    expect(telemetry.totalInputTokens).toBe(1000);
    expect(telemetry.totalOutputTokens).toBe(500);
    expect(telemetry.totalDurationMs).toBe(1200);
    expect(telemetry.providers).toEqual(['anthropic']);
    expect(telemetry.estimatedCostUsd).toBeGreaterThan(0);
    db.close();
  });

  it('round-trips the turn context snapshot', () => {
    const db = createTempAdapter();
    if (!db.active) return;

    const sessionId = 'sess-context-snapshot';
    db.saveBrainTurn({
      id: 'turn-ctx-1',
      sessionId,
      role: 'assistant',
      content: 'Push subito, dice la lezione.',
      toolCalls: [],
      artifacts: [],
      model: 'claude-opus-4-5',
      metrics: { durationMs: 900, inputTokens: 300, outputTokens: 40, provider: 'anthropic', toolRounds: 1 },
      contextSnapshot: {
        model: 'claude-opus-4-5',
        provider: 'anthropic',
        systemPromptChars: 18000,
        systemPrompt: 'You are Kepler Central Brain…',
        systemPromptTruncated: true,
        historyTurns: 4,
        workspaceSummary: 'Attached repo: autcir/kepler',
        memory: [{ title: 'Una commit non spinta non esiste', type: 'lesson_learned', scope: 'organization' }],
        stack: { skills: ['ts-react'], mcps: ['context7'], plugins: ['telemetry'] },
        usage: { inputTokens: 300, outputTokens: 40 },
      },
      createdAt: new Date().toISOString(),
    });

    const turns = db.listBrainTurns(sessionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.contextSnapshot?.model).toBe('claude-opus-4-5');
    expect(turns[0]!.contextSnapshot?.memory[0]?.title).toBe('Una commit non spinta non esiste');
    expect(turns[0]!.contextSnapshot?.stack.mcps).toEqual(['context7']);
    expect(turns[0]!.contextSnapshot?.systemPromptTruncated).toBe(true);
    expect(turns[0]!.contextSnapshot?.systemPromptChars).toBe(18000);
    db.close();
  });
});
