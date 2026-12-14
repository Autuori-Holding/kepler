import { describe, expect, it } from 'vitest';
import type { Task } from '../../../shared/commandCenter';
import { buildLanes, filterBoard, nextStatus } from './hyperBoard';

const task = (over: Partial<Task>): Task => ({
  id: 't',
  key: 'SAL-1',
  title: 'Fix login',
  description: '',
  projectId: 'p1',
  status: 'todo',
  priority: 'medium',
  dependencyTaskIds: [],
  linkedRunIds: [],
  evidence: [],
  events: [],
  createdBy: 'u',
  createdAt: '2026-12-14T00:00:00Z',
  updatedAt: '2026-12-14T00:00:00Z',
  ...over,
});

const names = {
  agents: [{ id: 'z', name: 'Zed' }, { id: 'a', name: 'Ada' }] as never[],
  projects: [{ id: 'p1', name: 'salernos' }] as never[],
};

describe('board filter', () => {
  const tasks = [task({ id: '1' }), task({ id: '2', projectId: 'p2', key: 'ER-9', title: 'Docs', assigneeAgentId: 'a' })];

  it('matches every given field, and the query against title or key', () => {
    expect(filterBoard(tasks, { projectId: 'p2' }).map((t) => t.id)).toEqual(['2']);
    expect(filterBoard(tasks, { agentId: 'a', query: 'er-9' }).map((t) => t.id)).toEqual(['2']);
    expect(filterBoard(tasks, { query: ' LOGIN ' }).map((t) => t.id)).toEqual(['1']);
    expect(filterBoard(tasks, { projectId: 'p1', agentId: 'a' })).toEqual([]);
  });
});

describe('board lanes', () => {
  it('orders agent lanes by name with unassigned last, and cards by priority then freshness', () => {
    const lanes = buildLanes(
      [
        task({ id: 'u' }),
        task({ id: 'z', assigneeAgentId: 'z' }),
        task({ id: 'low', assigneeAgentId: 'a', priority: 'low' }),
        task({ id: 'old', assigneeAgentId: 'a', priority: 'high' }),
        task({ id: 'new', assigneeAgentId: 'a', priority: 'high', updatedAt: '2026-12-14T01:00:00Z' }),
        task({ id: 'd', assigneeAgentId: 'a', status: 'done' }),
      ],
      'agent',
      names,
    );
    expect(lanes.map((l) => l.label)).toEqual(['Ada', 'Zed', 'Unassigned']);
    expect(lanes[0]!.cells.todo.map((t) => t.id)).toEqual(['new', 'old', 'low']);
    expect([lanes[0]!.total, lanes[0]!.done]).toEqual([4, 1]);
    expect(lanes[0]!.cells.blocked).toEqual([]);
  });

  it('keeps priority order and leaves out empty priorities', () => {
    const lanes = buildLanes([task({ priority: 'low' }), task({ priority: 'critical' })], 'priority', names);
    expect(lanes.map((l) => l.label)).toEqual(['Critical', 'Low']);
  });
});

it('stops at both ends of the board', () => {
  expect(nextStatus('backlog', -1)).toBeNull();
  expect(nextStatus('done', 1)).toBeNull();
  expect(nextStatus('in_progress', 1)).toBe('in_review');
});
