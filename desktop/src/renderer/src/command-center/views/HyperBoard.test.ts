// @vitest-environment jsdom
// The board lets a card be added to the project chosen in the add form, even when the filter is on another one.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Project, UserPublic } from '../../../../shared/commandCenter';
import { HyperBoard } from './HyperBoard';

const projects = [
  { id: 'p1', key: 'ONE', name: 'One' },
  { id: 'p2', key: 'TWO', name: 'Two' },
] as unknown as Project[];

let host: HTMLDivElement;
let root: Root;

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const setValue = (element: HTMLInputElement | HTMLSelectElement, value: string): void => {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
};

const render = async (onCreate: ReturnType<typeof vi.fn>): Promise<void> => {
  act(() =>
    root.render(
      createElement(HyperBoard, {
        tasks: [],
        projects,
        agents: [] as Agent[],
        members: [] as UserPublic[],
        projectId: 'p2',
        onMove: vi.fn(async () => undefined),
        onCreate,
        onUpdate: vi.fn(async () => undefined),
        onDelete: vi.fn(async () => undefined),
      }),
    ),
  );
  await settle();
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

describe('HyperBoard add form', () => {
  it('keeps the project filter and creates in the project chosen in the add form', async () => {
    const onCreate = vi.fn(async () => 'n1');
    await render(onCreate);

    const filter = host.querySelector<HTMLSelectElement>('[aria-label="Filter by project"]')!;
    expect(filter.value).toBe('p2');
    const addProject = host.querySelector<HTMLSelectElement>('[aria-label="New task project"]')!;
    expect(addProject.value).toBe('p2');

    act(() => setValue(addProject, 'p1'));
    act(() => setValue(host.querySelector<HTMLInputElement>('[aria-label="New task title"]')!, 'Write the release note'));
    await settle();
    const add = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Add')!;
    expect(add.disabled).toBe(false);
    act(() => add.click());
    await settle();

    expect(onCreate).toHaveBeenCalledWith('p1', 'Write the release note');
    expect(filter.value).toBe('p2');
  });
});
