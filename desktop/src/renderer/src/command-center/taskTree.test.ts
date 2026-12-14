import { describe, expect, it } from 'vitest';
import { buildTaskTree, dependencyTree, filterTasks, type TreeTask } from './taskTree';

const task = (id: string, projectId: string, assigneeAgentId?: string, status = 'todo', dependencyTaskIds: string[] = []): TreeTask =>
  ({ id, projectId, assigneeAgentId, status, dependencyTaskIds });

const projects = [{ id: 'p1', name: 'Shop' }, { id: 'p2', name: 'Gym' }];
const agents = [{ id: 'arc', name: 'Architect' }, { id: 'dev', name: 'Programmer' }];
const teams = { p1: [{ agent_id: 'dev', role: 'worker' }, { agent_id: 'arc', role: 'coordinator' }, { agent_id: 'ghost', role: 'reviewer' }] };
const tasks = [
  task('t1', 'p1', 'dev', 'in_progress', ['t2']),
  task('t2', 'p1', 'arc', 'done', ['t3']),
  task('t3', 'p1', undefined, 'todo', ['t1', 'nope']),
  task('t4', 'p1', 'outsider'),
  task('t5', 'p2', 'dev'),
];

describe('buildTaskTree', () => {
  const [shop, gym] = buildTaskTree(projects, agents, teams, tasks);
  it('counts per project', () => {
    expect(shop).toMatchObject({ key: 'p:p1', label: 'Shop', count: 4, open: 3, filter: { projectId: 'p1' } });
    expect(gym).toMatchObject({ key: 'p:p2', label: 'Gym', count: 1, open: 1 });
  });
  it('orders roles, names agents and collects the unassigned', () => {
    expect(shop!.children.map((c) => [c.key, c.label, c.count])).toEqual([
      ['p:p1/r:coordinator', 'Coordinators', 1],
      ['p:p1/r:worker', 'Workers', 1],
      ['p:p1/r:reviewer', 'Reviewers', 0],
      ['p:p1/unassigned', 'Unassigned', 2],
    ]);
    expect(shop!.children[1]!.children).toEqual([
      { key: 'p:p1/a:dev', label: 'Programmer', count: 1, open: 1, filter: { projectId: 'p1', agentId: 'dev' }, children: [] },
    ]);
    expect(shop!.children[2]!.children[0]!.label).toBe('ghost');
    expect(shop!.children[3]!.filter).toEqual({ projectId: 'p1', agentId: '' });
  });
  it('lists a project without a team under Unassigned', () => {
    expect(gym!.children.map((c) => c.label)).toEqual(['Unassigned']);
  });
});

describe('filterTasks', () => {
  const ids = (filter: Parameters<typeof filterTasks>[1]) => filterTasks(tasks, filter, teams).map((t) => t.id);
  it('filters by project, role, agent and unassigned', () => {
    expect(ids({})).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(ids({ projectId: 'p1' })).toEqual(['t1', 't2', 't3', 't4']);
    expect(ids({ projectId: 'p1', role: 'worker' })).toEqual(['t1']);
    expect(ids({ projectId: 'p1', agentId: 'arc' })).toEqual(['t2']);
    expect(ids({ projectId: 'p1', agentId: '' })).toEqual(['t3', 't4']);
  });
});

describe('dependencyTree', () => {
  it('follows dependencies and stops on cycles and unknown ids', () => {
    const tree = dependencyTree(tasks, 't1');
    expect(tree.map((n) => n.task.id)).toEqual(['t2']);
    expect(tree[0]!.children.map((n) => n.task.id)).toEqual(['t3']);
    expect(tree[0]!.children[0]!.children).toEqual([]);
    expect(dependencyTree(tasks, 'missing')).toEqual([]);
  });
});
