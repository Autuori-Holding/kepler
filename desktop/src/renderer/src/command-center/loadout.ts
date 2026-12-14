// The skills and plugins an agent carries on one project. They are written into the instructions of a
// copy of the agent for that project, so what is ticked on screen is the text the model receives.
import type { AgentSkill, TeamAssignableAgent } from '../../../shared/commandCenter';
import type { InstalledPlugin } from '../../../shared/storeCatalog';

export interface Loadout {
  skills: string[];
  plugins: string[];
}

export interface ProjectCopy extends Loadout {
  base: string;
  project: string;
}

const MARK = '\n<!-- kepler:loadout ';
/** The control plane refuses longer instructions. */
export const INSTRUCTIONS_MAX = 40_000;

/** Null for an agent installed from the Market; filled for a copy made for one project. */
export function readCopy(agent: Pick<TeamAssignableAgent, 'system_prompt'>): ProjectCopy | null {
  const line = agent.system_prompt?.split(MARK)[1]?.split(' -->')[0];
  if (!line) return null;
  try {
    const value = JSON.parse(line) as Partial<ProjectCopy>;
    if (typeof value.base !== 'string' || typeof value.project !== 'string') return null;
    return { base: value.base, project: value.project, skills: value.skills ?? [], plugins: value.plugins ?? [] };
  } catch {
    return null;
  }
}

/** Names are unique in an organisation: a copy carries its project. */
export const copyName = (base: TeamAssignableAgent, project: string): string => `${base.name} · ${project}`.slice(0, 100);

/** The name a screen shows: the one of the agent the copy was made from. */
export function shownName(agent: TeamAssignableAgent, agents: TeamAssignableAgent[]): string {
  const copy = readCopy(agent);
  return (copy && agents.find((a) => a.id === copy.base)?.name) || agent.name;
}

export const installedAgents = (agents: TeamAssignableAgent[]): TeamAssignableAgent[] => agents.filter((agent) => !readCopy(agent));

const clean = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export function copySlug(base: TeamAssignableAgent, projectId: string): string {
  const stem = clean(base.slug?.replace(/^catalog-/, '') || base.id.slice(0, 8)).slice(0, 80);
  return `catalog-${stem}-p-${clean(projectId).slice(-12)}`;
}

export const agentSlug = (name: string): string => `catalog-my-${clean(name).slice(0, 80)}`;

/** The base agent's instructions, then each chosen skill in full and each plugin by name. */
export function composeInstructions(
  base: TeamAssignableAgent,
  projectId: string,
  loadout: Loadout,
  skills: AgentSkill[],
  plugins: InstalledPlugin[],
  role = '',
): string {
  const chosenSkills = skills.filter((skill) => loadout.skills.includes(skill.slug));
  const chosenPlugins = plugins.filter((plugin) => loadout.plugins.includes(plugin.id));
  const parts = [base.system_prompt?.trim() || `You are ${base.name}. ${role}`.trim()];
  if (chosenSkills.length) {
    parts.push('## Skills chosen for this project', ...chosenSkills.map((skill) => `### ${skill.name}\n${skill.markdownBody.trim()}`));
  }
  if (chosenPlugins.length) {
    parts.push('## Plugins chosen for this project', chosenPlugins.map((plugin) => `- ${plugin.name}: ${plugin.description}`).join('\n'));
  }
  const marker: ProjectCopy = { base: base.id, project: projectId, skills: chosenSkills.map((s) => s.slug), plugins: chosenPlugins.map((p) => p.id) };
  const text = `${parts.join('\n\n')}${MARK}${JSON.stringify(marker)} -->`;
  if (text.length > INSTRUCTIONS_MAX) {
    throw new Error(`${base.name}: the chosen skills are too long (${text.length} of ${INSTRUCTIONS_MAX} characters). Remove one.`);
  }
  return text;
}
