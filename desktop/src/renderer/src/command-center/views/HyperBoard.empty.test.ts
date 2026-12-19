// @vitest-environment jsdom
// A workspace with no project opens the board on a way forward, not on a disabled form.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HyperBoard } from './HyperBoard';

let host: HTMLDivElement;
let root: Root;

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

const render = (projects: unknown[], onNewProject?: () => void): void => {
  const noop = async (): Promise<void> => undefined;
  act(() =>
    root.render(
      createElement(HyperBoard, {
        tasks: [],
        projects,
        agents: [],
        members: [],
        onMove: noop,
        onCreate: async () => 't1',
        onUpdate: noop,
        onDelete: noop,
        onNewProject,
      } as unknown as Parameters<typeof HyperBoard>[0]),
    ),
  );
};

describe('empty board', () => {
  it('offers to create the first project and opens the dialog', () => {
    const onNewProject = vi.fn();
    render([], onNewProject);
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Create a project'));
    expect(button).toBeTruthy();
    act(() => button?.click());
    expect(onNewProject).toHaveBeenCalledTimes(1);
  });

  it('keeps the short hint when a project exists but has no cards', () => {
    render([{ id: 'p1', name: 'Alpha' }], vi.fn());
    expect(host.textContent).toContain('No cards yet');
    expect(host.textContent).not.toContain('Create a project');
  });
});
