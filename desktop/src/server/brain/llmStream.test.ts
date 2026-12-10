import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'vitest';
import { compactConversationHistory, executeAgentTool, formatRateLimitHint, getBrainToolSchemas } from './llmStream';
import { dispatchOperationalAlert, emitOtelSpan } from '../integrations/telemetryAndAlerts';
import { CommandCenterStore } from '../store';
import { restoreCheckpointToDisk } from '../execution/worktreeManager';

describe('llmStream tool schema parity & history compaction', () => {
  it('derives identical tool definitions across Gemini, Anthropic, and OpenAI schemas', () => {
    const schemas = getBrainToolSchemas();
    // The three schemas must agree; the count is whatever the code declares today (23).
    const count = schemas.gemini.length;
    assert.equal(schemas.anthropic.length, count);
    assert.equal(schemas.openai.length, count);
    assert.equal(count, 23);

    const geminiNames = schemas.gemini.map((t) => t.name);
    const anthropicNames = schemas.anthropic.map((t) => t.name);
    const openAiNames = schemas.openai.map((t) => t.function.name);

    assert.deepEqual(geminiNames, anthropicNames);
    assert.deepEqual(geminiNames, openAiNames);
    assert.ok(geminiNames.includes('create_file'));
    assert.ok(geminiNames.includes('apply_patch'));
    assert.ok(geminiNames.includes('run_tests'));
    assert.ok(geminiNames.includes('spawn_subagent'));
    assert.ok(geminiNames.includes('discover_mcp_tools'));
    assert.ok(geminiNames.includes('swarm_post_message'));
    assert.ok(geminiNames.includes('swarm_status'));

    for (let i = 0; i < schemas.gemini.length; i += 1) {
      const gProps = Object.keys(schemas.gemini[i].parameters?.properties ?? {}).sort();
      const aProps = Object.keys(schemas.anthropic[i].input_schema.properties).sort();
      const oProps = Object.keys(schemas.openai[i].function.parameters.properties).sort();
      assert.deepEqual(gProps, aProps);
      assert.deepEqual(gProps, oProps);
    }
  });

  it('compacts long histories into a structured digest plus recent turns', () => {
    const turns = Array.from({ length: 14 }, (_, idx) => ({
      id: `turn-${idx}`,
      sessionId: 'sess-1',
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${idx} message content`,
      toolCalls: [],
      artifacts: [],
      createdAt: new Date(1700000000000 + idx * 1000).toISOString(),
    }));

    const compacted = compactConversationHistory(turns, 6, 50_000);
    assert.equal(compacted.compactedCount, 8);
    assert.equal(compacted.turns.length, 7);
    assert.ok(compacted.turns[0].content.includes('Compacted Conversation Memory — 8 earlier turn(s) summarized'));
  });

  it('executes create_file and apply_patch safely with checkpoints & confinement, and rewinds cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kepler-tools-'));
    const repoRoot = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const store = new CommandCenterStore(path.join(tmpDir, 'state.json'));
    const emitted: unknown[] = [];

    try {
      const ctx = {
        localRoot: repoRoot,
        repoFullName: 'local/test',
        store,
        sessionId: 'sess-tools',
        turnId: 'turn-tools',
        emitArtifact: (art: unknown) => emitted.push(art),
      };

      // Reject .env traversal
      const blocked = await executeAgentTool('create_file', { filePath: '.env.local', content: 'SECRET=1' }, ctx);
      assert.equal(blocked.ok, false);

      // Create confined file
      const created = await executeAgentTool(
        'create_file',
        { filePath: 'src/hello.ts', content: 'export const n = 1;\n', summary: 'Create hello.ts' },
        ctx,
      );
      assert.equal(created.ok, true);
      const cpCreate = String(created.output.checkpointId);
      assert.equal(fs.readFileSync(path.join(repoRoot, 'src/hello.ts'), 'utf8'), 'export const n = 1;\n');

      // Apply patch with checkpoint
      const patched = await executeAgentTool(
        'apply_patch',
        {
          filePath: 'src/hello.ts',
          summary: 'Bump value to 2',
          before: 'export const n = 1;',
          after: 'export const n = 2;',
        },
        ctx,
      );
      assert.equal(patched.ok, true);
      assert.equal(emitted.length, 2);
      assert.equal(fs.readFileSync(path.join(repoRoot, 'src/hello.ts'), 'utf8'), 'export const n = 2;\n');

      // Rewind to before patch
      const rewind1 = restoreCheckpointToDisk({
        sqlite: store.sqlite,
        repoRoot,
        checkpointId: String(patched.output.checkpointId),
      });
      assert.equal(rewind1.ok, true);
      assert.equal(fs.readFileSync(path.join(repoRoot, 'src/hello.ts'), 'utf8'), 'export const n = 1;\n');

      // Rewind to before create removes file
      const rewind0 = restoreCheckpointToDisk({ sqlite: store.sqlite, repoRoot, checkpointId: cpCreate });
      assert.equal(rewind0.ok, true);
      assert.equal(fs.existsSync(path.join(repoRoot, 'src/hello.ts')), false);
    } finally {
      store.sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects 429/503 rate limits and extracts retry-after / reset hints', () => {
    const rl = formatRateLimitHint(429, { get: (k) => (k === 'retry-after' ? '12' : null) });
    assert.equal(rl.isRateLimited, true);
    assert.ok(rl.hint.includes('retry after 12s'));
    assert.equal(formatRateLimitHint(200, null).isRateLimited, false);
  });
});

describe('telemetryAndAlerts SSRF safety', () => {
  it('blocks private/loopback Slack and OTLP collector URLs without throwing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kepler-telemetry-'));
    const store = new CommandCenterStore(path.join(tmpDir, 'state.json'));
    try {
      const state = store.getState();
      const slack = state.integrations.find((i) => i.id === 'slack');
      if (slack) slack.endpointUrl = 'http://127.0.0.1:9999/webhook';
      state.otlpConfig = { endpointUrl: 'http://169.254.169.254/v1/traces' };

      const alertRes = await dispatchOperationalAlert(store, {
        severity: 'warning',
        category: 'herdr_blocked',
        title: 'Blocked test',
        message: 'Testing SSRF policy',
      });
      assert.equal(alertRes.delivered.length, 0);
      assert.ok(alertRes.errors.some((e) => e.startsWith('slack:')));

      const spanRes = await emitOtelSpan(store, {
        name: 'test.span',
        operation: 'brain_stream',
        status: 'ok',
        durationMs: 12,
      });
      assert.equal(spanRes.exported, false);
      assert.ok(spanRes.error && spanRes.error.length > 0);
    } finally {
      store.sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
