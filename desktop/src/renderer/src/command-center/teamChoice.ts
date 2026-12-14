import type { EngineeringVertical, TeamAssignableAgent, TeamView } from '../../../shared/commandCenter';

export interface TeamChoice {
  leadId: string;
  workerIds: string[];
  reviewerId: string;
}

/** The roster the control plane stores: one lead, the ticked workers, at most one reviewer. */
export function teamMembers(choice: TeamChoice, agents: TeamAssignableAgent[], verticals: EngineeringVertical[]): TeamView['members'] {
  const vertical = (id: string): string => {
    const name = agents.find((a) => a.id === id)?.name;
    return verticals.find((v) => v.name === name)?.id ?? '';
  };
  const member = (agentId: string, role: TeamView['members'][number]['role']) => ({
    agent_id: agentId,
    role,
    vertical: vertical(agentId),
    budget_limit_cents: null,
  });
  return [
    member(choice.leadId, 'coordinator'),
    ...choice.workerIds.filter((id) => id !== choice.leadId && id !== choice.reviewerId).map((id) => member(id, 'worker')),
    ...(choice.reviewerId && choice.reviewerId !== choice.leadId ? [member(choice.reviewerId, 'reviewer')] : []),
  ];
}
