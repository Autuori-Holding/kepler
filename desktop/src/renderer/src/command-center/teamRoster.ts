import type { EngineeringVertical, TeamAssignableAgent, TeamView } from '../../../shared/commandCenter';

export interface RosterMember {
  id: string;
  name: string;
  vertical: string;
  roleLabel: string;
  runtime: string;
  model: string;
  enabled: boolean;
  mission: string;
}

export interface RosterGroup {
  title: string;
  members: RosterMember[];
}

const ROLES: Array<{ title: string; label: string; match: (role: string) => boolean }> = [
  { title: 'Lead', label: 'Lead', match: (role) => role === 'coordinator' },
  { title: 'Workers', label: 'Worker', match: (role) => role === 'worker' },
  { title: 'Review and release', label: 'Reviewer', match: () => true },
];

/** Before any project exists, the agents that are ready to work, each with what it is for. */
export function organisationGroups(agents: TeamAssignableAgent[], verticals: EngineeringVertical[]): RosterGroup[] {
  const members = agents.map((agent) => {
    const vertical = verticals.find((v) => v.name === agent.name);
    return {
      id: agent.id,
      name: agent.name,
      vertical: vertical?.id ?? '',
      roleLabel: agent.enabled ? 'Ready' : 'Turned off',
      runtime: agent.runtime,
      model: agent.model ?? '',
      enabled: agent.enabled,
      mission: vertical?.mission ?? '',
    };
  });
  members.sort((a, b) => a.name.localeCompare(b.name));
  return members.length > 0 ? [{ title: 'Your agents', members }] : [];
}

/** The members of a team grouped by what they do, lead first, with names instead of ids. */
export function rosterGroups(view: TeamView, verticals: EngineeringVertical[]): RosterGroup[] {
  const agents = new Map((view.available_agents ?? []).map((agent) => [agent.id, agent]));
  const groups: RosterGroup[] = ROLES.map((role) => ({ title: role.title, members: [] }));
  for (const member of view.members) {
    const index = ROLES.findIndex((role) => role.match(member.role));
    const agent = agents.get(member.agent_id);
    const vertical = verticals.find((v) => v.id === member.vertical || v.code === member.vertical);
    const role = String(member.role);
    groups[index]!.members.push({
      id: member.agent_id,
      name: agent?.name ?? vertical?.name ?? member.vertical,
      vertical: member.vertical,
      roleLabel: index === 2 ? role.charAt(0).toUpperCase() + role.slice(1) : ROLES[index]!.label,
      runtime: agent?.runtime ?? 'unknown',
      model: agent?.model ?? '',
      enabled: agent?.enabled ?? true,
      mission: vertical?.mission ?? '',
    });
  }
  for (const group of groups) group.members.sort((a, b) => a.name.localeCompare(b.name));
  return groups.filter((group) => group.members.length > 0);
}
