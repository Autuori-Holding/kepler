// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HerdrSession, Project, Repository, Task } from '../../../../shared/commandCenter';

const getHerdrStatus = vi.hoisted(() => vi.fn());
const spawnHerdrSession = vi.hoisted(() => vi.fn());
const createWorkspaceWorktree = vi.hoisted(() => vi.fn());
const askToOpenSession = vi.hoisted(() => vi.fn());
const live = vi.hoisted(() => ({ sessions: [] as HerdrSession[] }));

vi.mock('../apiClient', () => ({
  api: { getHerdrStatus, spawnHerdrSession, createWorkspaceWorktree },
}));
vi.mock('../useLiveSessions', () => ({
  useLiveSessions: () => live.sessions,
  askToOpenSession,
  OPEN_SESSION_EVENT: 'kepler:open-session',
}));

const { TaskWorkspaceAction } = await import('./TaskWorkspaceAction');

const project = { id: 'p1', key: 'KEP', name: 'Kepler' } as unknown as Project;
const repository = { id: 'r1', projectId: 'p1', fullName: 'autcir/kepler', localPath: '/work/kepler' } as unknown as Repository;
const task: Task = {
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
};

let host: HTMLDivElement;
let root: Root;
const onToast = vi.fn();
const onCreated = vi.fn(async () => undefined);

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const button = (text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((element) => element.textContent?.trim().includes(text));

const render = async (): Promise<void> => {
  act(() =>
    root.render(
      createElement(TaskWorkspaceAction, {
        task,
        projects: [project],
        repositories: [repository],
        onCreated,
        onToast,
      }),
    ),
  );
  await settle();
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  getHerdrStatus.mockReset();
  spawnHerdrSession.mockReset();
  createWorkspaceWorktree.mockReset();
  askToOpenSession.mockReset();
  onToast.mockClear();
  onCreated.mockClear();
  live.sessions = [];
  getHerdrStatus.mockResolvedValue({
    catalog: [{ id: 'claude-code', name: 'Claude Code', binary: 'claude', binaryInstalledLocally: true }],
    sessions: [],
  });
  spawnHerdrSession.mockResolvedValue({ session: { id: 's1', title: 'KEP-7 · Fix login' } });
  createWorkspaceWorktree.mockResolvedValue({ ok: true, worktree: { branch: 'task/kep-7-fix-login', path: '/work/kepler/.kepler-worktrees/kep-7' } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('TaskWorkspaceAction', () => {
  it('opens a prefilled start dialog without creating anything, then starts an agent', async () => {
    await render();
    expect(button('Start workspace')).toBeTruthy();
    act(() => button('Start workspace')!.click());
    await settle();

    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Start workspace for KEP-7');
    expect(dialog.textContent).toContain('Kepler');
    expect(dialog.textContent).toContain('autcir/kepler');
    expect((dialog.querySelector('[aria-label="Worktree branch"]') as HTMLInputElement).value).toBe('task/kep-7-fix-login');
    expect((dialog.querySelector('[aria-label="First prompt"]') as HTMLTextAreaElement).value).toContain('KEP-7: Fix login');
    expect(spawnHerdrSession).not.toHaveBeenCalled();
    expect(createWorkspaceWorktree).not.toHaveBeenCalled();

    act(() => button('Start agent')!.click());
    await settle();
    expect(spawnHerdrSession).toHaveBeenCalledWith(expect.objectContaining({
      cliId: 'claude-code',
      projectId: 'p1',
      repositoryId: 'r1',
      title: 'KEP-7 · Fix login',
      initialPrompt: expect.stringContaining('KEP-7: Fix login'),
    }));
    expect(onCreated).toHaveBeenCalled();
    expect(askToOpenSession).toHaveBeenCalledWith('s1');
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('cancels without creating and keeps the dialog open on error', async () => {
    spawnHerdrSession.mockRejectedValue(new Error('No local checkout'));
    await render();
    act(() => button('Start workspace')!.click());
    await settle();
    act(() => button('Cancel')!.click());
    await settle();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(spawnHerdrSession).not.toHaveBeenCalled();

    act(() => button('Start workspace')!.click());
    await settle();
    act(() => button('Start agent')!.click());
    await settle();
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('No local checkout');
    expect(spawnHerdrSession).toHaveBeenCalledTimes(1);
  });

  it('creates a worktree only when asked', async () => {
    await render();
    act(() => button('Start workspace')!.click());
    await settle();
    act(() => button('Create worktree only')!.click());
    await settle();
    expect(createWorkspaceWorktree).toHaveBeenCalledWith('task/kep-7-fix-login', 'p1');
    expect(spawnHerdrSession).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('Created worktree task/kep-7-fix-login');
  });

  it('opens a linked workspace session instead of starting a new one', async () => {
    live.sessions = [{ id: 's9', title: 'KEP-7 · Fix login', state: 'running', projectId: 'p1', cliName: 'Claude Code', terminalBuffer: [] } as unknown as HerdrSession];
    await render();
    expect(button('Open workspace')).toBeTruthy();
    act(() => button('Open workspace')!.click());
    await settle();
    expect(askToOpenSession).toHaveBeenCalledWith('s9');
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(spawnHerdrSession).not.toHaveBeenCalled();
  });
});
