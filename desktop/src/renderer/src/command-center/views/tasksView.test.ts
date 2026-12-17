// @vitest-environment jsdom
// The Tasks page is a compact list/tree workspace with one full CRUD inspector and no duplicate board.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Project, Repository, Task, UserPublic } from '../../../../shared/commandCenter';

const createTask = vi.hoisted(() => vi.fn());
const updateTask = vi.hoisted(() => vi.fn());
const deleteTask = vi.hoisted(() => vi.fn());
const getProjectTeam = vi.hoisted(() => vi.fn());

vi.mock('../apiClient', () => ({
  api: { createTask, updateTask, deleteTask, getProjectTeam },
}));

const { TasksView } = await import('./TasksView');

const project = { id: 'p1', key: 'KEP', name: 'Kepler' } as unknown as Project;
const repository = { id: 'r1', fullName: 'autcir/kepler' } as unknown as Repository;
const members = [
  { id: 'u1', name: 'Ada Lovelace', role: 'owner', email: 'ada@example.test', organizationId: 'o1', teamIds: [], status: 'active', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'u2', name: 'Grace Hopper', role: 'member', email: 'grace@example.test', organizationId: 'o1', teamIds: [], status: 'active', createdAt: '2026-01-01T00:00:00Z' },
] as unknown as UserPublic[];
const agents = [{ id: 'a1', name: 'Mara', provider: 'codex' }] as unknown as Agent[];

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  key: 'KEP-7',
  title: 'Fix login',
  description: 'Old description',
  projectId: 'p1',
  repositoryId: 'r1',
  status: 'todo',
  priority: 'medium',
  dependencyTaskIds: [],
  linkedRunIds: [],
  evidence: ['previous test output'],
  events: [{ id: 'e1', timestamp: '2026-12-14T00:00:00Z', actor: 'Ada', summary: 'created' }],
  createdBy: 'u1',
  createdAt: '2026-12-14T00:00:00Z',
  updatedAt: '2026-12-14T00:00:00Z',
  ...over,
});

let host: HTMLDivElement;
let root: Root;
const onRefresh = vi.fn(async () => undefined);
const onToast = vi.fn();

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const render = async (tasks: Task[] = [task()]): Promise<void> => {
  act(() =>
    root.render(
      createElement(TasksView, {
        tasks,
        projects: [project],
        repositories: [repository],
        members,
        agents,
        currentUser: members[0]!,
        onRefresh,
        onToast,
      }),
    ),
  );
  await settle();
};

const button = (text: string, scope: ParentNode = host): HTMLButtonElement | undefined =>
  [...scope.querySelectorAll('button')].find((element) => element.textContent?.trim().includes(text));

const inputValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
};

const selectValue = (element: HTMLSelectElement, value: string): void => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('change', { bubbles: true }));
};

const field = (label: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement => {
  const labelElement = [...host.querySelectorAll('label')].find((el) => el.textContent?.trim() === label);
  const id = labelElement?.getAttribute('for');
  const element = id ? host.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`#${id}`) : null;
  if (!element) throw new Error(`Missing field ${label}`);
  return element;
};

const openTask = async (): Promise<void> => {
  const row = host.querySelector<HTMLTableRowElement>('tbody tr');
  if (!row) throw new Error('Missing task row');
  act(() => row.click());
  await settle();
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  createTask.mockReset();
  updateTask.mockReset();
  deleteTask.mockReset();
  getProjectTeam.mockReset();
  onRefresh.mockClear();
  onToast.mockClear();
  createTask.mockResolvedValue({ task: task({ id: 't2', key: 'KEP-8' }) });
  updateTask.mockResolvedValue({ task: task() });
  deleteTask.mockResolvedValue({ ok: true });
  getProjectTeam.mockResolvedValue({ members: [], available_agents: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('TasksView', () => {
  it('keeps five focused views and removes the duplicate board and timeline', async () => {
    await render();
    const views = host.querySelector('[aria-label="Task views"]');
    expect(views).not.toBeNull();
    const labels = [...views!.querySelectorAll('button')].map((b) => b.textContent ?? '');
    expect(labels.some((label) => label.includes('Board'))).toBe(false);
    expect(labels.some((label) => label.includes('Timeline'))).toBe(false);
    expect(labels.some((label) => label.includes('Team Work'))).toBe(false);
    for (const name of ['List', 'Tree', 'My work', 'Blocked', 'Completed']) {
      expect(labels.some((label) => label.includes(name))).toBe(true);
    }
  });

  it('edits every field of the selected task from the inspector and saves', async () => {
    await render();
    await openTask();

    act(() => inputValue(field('Title'), 'Fix login flow'));
    act(() => inputValue(field('Description'), 'New description'));
    act(() => selectValue(field('Priority') as HTMLSelectElement, 'high'));
    act(() => selectValue(field('Status') as HTMLSelectElement, 'blocked'));
    await settle();
    act(() => selectValue(field('Human assignee') as HTMLSelectElement, 'u2'));
    act(() => selectValue(field('AI agent') as HTMLSelectElement, 'a1'));
    act(() => inputValue(field('Due date'), '2026-12-31'));
    act(() => inputValue(field('Linked pull request URL'), 'https://github.com/org/repo/pull/42'));
    act(() => inputValue(field('Blocked reason'), 'Waiting on staging DB migration'));
    act(() => inputValue(field('Blocked by'), 'Infra Security'));

    act(() => button('Save changes')!.click());
    await settle();

    expect(updateTask).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({
        title: 'Fix login flow',
        description: 'New description',
        status: 'blocked',
        priority: 'high',
        assigneeUserId: 'u2',
        assigneeAgentId: 'a1',
        dueDate: '2026-12-31',
        linkedPrUrl: 'https://github.com/org/repo/pull/42',
        blockedReason: 'Waiting on staging DB migration',
        blockedBy: 'Infra Security',
      }),
    );
    expect(onRefresh).toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('Updated KEP-7');
  });

  it('attaches evidence and deletes only after confirmation', async () => {
    await render();
    await openTask();

    act(() => inputValue(host.querySelector<HTMLInputElement>('[aria-label="Evidence note"]')!, 'npm test passed'));
    act(() => button('Add evidence')!.click());
    await settle();
    expect(updateTask).toHaveBeenCalledWith('t1', { addEvidence: 'npm test passed' });

    act(() => button('Delete task')!.click());
    await settle();
    expect(deleteTask).not.toHaveBeenCalled();
    const dialog = host.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete KEP-7?');
    act(() => button('Delete permanently', dialog ?? host)!.click());
    await settle();
    expect(deleteTask).toHaveBeenCalledWith('t1');
    expect(onToast).toHaveBeenCalledWith('Deleted task KEP-7');
  });

  it('opens the details menu action from the tree board and shows the inspector', async () => {
    await render();
    act(() => button('Tree')!.click());
    await settle();

    const actions = host.querySelector<HTMLButtonElement>('[aria-label="Actions for Fix login"]');
    expect(actions).not.toBeNull();
    act(() => actions!.click());
    await settle();
    expect(document.body.textContent).toContain('Open details');
    expect(document.body.textContent).toContain('Start workspace');
    expect(document.body.textContent).toContain('Unassigned');

    const open = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Open details');
    act(() => open!.click());
    await settle();
    expect(host.textContent).toContain('KEP-7 Details');
    expect(host.querySelector('#task-edit-title')).not.toBeNull();
  });
});
