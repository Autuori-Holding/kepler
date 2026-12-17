// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runAction = vi.hoisted(() => vi.fn(async () => 'p1'));
vi.mock('../appActions', async (orig) => {
  const actual = await orig<typeof import('../appActions')>();
  return { ...actual, runAction };
});

const { AppActionCard } = await import('./AppActionCard');

let host: HTMLDivElement;
let root: Root;
const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  localStorage.clear();
  runAction.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('AppActionCard', () => {
  it('runs a chat-authorized action directly, with no click', async () => {
    const onDone = vi.fn();
    act(() =>
      root.render(
        createElement(AppActionCard, {
          turnId: 't1',
          actions: [{ do: 'create_project', name: 'shop', agents: ['Frontend Engineering'] }],
          projects: [],
          verticals: [],
          onDone,
        }),
      ),
    );
    await settle();
    expect(runAction).toHaveBeenCalledWith({ do: 'create_project', name: 'shop', agents: ['Frontend Engineering'] }, [], []);
    expect(onDone).toHaveBeenCalledWith('p1');
    expect(host.querySelector('button')).toBeNull();
    expect(localStorage.getItem('kepler.actions.done')).toContain('t1');
  });

  it('runs ordinary automations through the Orchestrator and waits only for human-first ones', async () => {
    const onDone = vi.fn();
    const actions = [
      { do: 'add_automation' as const, project: 'shop', name: 'Sweep', prompt: 'look', human_first: false },
      { do: 'add_automation' as const, project: 'shop', name: 'Check', prompt: 'look', human_first: true },
    ];
    act(() => root.render(createElement(AppActionCard, { turnId: 't2', actions, projects: [], verticals: [], onDone })));
    await settle();
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(runAction).toHaveBeenCalledWith(actions[0], [], []);
    const button = host.querySelector('button');
    expect(button?.textContent).toBe('Confirm');
    act(() => button!.click());
    await settle();
    expect(runAction).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledWith('p1');
    expect(host.querySelector('button')).toBeNull();
  });
});
