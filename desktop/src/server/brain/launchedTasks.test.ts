import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { CommandCenterStore } from '../store';
import { recordLaunched, syncLaunched } from './launchedTasks';

test('launched work becomes cards that follow the workers and never claim a merge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-launched-'));
  const store = new CommandCenterStore(join(dir, 'state.json'));
  try {
    const [ok, bad, slow] = recordLaunched(store, {
      projectId: 'prj-1',
      projectKey: 'SAL',
      runId: 'run-1',
      actor: { id: 'u1', name: 'Ada' },
      tasks: [
        { taskId: 'a', title: 'first' },
        { taskId: 'b', title: 'second' },
        { taskId: 'c', title: 'third' },
      ],
    });
    expect(new Set([ok!.key, bad!.key, slow!.key]).size).toBe(3);

    const moved = await syncLaunched(store, async (id) => {
      if (id === 'a') return { status: 'done', result_summary: 'succeeded; branch=Some("work/x/task-a")' };
      if (id === 'b') return { status: 'failed', result_summary: 'failed: wrote outside owned paths; exit_code=1' };
      throw new Error('unreachable');
    });

    const card = (id: string) => store.getState().tasks.find((t) => t.id === id)!;
    expect(moved).toBe(2);
    expect(card(ok!.id).status).toBe('in_review');
    expect(card(ok!.id).events.slice(-1)[0]!.summary).toBe('Ready to review on work/x/task-a, not merged');
    expect(card(bad!.id).status).toBe('blocked');
    expect(card(bad!.id).blockedReason).toBe('wrote outside owned paths');
    expect(card(slow!.id).status).toBe('in_progress');

    // A second round leaves finished cards alone.
    expect(await syncLaunched(store, async () => ({ status: 'failed' }))).toBe(1);
    expect(card(ok!.id).status).toBe('in_review');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
