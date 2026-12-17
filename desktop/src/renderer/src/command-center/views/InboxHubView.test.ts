// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval, ClosedLoopWorkflow, HerdrSession, Project, Task, TeamNotification, UserPublic } from '../../../../shared/commandCenter';
import { needsYouEntries } from './InboxHubView';

const decideApproval = vi.hoisted(() => vi.fn());
vi.mock('../apiClient', () => ({ api: { decideApproval } }));

const { InboxHubView } = await import('./InboxHubView');

const user = { id: 'u1', name: 'Ada', role: 'owner', email: 'ada@example.test', organizationId: 'o1', teamIds: [], status: 'active', createdAt: '2026-01-01T00:00:00Z' } as unknown as UserPublic;
const projects = [{ id: 'p1', key: 'KEP', name: 'Kepler' }] as unknown as Project[];
const approval = { id: 'a1', title: 'Deploy API', type: 'deployment', resource: 'prod', requesterName: 'Mara', requesterType: 'agent', riskLevel: 'high', context: '', rationale: '', evidence: [], status: 'pending', createdAt: '2026-12-14T01:00:00Z' } as unknown as Approval;
const workflow = { id: 'w1', title: 'Fix CI', currentStage: 'awaiting_authorization', repositoryFullName: 'autcir/kepler', approvalId: 'a1', stageHistory: [], updatedAt: '2026-12-14T01:05:00Z' } as unknown as ClosedLoopWorkflow;
const task = (id: string, key: string, status: Task['status']): Task => ({
  id,
  key,
  title: `Task ${key}`,
  description: '',
  projectId: 'p1',
  status,
  priority: 'medium',
  dependencyTaskIds: [],
  linkedRunIds: [],
  evidence: [],
  events: [],
  createdBy: 'u1',
  createdAt: '2026-12-14T00:00:00Z',
  updatedAt: '2026-12-14T02:00:00Z',
});
const session = (id: string, state: HerdrSession['state']) =>
  ({ id, title: `Session ${id}`, state, projectId: 'p1', cliId: 'claude-code', cliName: 'Claude Code', workingDirectory: '/work', terminalBuffer: [], executionMode: 'live_herdr_cli', updatedAt: '2026-12-14T03:00:00Z' }) as unknown as HerdrSession;

let host: HTMLDivElement;
let root: Root;
const onRefresh = vi.fn(async () => undefined);
const onRefreshMission = vi.fn(async () => undefined);
const onOpenTask = vi.fn();
const onToast = vi.fn();

const runtime = {
  busy: false,
  canApprove: true,
  workflows: [workflow],
  signals: [],
  herdrSessions: [session('s1', 'awaiting_input'), session('s2', 'disconnected'), session('s3', 'running')],
  onRefreshMission,
  onOpenMissionItem: vi.fn(),
  onAuthorizeWorkflow: vi.fn(async () => undefined),
  onOpenMandates: vi.fn(),
} as never;

const render = async (notifications: TeamNotification[] = []): Promise<void> => {
  act(() =>
    root.render(
      createElement(InboxHubView, {
        activeTab: 'queue',
        onTabChange: () => undefined,
        approvals: [approval],
        incidents: [],
        notifications,
        projects,
        tasks: [task('t1', 'KEP-1', 'blocked'), task('t2', 'KEP-2', 'in_review'), task('t3', 'KEP-3', 'in_progress')],
        currentUser: user,
        runtime,
        onRefresh,
        onOpenTask,
        onToast,
      }),
    ),
  );
  await settle();
};

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  decideApproval.mockReset();
  decideApproval.mockResolvedValue({ approval: { ...approval, status: 'approved' } });
  onRefresh.mockClear();
  onRefreshMission.mockClear();
  onOpenTask.mockClear();
  onToast.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Needs you queue', () => {
  it('orders pending decisions before tasks and waiting sessions', () => {
    const entries = needsYouEntries(
      [approval],
      [workflow],
      [task('t1', 'KEP-1', 'blocked'), task('t2', 'KEP-2', 'in_review'), task('t3', 'KEP-3', 'done')],
      [session('s1', 'awaiting_input'), session('s2', 'running')],
      projects,
    );
    expect(entries.map((entry) => `${entry.kind}:${entry.id}`)).toEqual([
      'decision:a1',
      'decision:w1',
      'task:t1',
      'task:t2',
      'session:s1',
    ]);
  });

  it('renders one Needs you tab, shows context and approves a pending approval', async () => {
    await render();
    const tabs = host.querySelector('[role="tablist"][aria-label="Inbox sections"]')!;
    expect(tabs.textContent).toContain('Needs you');
    expect(tabs.textContent).toContain('Alerts');
    expect(tabs.textContent).toContain('Incidents');
    const queue = host.querySelector('[aria-label="Needs you"]')!;
    expect(queue.textContent).toContain('Deploy API');
    expect(queue.textContent).toContain('KEP-1');
    expect(queue.textContent).toContain('Session s1');
    expect(queue.textContent).not.toContain('Task KEP-3');

    const approve = [...queue.querySelectorAll('button')].find((button) => button.textContent?.includes('Approve'))!;
    act(() => approve.click());
    await settle();
    expect(decideApproval).toHaveBeenCalledWith('a1', { decision: 'approved' });
    expect(onRefresh).toHaveBeenCalled();
    expect(onRefreshMission).toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('Approval approved');
  });

  it('deep-links a blocked task to its inspector', async () => {
    await render();
    const queue = host.querySelector('[aria-label="Needs you"]')!;
    const row = [...queue.querySelectorAll('.kp-needs-you-row')].find((item) => item.textContent?.includes('KEP-1'))!;
    const open = [...row.querySelectorAll('button')].find((button) => button.textContent?.includes('Open task'))!;
    act(() => open.click());
    expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ id: 't1' }));
  });
});
