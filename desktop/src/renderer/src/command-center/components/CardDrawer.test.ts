// @vitest-environment jsdom
// The board drawer edits every card field, reports saving and errors, and keeps delete behind a second click.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Task, UserPublic } from '../../../../shared/commandCenter';
import { CardDrawer, type CardPatch } from './CardDrawer';

const baseTask = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  key: 'KEP-7',
  title: 'Fix login',
  description: 'Old description',
  projectId: 'p1',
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

const members = [
  { id: 'u1', name: 'Ada Lovelace', role: 'owner', email: 'ada@example.test', organizationId: 'o1', teamIds: [], status: 'active', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'u2', name: 'Grace Hopper', role: 'member', email: 'grace@example.test', organizationId: 'o1', teamIds: [], status: 'active', createdAt: '2026-01-01T00:00:00Z' },
] as unknown as UserPublic[];

const agents = [{ id: 'a1', name: 'Mara', provider: 'codex' }] as unknown as Agent[];

let host: HTMLDivElement;
let root: Root;

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const inputValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
};

const selectValue = (element: HTMLSelectElement, value: string): void => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('change', { bubbles: true }));
};

const blur = (element: HTMLElement): void => {
  act(() => {
    element.focus();
    element.blur();
  });
};

const control = <T extends HTMLElement>(label: string): T => {
  const element = host.querySelector<T>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Missing control ${label}`);
  return element;
};

const render = async (
  task: Task,
  over: Partial<{
    onUpdate: (taskId: string, patch: CardPatch) => Promise<void>;
    onDelete: (taskId: string) => Promise<void>;
    onSplit: (parent: Task, title: string) => Promise<void>;
    onOpen: (taskId: string) => void;
    onClose: () => void;
  }> = {},
): Promise<{
  onUpdate: ReturnType<typeof vi.fn>;
  onDelete: ReturnType<typeof vi.fn>;
  onSplit: ReturnType<typeof vi.fn>;
  onOpen: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
}> => {
  const onUpdate = vi.fn(over.onUpdate ?? (async () => undefined));
  const onDelete = vi.fn(over.onDelete ?? (async () => undefined));
  const onSplit = vi.fn(over.onSplit ?? (async () => undefined));
  const onOpen = vi.fn(over.onOpen ?? (() => undefined));
  const onClose = vi.fn(over.onClose ?? (() => undefined));
  act(() =>
    root.render(
      createElement(CardDrawer, {
        task,
        tasks: [task],
        agents,
        members,
        projectName: 'Kepler',
        age: () => '2m',
        onUpdate,
        onDelete,
        onSplit,
        onOpen,
        onClose,
      }),
    ),
  );
  await settle();
  return { onUpdate, onDelete, onSplit, onOpen, onClose };
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('CardDrawer', () => {
  it('patches status, priority, human, agent, due, PR, title and description and shows saved', async () => {
    const task = baseTask();
    const { onUpdate } = await render(task);

    act(() => selectValue(control<HTMLSelectElement>('Status'), 'in_progress'));
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { status: 'in_progress' });

    act(() => selectValue(control<HTMLSelectElement>('Priority'), 'high'));
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { priority: 'high' });

    act(() => selectValue(control<HTMLSelectElement>('Human assignee'), 'u2'));
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { assigneeUserId: 'u2' });

    act(() => selectValue(control<HTMLSelectElement>('Agent'), 'a1'));
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { assigneeAgentId: 'a1' });

    act(() => inputValue(control<HTMLInputElement>('Due'), '2026-12-31'));
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { dueDate: '2026-12-31' });

    const pr = control<HTMLInputElement>('Linked pull request URL');
    act(() => inputValue(pr, 'https://github.com/org/repo/pull/42'));
    blur(pr);
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { linkedPrUrl: 'https://github.com/org/repo/pull/42' });

    const title = control<HTMLInputElement>('Title');
    act(() => inputValue(title, 'Fix login flow'));
    blur(title);
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { title: 'Fix login flow' });

    const description = control<HTMLTextAreaElement>('Description');
    act(() => inputValue(description, 'New description'));
    blur(description);
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { description: 'New description' });

    expect(host.textContent).toContain('Saved');
  });

  it('edits the blocked reason and blocked by fields on a blocked card', async () => {
    const task = baseTask({ status: 'blocked', blockedReason: 'Waiting', blockedBy: 'Infra' });
    const { onUpdate } = await render(task);

    const reason = control<HTMLInputElement>('Blocked reason');
    act(() => inputValue(reason, 'Waiting on staging DB migration'));
    blur(reason);
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { blockedReason: 'Waiting on staging DB migration' });

    const by = control<HTMLInputElement>('Blocked by');
    act(() => inputValue(by, 'Security'));
    blur(by);
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith('t1', { blockedBy: 'Security' });
  });

  it('shows the save error in an alert and confirms delete with a second click', async () => {
    const task = baseTask();
    const { onDelete, onClose } = await render(task, {
      onUpdate: async () => {
        throw new Error('The server refused the change');
      },
    });

    act(() => selectValue(control<HTMLSelectElement>('Status'), 'blocked'));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('The server refused the change');

    const deleteButton = () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Delete card'))!;
    act(() => deleteButton().click());
    expect(onDelete).not.toHaveBeenCalled();
    const confirm = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('for good'))!;
    act(() => confirm.click());
    await settle();
    expect(onDelete).toHaveBeenCalledWith('t1');
    expect(onClose).toHaveBeenCalled();
  });

  it('saves a description that is still being typed when Escape closes the drawer', async () => {
    const { onUpdate, onClose } = await render(baseTask());
    const description = control<HTMLTextAreaElement>('Description');
    act(() => description.focus());
    act(() => inputValue(description, 'Written, then Escape'));
    act(() => {
      description.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await settle();
    expect(onUpdate).toHaveBeenCalledWith('t1', { description: 'Written, then Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
