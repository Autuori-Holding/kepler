// The Brain drawn as the project it belongs to: the project in the middle, its team, one point per agent,
// and every note around the one it belongs to.
export interface TreePoint {
  x: number;
  y: number;
}

export const PROJECT_HUB = 'hub:project';
export const TEAM_HUB = 'hub:team';
export const agentHub = (agentId: string): string => `hub:agent:${agentId}`;

export interface TreeNote {
  id: string;
  scope: 'owner' | 'team' | 'project' | 'agent';
  scopeId?: string;
}

const GOLDEN_ANGLE = 2.39996;

export function brainTree(
  agentIds: string[],
  hasTeam: boolean,
  notes: TreeNote[],
  size: { width: number; height: number },
): Map<string, TreePoint> {
  const centre = { x: size.width / 2, y: size.height / 2 };
  const result = new Map<string, TreePoint>([[PROJECT_HUB, centre]]);
  if (hasTeam) result.set(TEAM_HUB, { x: centre.x, y: centre.y - size.height * 0.17 });
  agentIds.forEach((id, index) => {
    // Half a step off the top, so no agent sits on the line between the project and its team.
    const angle = -Math.PI / 2 + ((index + 0.5) * 2 * Math.PI) / agentIds.length;
    result.set(agentHub(id), { x: centre.x + size.width * 0.37 * Math.cos(angle), y: centre.y + size.height * 0.35 * Math.sin(angle) });
  });

  const seen = new Map<string, number>();
  for (const note of notes) {
    const own = note.scope === 'agent' ? agentHub(note.scopeId ?? '') : note.scope === 'team' ? TEAM_HUB : PROJECT_HUB;
    // The owner's notes are not the project's: they gather in the top left corner.
    const hub = note.scope === 'owner' ? { x: size.width * 0.14, y: size.height * 0.16 } : (result.get(own) ?? centre);
    const key = note.scope === 'owner' ? 'owner' : own;
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    const radius = 46 + 9 * index;
    const angle = Math.PI / 2 + index * GOLDEN_ANGLE;
    result.set(note.id, {
      x: Math.max(24, Math.min(size.width - 24, hub.x + radius * Math.cos(angle))),
      y: Math.max(24, Math.min(size.height - 24, hub.y + radius * Math.sin(angle))),
    });
  }
  return result;
}
