import { expect, test } from 'vitest';
import type { TeamView } from '../../../shared/commandCenter';
import { organisationGroups, rosterGroups } from './teamRoster';

test('a team is grouped lead, workers, then reviewers, with names', () => {
  const view = {
    team: { id: 't', project_id: 'p', current_version: 1 },
    members: [
      { agent_id: 'b', role: 'worker', vertical: 'v02-backend', budget_limit_cents: null },
      { agent_id: 'm', role: 'monitor', vertical: 'v12-release', budget_limit_cents: null },
      { agent_id: 'c', role: 'coordinator', vertical: 'v01-architecture', budget_limit_cents: null },
    ],
    available_agents: [{ id: 'b', name: 'Backend Engineering', runtime: 'opencode', enabled: true }],
  } as TeamView;

  const groups = rosterGroups(view, []);

  expect(groups.map((g) => g.title)).toEqual(['Lead', 'Workers', 'Review and release']);
  expect(groups[1]!.members[0]).toMatchObject({ name: 'Backend Engineering', roleLabel: 'Worker', runtime: 'opencode' });
  expect(groups[2]!.members[0]).toMatchObject({ name: 'v12-release', roleLabel: 'Monitor' });
});

test('without a project the agents are listed as ready, with their mission', () => {
  const groups = organisationGroups(
    [{ id: 'b', name: 'Backend Engineering', runtime: 'opencode', enabled: true }],
    [{ id: 'v02-backend', name: 'Backend Engineering', mission: 'Own the server.' } as never],
  );

  expect(groups).toHaveLength(1);
  expect(groups[0]!.members[0]).toMatchObject({ roleLabel: 'Ready', vertical: 'v02-backend', mission: 'Own the server.' });
  expect(organisationGroups([], [])).toEqual([]);
});
