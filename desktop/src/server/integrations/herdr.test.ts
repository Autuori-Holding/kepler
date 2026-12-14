import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HerdrControlKey, HerdrSession } from '../../shared/commandCenter';
import { CommandCenterStore } from '../store';
import {
  extractTelemetryFromHerdrOutput,
  sanitizeMachineLabel,
  sendKeysToHerdrPane,
  sendPromptToHerdrPane,
  setHerdrExecutorForTesting,
  spawnHerdrPane,
  splitHerdrPane,
} from './herdr';
import { evaluateHerdrKillSwitch, reconcileHerdrSessions } from './herdrLiveMonitor';
import { parseSafeStdioCommand } from './mcpStdio';
import { materializeMissionContext } from './missionContextMaterializer';

test('async Herdr per-pane queue serializes same-pane ops while running different panes in parallel', async () => {
  const order: string[] = [];
  let inFlightPanes = 0;
  let maxConcurrentPanes = 0;

  setHerdrExecutorForTesting(async (_binary, args) => {
    const paneArg = args.find((a) => /^w\d+:p\d+$/.test(a)) || 'global';
    inFlightPanes += 1;
    maxConcurrentPanes = Math.max(maxConcurrentPanes, inFlightPanes);
    order.push(`start:${paneArg}:${args.at(-1)}`);
    await new Promise((r) => setTimeout(r, 25));
    order.push(`end:${paneArg}:${args.at(-1)}`);
    inFlightPanes -= 1;
    return { ok: true, stdout: 'ok', stderr: '' };
  });

  try {
    await Promise.all([
      sendPromptToHerdrPane('w1:p1', 'first'),
      sendPromptToHerdrPane('w1:p1', 'second'),
      sendPromptToHerdrPane('w2:p2', 'parallel'),
    ]);

    assert.ok(maxConcurrentPanes >= 2, `Expected >=2 concurrent panes, got ${maxConcurrentPanes}`);
    const endFirst = order.indexOf('end:w1:p1:first');
    const startSecond = order.indexOf('start:w1:p1:second');
    assert.ok(endFirst !== -1 && startSecond !== -1 && endFirst < startSecond, 'Same-pane commands must serialize strictly');
  } finally {
    setHerdrExecutorForTesting(null);
  }
});

test('machine label sanitization and --machine flag propagation across Herdr commands', async () => {
  assert.equal(sanitizeMachineLabel('gpu-runner_01.prod'), 'gpu-runner_01.prod');
  assert.equal(sanitizeMachineLabel('bad;rm -rf /'), undefined);
  assert.equal(sanitizeMachineLabel(''), undefined);

  const recorded: string[][] = [];
  setHerdrExecutorForTesting(async (_binary, args) => {
    recorded.push(args);
    if (args.includes('workspace') && args.includes('create')) {
      return { ok: true, stdout: JSON.stringify({ ok: true, result: { root_pane: { pane_id: 'w9:p1' }, workspace: { workspace_id: 'w9' } } }), stderr: '' };
    }
    if (args.includes('agent') && args.includes('start')) {
      return { ok: true, stdout: JSON.stringify({ ok: true, result: { pane_id: 'w9:p1' } }), stderr: '' };
    }
    if (args.includes('pane') && args.includes('split')) {
      return { ok: true, stdout: JSON.stringify({ ok: true, result: { pane_id: 'w9:p2' } }), stderr: '' };
    }
    return { ok: true, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' };
  });

  try {
    const spawned = await spawnHerdrPane({
      paneId: 'kepler-remote-test',
      cliBinary: 'claude',
      workingDirectory: '/tmp',
      machineLabel: 'gpu-runner-1',
    });
    assert.equal(spawned.ok, true);
    assert.equal(spawned.nativePaneId, 'w9:p1');
    assert.equal(recorded[0][0], '--machine');
    assert.equal(recorded[0][1], 'gpu-runner-1');

    const keysOk = await sendKeysToHerdrPane('w9:p1', 'enter', 'gpu-runner-1');
    assert.equal(keysOk.ok, true);
    const keysCall = recorded.find((c) => c.includes('send-keys'));
    assert.ok(keysCall);
    assert.deepEqual(keysCall.slice(0, 4), ['--machine', 'gpu-runner-1', 'pane', 'send-keys']);

    const badKey = await sendKeysToHerdrPane('w9:p1', 'rm -rf /' as unknown as HerdrControlKey, 'gpu-runner-1');
    assert.equal(badKey.ok, false);

    const split = await splitHerdrPane('w9:p1', 'right', 'gpu-runner-1');
    assert.equal(split.ok, true);
    assert.equal(split.newPaneId, 'w9:p2');
    const splitCall = recorded.find((c) => c.includes('split'));
    assert.ok(splitCall);
    assert.equal(splitCall[0], '--machine');
    assert.equal(splitCall[1], 'gpu-runner-1');
  } finally {
    setHerdrExecutorForTesting(null);
  }
});

test('reconcileHerdrSessions re-attaches live panes, adopts external panes, and stops dead orphans', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-herdr-rec-'));
  const store = new CommandCenterStore(join(dir, 'state.json'));

  try {
    const now = new Date().toISOString();
    store.getState().herdrSessions.push(
      {
        id: 'hs-live',
        paneId: 'w1:p1',
        cliId: 'claude-code',
        cliName: 'Claude Code',
        supportTier: 'full_managed',
        executionMode: 'live_herdr_cli',
        workingDirectory: dir,
        title: 'Existing Live Pane',
        state: 'running',
        terminalBuffer: [],
        createdBy: 'test@kepler.local',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'hs-orphan',
        paneId: 'w1:p99',
        cliId: 'codex-cli',
        cliName: 'Codex CLI',
        supportTier: 'full_managed',
        executionMode: 'live_herdr_cli',
        workingDirectory: dir,
        title: 'Dead Orphan Pane',
        state: 'running',
        terminalBuffer: [],
        createdBy: 'test@kepler.local',
        createdAt: now,
        updatedAt: now,
      },
    );

    store.getState().repositories.push({ id: 'repo-1', projectId: 'prj-1', localPath: dir } as never);
    setHerdrExecutorForTesting(async (_binary, args) => {
      if (args.includes('pane') && args.includes('list')) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              panes: [
                { pane_id: 'w1:p1', cwd: dir, title: 'Existing Live Pane' },
                { pane_id: 'w3:p4', cwd: dir, title: 'External Refactor' },
                { pane_id: 'w9:p9', cwd: `${dir}-elsewhere`, title: 'Someone else' },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('agent') && args.includes('list')) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              agents: [
                { pane_id: 'w1:p1', kind: 'claude', status: 'blocked', name: 'Existing Live Pane' },
                { pane_id: 'w3:p4', kind: 'opencode', status: 'working', name: 'External Refactor' },
              ],
            },
          }),
          stderr: '',
        };
      }
      return { ok: true, stdout: '', stderr: '' };
    });

    store.getState().herdrSessions.push({
      id: 'hs-foreign',
      paneId: 'w9:p9',
      cliId: 'opencode',
      cliName: 'OpenCode',
      supportTier: 'full_managed',
      executionMode: 'live_herdr_cli',
      workingDirectory: `${dir}-elsewhere`,
      title: 'Adopted: someone else',
      state: 'completed',
      terminalBuffer: [],
      createdBy: 'test@kepler.local',
      createdAt: now,
      updatedAt: now,
    });

    const result = await reconcileHerdrSessions(store, 'admin@kepler.local');
    assert.equal(store.getState().herdrSessions.some((s) => s.id === 'hs-foreign'), false);
    assert.equal(result.reattachedCount, 1);
    assert.equal(result.adoptedCount, 1);
    assert.equal(result.stoppedOrphanCount, 1);

    const sessions = store.getState().herdrSessions;
    const live = sessions.find((s) => s.id === 'hs-live');
    const orphan = sessions.find((s) => s.id === 'hs-orphan');
    const adopted = sessions.find((s) => s.paneId === 'w3:p4');
    assert.equal(live?.state, 'awaiting_input');
    assert.equal(orphan?.state, 'stopped');
    assert.ok(adopted);
    assert.equal(adopted?.state, 'running');
    assert.equal(adopted?.projectId, 'prj-1');
    assert.equal(sessions.some((s) => s.paneId === 'w9:p9'), false);
  } finally {
    setHerdrExecutorForTesting(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('materializeMissionContext writes untruncated Dynamic Stack into .kepler/ and keeps git status clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-mat-'));
  try {
    execFileSync('git', ['init'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@kepler.local'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Kepler Test'], { cwd: dir });
    writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

    const longRule = 'Always enforce parameterized SQLite queries and strict path confinement. '.repeat(20);
    const out = materializeMissionContext({
      worktreeDir: dir,
      missionTitle: 'Hardening Auth Flow',
      objective: 'Audit session middleware and add integration tests.',
      skills: [
        {
          id: 'sk-1',
          slug: 'owasp-guard',
          name: 'OWASP Guard',
          description: 'Security checks',
          version: '1.0.0',
          category: 'Security',
          sourceType: 'local_skill_md',
          trustStatus: 'approved',
          allowedTools: ['read_file'],
          requiredCapabilities: [],
          verificationCriteria: ['All routes enforce RBAC'],
          markdownBody: '# OWASP Guard\nCheck every input boundary and RBAC check.',
          checksum: 'abc',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      mcps: [
        {
          id: 'mcp-1',
          slug: 'github-mcp',
          name: 'GitHub MCP',
          description: 'Repo tools',
          transport: 'stdio',
          command: 'npx -y @modelcontextprotocol/server-github',
          category: 'code',
          tools: ['list_prs'],
          enabled: true,
          source: 'curated',
          installedAt: new Date().toISOString(),
        },
      ],
      plugins: [],
      brainMemories: [
        {
          id: 'mem-1',
          scope: 'project',
          type: 'best_practice',
          title: 'Zero-Trust Invariant',
          content: longRule,
          confidence: 0.98,
          source: 'repo_study',
          author: 'brain',
          version: 1,
          status: 'active',
          evidenceRefs: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    });

    assert.equal(existsSync(out.briefPath), true);
    assert.equal(existsSync(out.brainRulesPath), true);
    assert.equal(out.skillFiles.length, 1);
    assert.equal(existsSync(join(dir, out.skillFiles[0])), true);
    assert.ok(out.mcpConfigPath && existsSync(out.mcpConfigPath));

    const rulesContent = readFileSync(out.brainRulesPath, 'utf8');
    assert.ok(rulesContent.includes(longRule.trim()), 'Brain rules must not be truncated');

    const gitStatus = execFileSync('git', ['status', '--short'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(gitStatus, '', 'Materialized .kepler/ and .mcp.json must be excluded from git status');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractTelemetryFromHerdrOutput & evaluateHerdrKillSwitch track cost/tokens and enforce caps', () => {
  const telemetry = extractTelemetryFromHerdrOutput([
    'Running tests...',
    'Total cost: $0.0425',
    'Usage: 12,400 input tokens, 3,100 output tokens',
  ]);
  assert.ok(telemetry);
  assert.equal(telemetry.inputTokens, 12400);
  assert.equal(telemetry.outputTokens, 3100);
  assert.equal(telemetry.totalTokens, 15500);
  assert.equal(telemetry.estimatedCostUsd, 0.0425);

  const now = Date.now();
  const baseSession: HerdrSession = {
    id: 'hs-cap',
    paneId: 'w1:p2',
    cliId: 'claude-code',
    cliName: 'Claude Code',
    supportTier: 'full_managed',
    executionMode: 'live_herdr_cli',
    workingDirectory: '/tmp',
    title: 'Budget Test',
    state: 'running',
    costUsd: 12.5,
    budgetLimitUsd: 10,
    terminalBuffer: [],
    createdBy: 'test',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  const budgetTripped = evaluateHerdrKillSwitch(baseSession, now);
  assert.equal(budgetTripped.shouldStop, true);
  assert.match(budgetTripped.reason || '', /Budget cap exceeded/i);

  const idleSession: HerdrSession = {
    ...baseSession,
    costUsd: 1,
    state: 'idle',
    idleTimeoutMinutes: 30,
    lastActivityAt: new Date(now - 35 * 60_000).toISOString(),
  };
  const idleTripped = evaluateHerdrKillSwitch(idleSession, now);
  assert.equal(idleTripped.shouldStop, true);
  assert.match(idleTripped.reason || '', /Idle timeout/i);
});

test('parseSafeStdioCommand enforces executable allowlist and blocks shell metacharacters', () => {
  const ok = parseSafeStdioCommand('npx -y @modelcontextprotocol/server-filesystem /tmp');
  assert.equal(ok.ok, true);
  assert.equal(ok.executable, 'npx');
  assert.deepEqual(ok.args, ['-y', '@modelcontextprotocol/server-filesystem', '/tmp']);

  const badExec = parseSafeStdioCommand('bash -c "whoami"');
  assert.equal(badExec.ok, false);

  const badSemi = parseSafeStdioCommand('npx -y foo; rm -rf /');
  assert.equal(badSemi.ok, false);

  const badSub = parseSafeStdioCommand('node $(cat /etc/passwd)');
  assert.equal(badSub.ok, false);
});
