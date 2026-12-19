// @vitest-environment jsdom
// The Market opens as a short overview: one row per group with its count, nothing unrolled.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../useAgentStore', () => ({
  isBuiltInSpecialist: () => false,
  useAgentStore: () => ({
    rows: [{ key: 'a1', name: 'Backend Engineering', description: 'Owns the server', agent: { id: 'a1' } }],
    instructions: async () => '',
    add: async () => undefined,
    remove: async () => undefined,
  }),
}));

import { MarketSections } from './MarketSections';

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

const cards = [{ key: 'p1', kind: 'installed_plugin' as const }];

const render = (query = ''): void => {
  act(() =>
    root.render(
      createElement(MarketSections, {
        scope: 'installed',
        query,
        cards,
        renderCard: (card: { key: string }) => createElement('div', { key: card.key, 'data-card': card.key }, 'Plugin card'),
        loading: false,
        skills: [],
        mcpServers: [],
        onRefreshStore: async () => undefined,
        onAddPlugin: () => undefined,
        onToast: () => undefined,
        canGovern: true,
        onManageRules: () => undefined,
        onManageMcp: () => undefined,
      } as unknown as Parameters<typeof MarketSections>[0]),
    ),
  );
};

describe('Market sections', () => {
  it('opens with every group closed', () => {
    render();
    expect(host.querySelector('[data-card]')).toBeNull();
    expect(host.textContent).toContain('Plugins');
    expect(host.textContent).toContain('Agents');
  });

  it('opens a group on click and opens every group while searching', () => {
    render();
    const header = [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Plugins'));
    act(() => header?.click());
    expect(host.querySelector('[data-card]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    render('plugin');
    expect(host.querySelector('[data-card]')).not.toBeNull();
  });
});
