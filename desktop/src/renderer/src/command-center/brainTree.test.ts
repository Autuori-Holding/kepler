import { expect, test } from 'vitest';
import { agentHub, brainTree, PROJECT_HUB, TEAM_HUB } from './brainTree';

const size = { width: 800, height: 600 };

test('a project with no notes still shows its team and every agent', () => {
  const tree = brainTree(['a', 'b', 'c'], true, [], size);

  expect([...tree.keys()]).toEqual([PROJECT_HUB, TEAM_HUB, agentHub('a'), agentHub('b'), agentHub('c')]);
  expect(tree.get(PROJECT_HUB)).toEqual({ x: 400, y: 300 });
});

test("an agent's note sits next to that agent and inside the canvas", () => {
  const tree = brainTree(['a', 'b'], false, [{ id: 'n', scope: 'agent', scopeId: 'b' }], size);
  const note = tree.get('n')!;
  const away = (hub: string): number => Math.hypot(note.x - tree.get(hub)!.x, note.y - tree.get(hub)!.y);

  expect(away(agentHub('b'))).toBeLessThan(away(agentHub('a')));
  expect(away(agentHub('b'))).toBeLessThan(away(PROJECT_HUB));
  expect(note.x).toBeGreaterThanOrEqual(24);
  expect(note.x).toBeLessThanOrEqual(776);
});
