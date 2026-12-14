// The control-plane side of the Brain notes proxy, built from the clients the desktop already has.
import type { TeamView } from '../shared/commandCenter';
import type { BrainNotesGateway } from './brainNotes';
import { findControlPlaneProjectId } from './brain/runPlan';
import { controlPlaneConfig } from './controlPlane';
import { controlPlaneClient, ControlPlaneClientError } from './controlPlaneClient';
import { getProjectTeamFromControlPlane } from './teamsProxy';

export const brainNotesGateway: BrainNotesGateway = {
  configured: () => controlPlaneConfig() !== null,
  projectId: async (projectName) => findControlPlaneProjectId(controlPlaneConfig()!, projectName),
  team: async (controlPlaneProjectId) => {
    const result = await getProjectTeamFromControlPlane(controlPlaneProjectId);
    if (!result || result.status === 404) return null;
    if (result.status !== 200) throw new ControlPlaneClientError('could not read the project team', result.status);
    const view = result.body as TeamView;
    const names = new Map((view.available_agents ?? []).map((agent) => [agent.id, agent.name]));
    return {
      teamId: view.team.id,
      agents: view.members
        .filter((member) => member.agent_id)
        .map((member) => ({
          id: member.agent_id,
          name: names.get(member.agent_id) ?? (member.vertical || member.agent_id),
          role: member.role,
        })),
    };
  },
  brain: (path, method, body) => controlPlaneClient.brain(path, method, body),
};
