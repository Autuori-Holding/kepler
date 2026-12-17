import { describe, expect, it } from 'vitest';
import type { HerdrSession, Project, Repository, Task } from '../../../shared/commandCenter';
import {
  branchSlugForTask,
  initialPromptForTask,
  linkedTaskSession,
  taskRepository,
} from './taskWorkspace';
import { onboardingChecks, resolveDefaultCli, defaultFirstTaskTitle } from './onboarding';

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  key: 'KEP-7',
  title: 'Fix login',
  description: 'Repair the login redirect',
  projectId: 'p1',
  repositoryId: 'r1',
  status: 'todo',
  priority: 'medium',
  dependencyTaskIds: [],
  linkedRunIds: [],
  evidence: [],
  events: [],
  createdBy: 'u1',
  createdAt: '2026-12-14T00:00:00Z',
  updatedAt: '2026-12-14T00:00:00Z',
  ...over,
});

const session = (id: string, state: HerdrSession['state'], over: Partial<HerdrSession> = {}): HerdrSession =>
  ({
    id,
    title: id,
    state,
    projectId: 'p1',
    workingDirectory: '/work/shop',
    cliId: 'claude-code',
    cliName: 'Claude Code',
    terminalBuffer: [],
    executionMode: 'live_herdr_cli',
    lastActivityAt: '2026-12-14T01:00:00Z',
    ...over,
  }) as unknown as HerdrSession;

describe('task workspace helpers', () => {
  it('finds a linked live session by task key, title or plan and ignores stopped history', () => {
    const byKey = session('s1', 'running', { title: 'KEP-7 · Fix login' });
    const byPlan = session('s2', 'awaiting_input', { title: 'review', planId: 'plan-1' });
    const stopped = session('s3', 'stopped', { title: 'KEP-7 · old' });
    expect(linkedTaskSession(task(), [stopped, byKey])?.id).toBe('s1');
    expect(linkedTaskSession(task({ planId: 'plan-1' }), [byKey, byPlan])?.id).toBe('s2');
    expect(linkedTaskSession(task({ key: 'OTHER-1', title: 'Something else' }), [byKey, stopped])).toBeUndefined();
  });

  it('builds a safe branch name and a prompt with task, project and repository context', () => {
    expect(branchSlugForTask(task())).toBe('task/kep-7-fix-login');
    const prompt = initialPromptForTask(task({ status: 'blocked', blockedReason: 'Waiting on staging' }), 'Kepler', 'autcir/kepler');
    expect(prompt).toContain('KEP-7: Fix login');
    expect(prompt).toContain('Blocked reason: Waiting on staging');
    expect(prompt).toContain('Kepler · Repository: autcir/kepler');
  });

  it('picks the task repository or the first local checkout of the project', () => {
    const repositories = [
      { id: 'r2', projectId: 'p1', fullName: 'autcir/api' },
      { id: 'r3', projectId: 'p1', fullName: 'autcir/web', localPath: '/work/web' },
    ] as unknown as Repository[];
    expect(taskRepository(task({ repositoryId: undefined }), repositories)?.id).toBe('r3');
    expect(taskRepository(task({ repositoryId: 'r2' }), repositories)?.id).toBe('r2');
    expect(taskRepository(task(), repositories)?.id).toBe('r3');
  });
});

describe('onboarding helpers', () => {
  const projects = [{ id: 'p1', key: 'KEP', name: 'Kepler' }] as unknown as Project[];
  const catalog = [
    { id: 'claude-code', name: 'Claude Code', binary: 'claude', binaryInstalledLocally: false },
    { id: 'codex', name: 'Codex', binary: 'codex', binaryInstalledLocally: true },
  ] as never;

  it('saves a valid default CLI and falls back to the first installed one', () => {
    expect(resolveDefaultCli(catalog, 'codex')).toBe('codex');
    expect(resolveDefaultCli(catalog, 'missing')).toBe('codex');
    expect(resolveDefaultCli(catalog, null)).toBe('codex');
  });

  it('reports preflight issues with blocking repository checks', () => {
    const noRepo = onboardingChecks({ catalog, repositories: [], projects, notificationPermission: 'denied' });
    expect(noRepo.find((check) => check.step === 'repo')?.ok).toBe(false);
    expect(noRepo.find((check) => check.step === 'repo')?.blocking).toBe(true);
    expect(noRepo.find((check) => check.step === 'notifications')?.ok).toBe(false);
    const ready = onboardingChecks({
      catalog,
      repositories: [{ id: 'r1', projectId: 'p1', localPath: '/work/shop' }] as unknown as Repository[],
      projects,
      notificationPermission: 'granted',
    });
    expect(ready.every((check) => check.ok)).toBe(true);
    expect(defaultFirstTaskTitle('autcir/kepler')).toContain('autcir/kepler');
  });
});
