import { describe, expect, it, vi } from 'vitest';
import { agentMenu, projectMenu, teamMenu, type ContextActions, type ContextTeams } from './contextMenu';
import type { MenuNode } from './cascadeMenu';

const actions = (): ContextActions => ({ selectProject: vi.fn(), selectAgent: vi.fn(), open: vi.fn() });
const teams: ContextTeams = {
  p1: [
    { agentId: 'dev', name: 'Programmer', role: 'worker', runtime: 'claude_code' },
    { agentId: 'arc', name: 'Architect', role: 'coordinator' },
  ],
  p2: null,
};
const byId = (nodes: MenuNode[], id: string) => nodes.find((node) => node.id === id)!;

describe('context menus', () => {
  it('lists members by role, coordinators first, each with its own actions', () => {
    const acts = actions();
    const nodes = agentMenu('p1', teams, 'dev', acts);
    expect(nodes.map((node) => [node.section, node.label])).toEqual([
      ['Coordinators', 'Architect'],
      ['Workers', 'Programmer'],
      ['Add', 'Agent market'],
      ['Add', 'New agent'],
      ['Add', 'Skills and plugins market'],
    ]);
    expect(byId(nodes, 'p1:dev').checked).toBe(true);
    byId(byId(nodes, 'p1:dev').children!, 'p1:dev:brain').onSelect!();
    expect(acts.open).toHaveBeenCalledWith({ kind: 'brain', scope: 'agent', projectId: 'p1', agentId: 'dev' });
  });

  it('offers team setup when a project has no team, and says when it is still loading', () => {
    expect(teamMenu('p2', teams, actions())[0]!.label).toBe('Set up a team');
    expect(teamMenu('p3', teams, actions())[0]!.label).toBe('Loading team…');
  });

  it('nests each project with its own actions and team', () => {
    const acts = actions();
    const nodes = projectMenu([{ id: 'p1', name: 'Shop' }, { id: 'p2', name: 'Gym' }], teams, 'p1', acts);
    expect(nodes.map((node) => node.label)).toEqual(['Shop', 'Gym', 'New project']);
    expect(byId(nodes, 'p1').checked).toBe(true);
    byId(byId(nodes, 'p2').children!, 'p2:switch').onSelect!();
    expect(acts.selectProject).toHaveBeenCalledWith('p2');
  });
});
