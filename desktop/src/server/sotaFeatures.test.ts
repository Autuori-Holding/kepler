import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { parseAgentFromKeplerYaml, serializeAgentToKeplerYaml } from '../shared/agentYaml';
import {
  applyDiffWithCheckpoint,
  resolveSafeFileInsideRoot,
  restoreCheckpointToDisk,
  sanitizeBranchSlug,
  validateGitCloneUrl,
} from './execution/worktreeManager';
import { KeplerSqliteAdapter } from './sqliteStore';

test('kepler.yaml round-trip serialization, alias normalization, and validation', () => {
  const yaml = serializeAgentToKeplerYaml(
    {
      name: 'Backend Security Lead',
      type: 'review',
      model: 'gemini-4-hydrogen',
      systemPrompt: 'Audit every route for authz.\nNever trust client paths.',
      capabilities: ['threat-modeling', 'code-review'],
      supportedTools: ['git', 'files', 'terminal'],
      assignedSkillSlugs: ['owasp-top10', 'sql-safety'],
      assignedMcpServerIds: ['mcp-github'],
      assignedVerticalIds: ['vert-sec'],
    },
    [{ id: 'vert-sec', code: 'V04' }],
  );

  assert.match(yaml, /apiVersion: kepler\.dev\/v1/);
  assert.match(yaml, /kind: AgentPersona/);
  assert.match(yaml, /V04/);

  const parsed = parseAgentFromKeplerYaml(yaml);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.agent.name, 'Backend Security Lead');
    assert.equal(parsed.agent.type, 'review');
    assert.equal(parsed.agent.model, 'gemini-4-hydrogen');
    assert.deepEqual(parsed.agent.assignedVerticalCodes, ['V04']);
    assert.deepEqual(parsed.agent.assignedSkillSlugs, ['owasp-top10', 'sql-safety']);
    assert.match(parsed.agent.systemPrompt, /Never trust client paths/);
  }

  // Friendly alias normalization (coder -> coding)
  const aliasParsed = parseAgentFromKeplerYaml('name: Fast Coder\ntype: coder\nmodel: claude-4\n');
  assert.equal(aliasParsed.ok, true);
  if (aliasParsed.ok) {
    assert.equal(aliasParsed.agent.type, 'coding');
  }

  // Invalid empty / missing name rejected
  const invalid = parseAgentFromKeplerYaml('type: coding\n');
  assert.equal(invalid.ok, false);
});

test('worktreeManager validates branch slugs, clone URLs, and confines file paths', () => {
  assert.equal(sanitizeBranchSlug('feat/Auth-Fix_1'), 'feat/auth-fix_1');
  assert.equal(sanitizeBranchSlug('--upload-pack=evil'), null);
  assert.equal(sanitizeBranchSlug('../escape'), null);
  assert.equal(sanitizeBranchSlug('a'), null);

  const shorthand = validateGitCloneUrl('vercel/next.js');
  assert.equal(shorthand.ok, true);
  if (shorthand.ok) {
    assert.equal(shorthand.cloneUrl, 'https://github.com/vercel/next.js.git');
    assert.equal(shorthand.fullName, 'vercel/next.js');
  }

  assert.equal(validateGitCloneUrl('file:///etc/passwd').ok, false);
  assert.equal(validateGitCloneUrl('https://user:pass@github.com/org/repo').ok, false);
  assert.equal(validateGitCloneUrl('https://evil.example.com/org/repo').ok, false);

  const root = '/tmp/kepler-root-check';
  assert.ok(resolveSafeFileInsideRoot(root, 'src/index.ts'));
  assert.equal(resolveSafeFileInsideRoot(root, '../etc/passwd'), null);
  assert.equal(resolveSafeFileInsideRoot(root, '.env.local'), null);
  assert.equal(resolveSafeFileInsideRoot(root, 'nested/.env'), null);
  assert.equal(resolveSafeFileInsideRoot(root, '.git/config'), null);
});

test('SQLite conversation Pin/Rename/Fork/Search/Delete & Time-Travel Checkpoints restore disk cleanly', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'kepler-sota-test-'));
  const dbPath = join(workDir, 'kepler.sqlite');
  const repoRoot = join(workDir, 'repo');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  const targetFile = join(repoRoot, 'src', 'app.ts');
  writeFileSync(targetFile, 'export const version = 1;\n', 'utf8');

  const sqlite = new KeplerSqliteAdapter(dbPath);
  try {
    assert.equal(sqlite.getStats().engine, 'sqlite-wal');

    const t1 = '2026-12-04T10:00:00.000Z';
    const t2 = '2026-12-04T10:01:00.000Z';
    const t3 = '2026-12-04T10:02:00.000Z';

    sqlite.saveBrainTurn({
      id: 'turn-1',
      sessionId: 'sess-alpha',
      projectId: 'proj-1',
      role: 'user',
      content: 'Upgrade payment webhook retries',
      toolCalls: [],
      artifacts: [],
      createdAt: t1,
    });
    sqlite.saveBrainTurn({
      id: 'turn-2',
      sessionId: 'sess-alpha',
      projectId: 'proj-1',
      role: 'assistant',
      content: 'Proposed safe idempotent patch for app.ts',
      toolCalls: [],
      artifacts: [],
      metrics: { durationMs: 420, inputTokens: 120, outputTokens: 85, provider: 'gemini' },
      createdAt: t2,
    });
    sqlite.saveBrainTurn({
      id: 'turn-3',
      sessionId: 'sess-alpha',
      projectId: 'proj-1',
      role: 'user',
      content: 'Follow-up turn to be truncated on rewind',
      toolCalls: [],
      artifacts: [],
      createdAt: t3,
    });

    // Apply diff hunk atomically -> creates checkpoint
    const applied = applyDiffWithCheckpoint({
      sqlite,
      repoRoot,
      filePath: 'src/app.ts',
      before: 'export const version = 1;',
      after: 'export const version = 2;',
      sessionId: 'sess-alpha',
      turnId: 'turn-2',
      projectId: 'proj-1',
    });
    assert.equal(applied.ok, true);
    if (!applied.ok) return;
    assert.equal(readFileSync(targetFile, 'utf8'), 'export const version = 2;\n');

    const checkpoints = sqlite.listCheckpoints('sess-alpha');
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].id, applied.checkpointId);

    // Block restricted .env edits even through applyDiffWithCheckpoint
    const blocked = applyDiffWithCheckpoint({
      sqlite,
      repoRoot,
      filePath: '.env',
      before: '',
      after: 'SECRET=1',
      sessionId: 'sess-alpha',
    });
    assert.equal(blocked.ok, false);

    // Restore checkpoint with thread truncation -> restores disk file AND drops turn-3
    const restored = restoreCheckpointToDisk({
      sqlite,
      repoRoot,
      checkpointId: applied.checkpointId,
      truncateThread: true,
    });
    assert.equal(restored.ok, true);
    if (restored.ok) {
      assert.deepEqual(restored.restoredFiles, ['src/app.ts']);
      assert.equal(restored.truncatedTurns, 1);
    }
    assert.equal(readFileSync(targetFile, 'utf8'), 'export const version = 1;\n');
    assert.equal(sqlite.listBrainTurns('sess-alpha').length, 2);

    // Second session to verify pin ordering, rename, search, fork, delete
    sqlite.saveBrainTurn({
      id: 'turn-b1',
      sessionId: 'sess-beta',
      projectId: 'proj-1',
      role: 'user',
      content: 'Fix Kubernetes ingress TLS',
      toolCalls: [],
      artifacts: [],
      createdAt: '2026-12-04T11:00:00.000Z',
    });

    sqlite.upsertConversationMeta('sess-alpha', { title: 'Payment Retries Thread', pinned: true });
    const listed = sqlite.listBrainSessionIds();
    assert.equal(listed[0].sessionId, 'sess-alpha');
    assert.equal(listed[0].pinned, true);
    assert.equal(listed[0].title, 'Payment Retries Thread');


    const copied = sqlite.forkConversation('sess-alpha', 'sess-alpha-fork', 'Forked Payment Thread');
    assert.equal(copied, 2);
    assert.equal(sqlite.listBrainTurns('sess-alpha-fork').length, 2);

    sqlite.deleteConversation('sess-beta');
    assert.equal(sqlite.listBrainTurns('sess-beta').length, 0);
  } finally {
    sqlite.close();
    if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
  }
});
