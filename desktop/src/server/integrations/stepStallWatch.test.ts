import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HerdrSession, OrchestrationPlan, OrchestrationStep } from '../../shared/commandCenter';
import { CommandCenterStore } from '../store';
import { findStalledSteps, HerdrLiveMonitor } from './herdrLiveMonitor';

function iso(minutesAgo: number, baseMs: number): string {
  return new Date(baseMs - minutesAgo * 60_000).toISOString();
}

function runningStep(startedAt: string, overrides: Partial<OrchestrationStep> = {}): OrchestrationStep {
  return {
    id: 's1',
    order: 1,
    title: 'Port the docs',
    verticalId: 'v02-backend',
    dependsOnStepIds: [],
    status: 'running',
    startedAt,
    evidence: [],
    ...overrides,
  };
}

function planWith(step: OrchestrationStep): OrchestrationPlan {
  return {
    id: 'plan-1',
    sessionId: 'ses-1',
    projectId: 'prj-1',
    objective: 'Docs',
    steps: [step],
    evidence: [],
    stage: 'execution',
  } as unknown as OrchestrationPlan;
}

function linkedSession(lastActivityAt: string): HerdrSession {
  return {
    id: 'hsess-1',
    paneId: 'w9:p1',
    cliId: 'claude-code',
    cliName: 'Claude Code',
    supportTier: 'terminal_state_only',
    executionMode: 'live_herdr_cli',
    workingDirectory: '/tmp/repo',
    planId: 'plan-1',
    stepId: 's1',
    title: 'Step pane',
    state: 'running',
    lastActivityAt,
    terminalBuffer: [],
    createdBy: 't@t',
    createdAt: lastActivityAt,
    updatedAt: lastActivityAt,
  } as HerdrSession;
}

describe('C-SVEGLIA / C-VISTA-SESSIONI stall watch', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'kepler-stall-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const now = Date.parse('2026-12-05T12:00:00.000Z');

  it('warns only once the limit is crossed', () => {
    const plans = [planWith(runningStep(iso(12, now)))];

    expect(findStalledSteps(plans, [], now, 15)).toEqual([]);
    const stalled = findStalledSteps(plans, [], now, 10);

    expect(stalled).toHaveLength(1);
    expect(Math.round(stalled[0].idleMinutes)).toBe(12);
  });

  it('does not repeat the warning for the same activity', () => {
    const startedAt = iso(30, now);
    const step = runningStep(startedAt, { stallWarnedForActivityAt: startedAt });

    expect(findStalledSteps([planWith(step)], [], now, 15)).toEqual([]);
  });

  it('prefers the linked pane activity over the step start time', () => {
    const step = runningStep(iso(60, now));
    const session = linkedSession(iso(2, now));

    expect(findStalledSteps([planWith(step)], [session], now, 15)).toEqual([]);
    const stalled = findStalledSteps([planWith(step)], [linkedSession(iso(20, now))], now, 15);
    expect(stalled).toHaveLength(1);
    expect(stalled[0].session?.id).toBe('hsess-1');
  });

  it('ignores steps that are not running or carry no timing', () => {
    const done = runningStep(iso(60, now), { status: 'completed' });
    const untimed = runningStep(iso(60, now), { startedAt: undefined });

    expect(findStalledSteps([planWith(done)], [], now, 15)).toEqual([]);
    expect(findStalledSteps([planWith(untimed)], [], now, 15)).toEqual([]);
    expect(findStalledSteps([planWith(runningStep(iso(60, now)))], [], now, 0)).toEqual([]);
  });

  it('raises one visible warning per activity and records it on the step and the pane', () => {
    const store = new CommandCenterStore(join(root, 'stall.json'));
    const state = store.getState();
    const lastActivityAt = iso(20, now);
    const step = runningStep(iso(20, now));
    state.orchestrationPlans.push(planWith(step));
    state.herdrSessions.push(linkedSession(lastActivityAt));
    const monitor = new HerdrLiveMonitor(store, 4500, 10);
    const warn = (monitor as unknown as { warnStalledSteps(nowMs?: number): void }).warnStalledSteps.bind(monitor);

    warn(now);
    const notifications = store.getState().notifications;
    expect(notifications).toHaveLength(1);
    expect(notifications[0].severity).toBe('warning');
    expect(notifications[0].title).toContain('Step idle');
    expect(step.stallWarnedForActivityAt).toBe(lastActivityAt);
    expect(store.getState().herdrSessions[0].terminalBuffer.some((line) => line.text.includes('[Stall Watch]'))).toBe(true);

    warn(now);
    expect(store.getState().notifications).toHaveLength(1);

    store.getState().herdrSessions[0].lastActivityAt = iso(25, now);
    warn(now);
    expect(store.getState().notifications).toHaveLength(2);
  });
});
