import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Routine } from '../../shared/routines';
import { CommandCenterStore } from '../store';
import { runRoutine, type RoutineDeps } from './runner';
import { isDue, parseTrigger } from './schedule';

const routine = (over: Partial<Routine> = {}): Routine => ({
  id: 'r1',
  projectId: 'p1',
  name: 'Guardian',
  prompt: 'fix',
  trigger: { kind: 'manual' },
  autoLaunch: true,
  maxLaunchesPerDay: 1,
  paused: false,
  createdBy: 'u1',
  createdAt: '2026-12-14T06:00:00.000Z',
  history: [],
  ...over,
});

describe('clock rules', () => {
  it('fires an interval only after it elapsed, and never while paused', () => {
    const every = routine({ trigger: { kind: 'every', minutes: 30 } });
    expect(isDue(every, new Date('2026-12-14T06:29:00Z'))).toBe(false);
    expect(isDue(every, new Date('2026-12-14T06:30:00Z'))).toBe(true);
    expect(isDue({ ...every, paused: true }, new Date('2026-12-15T00:00:00Z'))).toBe(false);
  });

  it('fires a daily routine once, even after several missed days', () => {
    const daily = routine({ trigger: { kind: 'daily', hour: 7, minute: 0 }, createdAt: new Date(2026, 11, 10, 6).toISOString() });
    const now = new Date(2026, 11, 14, 9);
    expect(isDue(daily, now)).toBe(true);
    expect(isDue({ ...daily, lastRunAt: now.toISOString() }, new Date(2026, 11, 14, 23))).toBe(false);
  });

  it('refuses triggers that would run without rest', () => {
    expect(parseTrigger({ kind: 'every', minutes: 1 })).toBeNull();
    expect(parseTrigger({ kind: 'daily', hour: 24, minute: 0 })).toBeNull();
    expect(parseTrigger({ kind: 'card_failed' })).toEqual({ kind: 'card_failed' });
  });
});

describe('a routine run', () => {
  it('launches once, then keeps the next plan for the owner when the daily limit is reached', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kepler-routine-'));
    const store = new CommandCenterStore(join(dir, 'state.json'));
    try {
      const state = store.getState();
      state.projects.push({ id: 'p1', key: 'SAL', name: 'salernos' } as never);
      state.repositories.push({ id: 'repo', projectId: 'p1', localPath: dir } as never);
      state.routines.push(routine());
      let launches = 0;
      const deps: RoutineDeps = {
        ask: async () => ({ text: 'plan', orders: ['order'], rejected: [] }),
        launch: async () => ({ runId: `run-${++launches}`, tasks: [{ taskId: `t${launches}`, title: 'fix' }] }),
        changed: () => undefined,
      };

      expect((await runRoutine(store, deps, 'r1', 'by hand'))!.outcome).toBe('launched');
      const second = (await runRoutine(store, deps, 'r1', 'by hand'))!;
      expect(second.outcome).toBe('skipped');
      expect(second.orders).toEqual(['order']);
      expect(launches).toBe(1);
      expect(store.getState().tasks.find((t) => t.routineId === 'r1')?.status).toBe('in_progress');

      const asking = (await runRoutine(store, { ...deps, ask: async () => ({ text: 'Which module?', orders: [], rejected: [] }) }, 'r1', 'by hand'))!;
      expect([asking.outcome, asking.detail]).toEqual(['question', 'Which module?']);

      // A refused plan is retried once with the reason, and reported as refused if it stays so.
      const prompts: string[] = [];
      const refused = async (_p: string, _r: string, prompt: string) => {
        prompts.push(prompt);
        return { text: 'x', orders: [], rejected: ['Step 2 names a path outside the order.'] };
      };
      const twice = (await runRoutine(store, { ...deps, ask: refused }, 'r1', 'by hand'))!;
      expect([twice.outcome, prompts.length]).toEqual(['failed', 2]);
      expect(prompts[1]).toContain('Step 2 names a path outside the order.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
