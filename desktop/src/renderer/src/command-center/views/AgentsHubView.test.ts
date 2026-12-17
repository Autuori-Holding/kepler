// @vitest-environment jsdom
// The Agents header keeps four primary tabs visible and folds the rest into More.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentsHubTab } from './AgentsHubView';

const { AgentsHubView } = await import('./AgentsHubView');

let host: HTMLDivElement;
let root: Root;

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

const render = async (activeTab: AgentsHubTab, onTabChange = vi.fn()): Promise<ReturnType<typeof vi.fn>> => {
  const runtime = {
    busy: false,
    canManage: false,
    canApprove: false,
    canGovern: false,
    herdrCatalog: [],
    herdrRuntime: null,
    herdrMachines: [],
    herdrSessions: [],
    herdrAgents: [],
    activePtyCount: 2,
    verticalCliBindings: {},
    governorSkills: [],
    governorCapabilities: [],
    storeMcpServers: [],
    storePlugins: [],
    repoStudyReports: [],
    realtimeConnected: true,
    storageStats: null,
    daemonState: null,
    mandates: [],
    readiness: null,
    signals: [],
    workflows: [],
    selectedPlanIdForRoute: '',
    setSelectedPlanIdForRoute: () => undefined,
    planRoutingPreview: [],
    gridVerticalId: '',
    setGridVerticalId: () => undefined,
    gridCliId: '',
    setGridCliId: () => undefined,
    gridModel: '',
    setGridModel: () => undefined,
    gridPrompt: '',
    setGridPrompt: () => undefined,
    broadcastText: '',
    setBroadcastText: () => undefined,
    tileInputs: {},
    setTileInputs: () => undefined,
    onSpawnParallelSquad: async () => undefined,
    onSpawnCustomGridPane: async () => undefined,
    onBroadcastAllPanes: async () => undefined,
    onStopAllPanes: async () => undefined,
    onSendTilePrompt: async () => undefined,
    onStopSession: async () => undefined,
    onCollectEvidence: async () => undefined,
    onRoutePlanToHerdr: async () => undefined,
    onRegisterHerdrCli: async () => undefined,
    onFocusHerdrSession: () => undefined,
    onFocusGridSession: () => undefined,
    onAuthorizeWorkflow: async () => undefined,
    onOpenMissionItem: () => undefined,
    onOpenMandates: () => undefined,
    onDaemonControl: async () => undefined,
    onCrashRecovery: async () => undefined,
    onRefreshMission: async () => undefined,
    onRefreshStore: async () => undefined,
  } as never;
  act(() =>
    root.render(
      createElement(AgentsHubView, {
        activeTab,
        onTabChange,
        agents: [],
        runs: [],
        verticals: [],
        plans: [],
        memoryEntries: [],
        projects: [],
        repositories: [],
        tasks: [],
        modelRoutes: [],
        runtime,
        onRefresh: async () => undefined,
        onToast: () => undefined,
      }),
    ),
  );
  await settle();
  return onTabChange;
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

describe('AgentsHubView navigation', () => {
  it('shows four primary tabs and keeps every other section in More', async () => {
    const onTabChange = await render('verticals');
    const tablist = host.querySelector('[role="tablist"][aria-label="Agent sections"]')!;
    const labels = [...tablist.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent?.replace(/\s*\d+$/, '').trim());
    expect(labels).toEqual(['Teams', 'Runs', 'Studio', 'Terminals']);
    const more = host.querySelector<HTMLSelectElement>('[aria-label="More agent sections"]')!;
    expect([...more.options].map((option) => option.textContent)).toEqual([
      'More',
      'Specialists (0)',
      'External agents (0)',
      'Edit teams',
      'CLIs (0/0)',
      'Market',
    ]);
    expect(more.value).toBe('verticals');

    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(more, 'teams');
      more.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onTabChange).toHaveBeenCalledWith('teams');
  });
});
