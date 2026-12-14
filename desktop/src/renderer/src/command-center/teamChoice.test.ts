import { expect, test } from 'vitest';
import { teamMembers } from './teamChoice';

const agents = [
  { id: 'l', name: 'Orchestrator', runtime: 'opencode', enabled: true },
  { id: 'b', name: 'Backend Engineering', runtime: 'opencode', enabled: true },
  { id: 'r', name: 'Code Review', runtime: 'opencode', enabled: true },
];

test('the roster has one lead, the ticked workers and the reviewer only once', () => {
  const members = teamMembers({ leadId: 'l', workerIds: ['b', 'r', 'l'], reviewerId: 'r' }, agents, [
    { id: 'v02-backend', name: 'Backend Engineering' } as never,
  ]);

  expect(members.map((m) => [m.agent_id, m.role, m.vertical])).toEqual([
    ['l', 'coordinator', ''],
    ['b', 'worker', 'v02-backend'],
    ['r', 'reviewer', ''],
  ]);
});
