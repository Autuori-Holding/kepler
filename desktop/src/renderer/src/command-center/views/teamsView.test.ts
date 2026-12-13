// @vitest-environment jsdom
// The Teams screen mounts a project's pinned roster from the control plane. These render the real view:
// the cards, the role filter, and the two answers that are not a roster (501 and 404).
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Project, TeamView } from '../../../../shared/commandCenter';

const getProjectTeam = vi.hoisted(() => vi.fn());
const updateProjectTeam = vi.hoisted(() => vi.fn());

vi.mock('../apiClient', () => {
  class ApiError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return { ApiError, api: { getProjectTeam, updateProjectTeam } };
});

const { ApiError } = await import('../apiClient');
const { TeamsView } = await import('./TeamsView');

const project = { id: '11111111-1111-1111-1111-111111111111', name: 'Kepler', key: 'KEP' } as unknown as Project;
const agents = [{ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Mara Quinn' }] as unknown as Agent[];

const team: TeamView = {
  team: {
    id: 'team-1',
    project_id: project.id,
    current_version: 4,
  },
  members: [
    { agent_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', role: 'coordinator', vertical: 'ops', budget_limit_cents: 125000 },
    { agent_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', role: 'worker', vertical: '', budget_limit_cents: 0 },
    { agent_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', role: 'reviewer', vertical: 'security', budget_limit_cents: 5000 },
  ],
  available_agents: [
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Mara Quinn', runtime: 'claude_code', model: 'sonnet', enabled: true },
    { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Ivo Park', runtime: 'opencode', model: 'qwen', enabled: true },
    { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', name: 'Rhea Stone', runtime: 'codex', model: 'gpt', enabled: true },
  ],
};

let host: HTMLDivElement;
let root: Root;

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

const render = async (projects: Project[] = [project]): Promise<void> => {
  act(() => root.render(createElement(TeamsView, { projects, agents })));
  await settle();
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no layout, so the segmented control's observer is a no-op here.
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  getProjectTeam.mockReset();
  updateProjectTeam.mockReset();
});

describe('project team view', () => {
  it('shows the pinned version and one card per member, with role, budget and agent id', async () => {
    getProjectTeam.mockResolvedValue(team);
    await render();

    expect(getProjectTeam).toHaveBeenCalledWith(project.id);
    expect(host.textContent).toContain('Team v4');
    expect(host.textContent).toContain('Mara Quinn');
    expect(host.textContent).toContain('Coordinator');
    expect(host.textContent).toContain('Reviewer');
    expect(host.textContent).toContain('€1,250.00');
    expect(host.textContent).toContain('€0.00');
    expect(host.querySelectorAll('.kp-team-card')).toHaveLength(3);
    // No vertical on one member: the card says so instead of leaving the line empty.
    expect(host.querySelectorAll('.kp-team-card')[1].textContent).toContain('No vertical assigned');
  });

  it('narrows the roster to one role and back to everyone', async () => {
    getProjectTeam.mockResolvedValue(team);
    await render();

    const options = [...host.querySelectorAll<HTMLButtonElement>('.ui-seg__opt')];
    const worker = options.find((option) => option.textContent?.includes('Worker'));
    expect(worker).toBeTruthy();

    act(() => worker!.click());
    expect(host.querySelectorAll('.kp-team-card')).toHaveLength(1);
    expect(host.textContent).toContain('Worker');
    expect(host.textContent).not.toContain('Mara Quinn');

    const all = options.find((option) => option.textContent?.includes('All'));
    act(() => all!.click());
    expect(host.querySelectorAll('.kp-team-card')).toHaveLength(3);
  });

  it('opens the builder and persists a new immutable team version', async () => {
    getProjectTeam.mockResolvedValue(team);
    updateProjectTeam.mockResolvedValue({
      ...team,
      team: { ...team.team, current_version: 5 },
    });
    await render();

    const edit = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Edit roster'));
    expect(edit).toBeTruthy();
    act(() => edit!.click());

    expect(host.textContent).toContain('Team builder');
    expect(host.querySelectorAll('.kp-team-editor-row')).toHaveLength(3);

    const save = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Save new version'));
    expect(save).toBeTruthy();
    await act(async () => {
      save!.click();
      await Promise.resolve();
    });

    expect(updateProjectTeam).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({
        note: 'Roster updated by project owner',
        members: team.members,
      }),
    );
    expect(host.textContent).toContain('Team v5');
    expect(host.textContent).toContain('Saved team version 5.');
    expect(host.textContent).not.toContain('Team builder');
  });

  it('blocks saving a roster that has no coordinator', async () => {
    getProjectTeam.mockResolvedValue(team);
    await render();

    const edit = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Edit roster'));
    act(() => edit!.click());

    const removeCoordinator = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Mara Quinn"]');
    expect(removeCoordinator).toBeTruthy();
    act(() => removeCoordinator!.click());

    const save = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Save new version'));
    act(() => save!.click());
    expect(updateProjectTeam).not.toHaveBeenCalled();
    expect(host.textContent).toContain('exactly one coordinator');
  });

  it('says the control plane is not configured on a 501', async () => {
    getProjectTeam.mockRejectedValue(new ApiError(501, 'no control plane'));
    await render();

    expect(host.textContent).toContain('Control plane not configured');
    expect(host.querySelectorAll('.kp-team-card')).toHaveLength(0);
  });

  it('says the project has no roster on a 404', async () => {
    getProjectTeam.mockRejectedValue(new ApiError(404, 'no team'));
    await render();

    expect(host.textContent).toContain('No team for this project yet');
  });

  it('asks for a project before it asks for a team', async () => {
    await render([]);

    expect(getProjectTeam).not.toHaveBeenCalled();
    expect(host.textContent).toContain('No projects yet');
  });
});
