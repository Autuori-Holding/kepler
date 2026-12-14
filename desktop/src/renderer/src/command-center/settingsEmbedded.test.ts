// @vitest-environment jsdom
// The embedded views that Settings mounts must not throw when the workspace has no data yet.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GovernorView } from './views/GovernorView';
import { BenchView } from './views/BenchView';
import { DocumentsGovernanceView } from './views/DocumentsGovernanceView';

vi.mock('../../shared/integrations', async (original) => ({
  ...(await original<typeof import('../../shared/integrations')>()),
  getIntegrationsSource: () => null,
  useAgentsFrom: () => [],
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const user = { id: 'u1', name: 'Alex', email: 'c@example.com', role: 'owner' } as never;
const common = {
  projects: [], verticals: [], repositories: [], documents: [], memoryEntries: [],
  modelRoutes: [], members: [], integrations: [], policies: [], budgets: [], auditLogs: [],
  currentUser: user, onRefresh: async () => {}, onToast: () => {},
};

describe('embedded settings views', () => {
  it('mounts GovernorView models', () => {
    expect(() => {
      act(() => root.render(createElement(GovernorView, { ...common, section: 'models', hideHeader: true } as never)));
    }).not.toThrow();
  });

  it('mounts GovernorView governance', () => {
    expect(() => {
      act(() => root.render(createElement(GovernorView, { ...common, section: 'governance', hideHeader: true } as never)));
    }).not.toThrow();
  });

  it('mounts BenchView', () => {
    expect(() => {
      act(() => root.render(createElement(BenchView, { embedded: true } as never)));
    }).not.toThrow();
  });

  it('mounts DocumentsGovernanceView router', () => {
    expect(() => {
      act(() => root.render(createElement(DocumentsGovernanceView, {
        ...common, mode: 'governance', forcedGovTab: 'router', hideGovTabs: true, hideHeader: true,
      } as never)));
    }).not.toThrow();
  });

  it('mounts DocumentsGovernanceView policies', () => {
    expect(() => {
      act(() => root.render(createElement(DocumentsGovernanceView, {
        ...common, mode: 'governance', allowedGovTabs: ['policies', 'audit', 'team'], hideHeader: true,
      } as never)));
    }).not.toThrow();
  });
});
