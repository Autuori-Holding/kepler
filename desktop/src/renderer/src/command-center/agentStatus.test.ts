import { expect, test } from 'vitest';
import type { HerdrSession, Project, Repository, Task } from '../../../shared/commandCenter';
import { agentNews, agentRows, projectState } from './agentStatus';

const now = Date.parse('2026-01-02T12:00:00Z');
const projects = [{ id: 'p', name: 'shop' }] as Project[];
const repositories = [{ id: 'r', projectId: 'p', localPath: '/work/shop' }] as Repository[];
const session = (id: string, state: string, extra: object = {}): HerdrSession =>
  ({ id, state, title: id, cliName: 'Claude Code', projectId: 'p', workingDirectory: '/elsewhere', ...extra }) as unknown as HerdrSession;

test('terminals and tasks fall into the states Herdr uses', () => {
  const rows = agentRows(
    [session('ask', 'awaiting_input'), session('run', 'running'), session('gone', 'stopped')],
    [{ id: 't', key: 'SHOP-1', title: 'Fix', projectId: 'p', status: 'in_review', updatedAt: '2026-01-02T11:00:00Z' } as Task],
    projects,
    repositories,
    [],
    now,
  );

  expect(rows.map((r) => [r.key, r.state])).toEqual([['t', 'waiting'], ['ask', 'waiting'], ['run', 'working']]);
  expect(projectState(rows, 'p')).toBe('waiting');
});

test('a terminal belongs to the project whose folder it is in, and to none otherwise', () => {
  const inside = session('in', 'running', { projectId: undefined, workingDirectory: '/work/shop/api' });
  const lookalike = session('out', 'running', { projectId: undefined, workingDirectory: '/work/shopping' });

  expect(agentRows([inside, lookalike], [], projects, repositories, [], now).map((r) => r.key)).toEqual(['in']);
});

test('old finished work leaves the list and only a change is news', () => {
  const old = session('old', 'completed', { lastActivityAt: '2025-12-01T00:00:00Z' });
  const fresh = session('new', 'completed', { lastActivityAt: '2026-01-02T11:59:00Z' });
  const rows = agentRows([old, fresh], [], projects, repositories, [], now);

  expect(rows.map((r) => r.key)).toEqual(['new']);
  expect(agentNews(new Map([['new', 'working']]), rows)).toHaveLength(1);
  expect(agentNews(new Map([['new', 'done']]), rows)).toHaveLength(0);
  expect(agentNews(new Map(), rows)).toHaveLength(0);
});
