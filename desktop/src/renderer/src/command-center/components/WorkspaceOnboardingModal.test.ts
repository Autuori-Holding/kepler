// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HerdrCliProfile, Project, Repository } from '../../../../shared/commandCenter';

const createTask = vi.hoisted(() => vi.fn());
vi.mock('../apiClient', () => ({
  api: {
    createTask,
    createProject: vi.fn(),
    attachCurrentWorkspace: vi.fn(),
    listFolders: vi.fn(),
  },
}));

const { WorkspaceOnboardingModal } = await import('./WorkspaceOnboardingModal');

const catalog = [
  { id: 'claude-code', name: 'Claude Code', binary: 'claude', binaryInstalledLocally: true },
  { id: 'codex', name: 'Codex', binary: 'codex', binaryInstalledLocally: false },
] as unknown as HerdrCliProfile[];
const projects = [{ id: 'p1', key: 'KEP', name: 'Kepler' }] as unknown as Project[];
const repositories = [{ id: 'r1', projectId: 'p1', fullName: 'autcir/kepler', localPath: '/work/kepler' }] as unknown as Repository[];

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onWorkspaceReady = vi.fn(async () => undefined);
const onToast = vi.fn();

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const button = (text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((element) => element.textContent?.trim().includes(text))!;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  createTask.mockReset();
  createTask.mockResolvedValue({ task: { id: 't1', key: 'KEP-1' } });
  onClose.mockClear();
  onWorkspaceReady.mockClear();
  onToast.mockClear();
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = async (): Promise<void> => {
  act(() =>
    root.render(
      createElement(WorkspaceOnboardingModal, {
        open: true,
        projects,
        repositories,
        focusedProjectId: 'p1',
        herdrCatalog: catalog,
        onClose,
        onWorkspaceReady,
        onToast,
      }),
    ),
  );
  await settle();
};

describe('WorkspaceOnboardingModal', () => {
  it('walks the four guided steps with preflight checks and default CLI', async () => {
    await render();
    expect(host.querySelectorAll('.kp-onboard-step')).toHaveLength(4);
    expect(host.querySelector('[aria-label="Preflight checks"]')).not.toBeNull();
    expect(host.textContent).toContain('1 local checkout is attached.');
    const select = host.querySelector<HTMLSelectElement>('[aria-label="Default coding CLI"]')!;
    expect(select.value).toBe('claude-code');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'codex');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(localStorage.getItem('kepler:default-cli')).toBe('codex');

    act(() => button('Next: repository')!.click());
    await settle();
    expect(host.textContent).toContain('Attach local');

    act(() => button('Next: notifications')!.click());
    await settle();
    expect(host.textContent).toContain('When an agent needs you');

    act(() => button('Next: first task')!.click());
    await settle();
    const title = host.querySelector<HTMLInputElement>('[aria-label="First task title"]')!;
    expect(title.value).toContain('Review');
    act(() => button('Create first task')!.click());
    await settle();
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining('Review'),
      projectId: 'p1',
      status: 'todo',
    }));
    expect(onWorkspaceReady).toHaveBeenCalledWith('p1');
    expect(onClose).toHaveBeenCalled();
  });

  it('blocks first task creation when no workspace exists', async () => {
    act(() =>
      root.render(
        createElement(WorkspaceOnboardingModal, {
          open: true,
          projects: [],
          repositories: [],
          focusedProjectId: null,
          herdrCatalog: catalog,
          onClose,
          onWorkspaceReady,
          onToast,
        }),
      ),
    );
    await settle();
    act(() => host.querySelectorAll<HTMLButtonElement>('.kp-onboard-step')[3]!.click());
    await settle();
    expect(host.textContent).toContain('Add or create a workspace first');
    const submit = [...host.querySelectorAll('button')].find((element) => element.textContent?.includes('Create first task')) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(createTask).not.toHaveBeenCalled();
  });
});
