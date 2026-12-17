// Changes to the app that the Orchestrator proposes with `ACTION: {…}` lines. When the owner asked for
// them in chat they run directly, through the same calls as the buttons; only human-first automations wait
// for the owner's confirmation. Automations that are not human-first launch through the Orchestrator so the
// CEO can judge and check every run.
import type { EngineeringVertical, Project, TeamAssignableAgent } from '../../../shared/commandCenter';
import { api, ApiError } from './apiClient';
import { addShapes, readElements, readRows, type BoardShape } from './boardModel';
import { teamMembers } from './teamChoice';

export type AppAction =
  | { do: 'create_project'; name: string; folder?: string; agents: string[]; reviewer?: string }
  | { do: 'set_team'; project: string; agents: string[]; reviewer?: string }
  | { do: 'add_note'; project: string; for: string; title: string; text: string }
  | { do: 'add_automation'; project: string; name: string; prompt: string; daily?: string; every_minutes?: number; human_first?: boolean }
  | { do: 'draw'; project: string; shapes: BoardShape[] };

const MAX_ACTIONS = 8;
const MAX_SHAPES = 60;
const SHAPE_KINDS: ReadonlyArray<BoardShape['kind']> = ['box', 'ellipse', 'diamond', 'note', 'section', 'text', 'arrow', 'table'];

function shapes(value: unknown): BoardShape[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_SHAPES).flatMap((raw: Record<string, unknown> | null): BoardShape[] => {
    const kind = raw?.kind as BoardShape['kind'];
    if (!raw || !SHAPE_KINDS.includes(kind)) return [];
    const size = (key: string): number | undefined => (typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : undefined);
    const word = (key: string): string | undefined => text(raw[key], 500) || undefined;
    return [{ kind, id: word('id'), text: word('text'), color: word('color'), from: word('from'), to: word('to'), x: size('x'), y: size('y'), w: size('w'), h: size('h'), ...(kind === 'table' ? { rows: readRows(raw.rows) } : {}) }];
  });
}

const text = (value: unknown, max = 4000): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const names = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => text(item, 100)).filter(Boolean) : []);

/** One line of JSON as a known action, or null: anything else stays plain text. */
export function readAction(json: string): AppAction | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const project = text(raw.project, 100);
  const reviewer = text(raw.reviewer, 100) || undefined;
  switch (raw.do) {
    case 'create_project': {
      const name = text(raw.name, 100);
      return name.length >= 2 && names(raw.agents).length > 0
        ? { do: 'create_project', name, folder: text(raw.folder, 500) || undefined, agents: names(raw.agents), reviewer }
        : null;
    }
    case 'set_team':
      return project && names(raw.agents).length > 0 ? { do: 'set_team', project, agents: names(raw.agents), reviewer } : null;
    case 'add_note': {
      const note = { for: text(raw.for, 100) || 'project', title: text(raw.title, 200), text: text(raw.text) };
      return project && note.title && note.text ? { do: 'add_note', project, ...note } : null;
    }
    case 'add_automation': {
      const name = text(raw.name, 80);
      const prompt = text(raw.prompt);
      const daily = /^([01]?\d|2[0-3]):[0-5]\d$/.test(text(raw.daily)) ? text(raw.daily) : undefined;
      const every = Number(raw.every_minutes);
      const human_first = raw.human_first === true || raw.humanFirst === true ? true : undefined;
      return project && name && prompt
        ? { do: 'add_automation', project, name, prompt, daily, every_minutes: Number.isInteger(every) && every >= 15 && every <= 10080 ? every : undefined, ...(human_first ? { human_first } : {}) }
        : null;
    }
    case 'draw': {
      const drawn = shapes(raw.shapes);
      return project && drawn.length > 0 ? { do: 'draw', project, shapes: drawn } : null;
    }
    default:
      return null;
  }
}

/** Takes the action lines out of an answer. Lines inside a code fence are only text. */
export function splitActions(answer: string): { body: string; actions: AppAction[] } {
  const actions: AppAction[] = [];
  const body: string[] = [];
  let fenced = false;
  for (const line of answer.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    const match = fenced ? null : /^\s*(?:[-*]\s+)?`?ACTION:\s*(\{.*\})`?\s*$/.exec(line);
    const action = match && actions.length < MAX_ACTIONS ? readAction(match[1]!) : null;
    if (action) actions.push(action);
    else body.push(line);
  }
  return { body: body.join('\n').trimEnd(), actions };
}

/** What the owner reads before confirming: every name and the folder, nothing hidden. */
export function describeAction(action: AppAction): string {
  const team = (agents: string[], reviewer?: string): string => `${agents.join(', ')}${reviewer ? `, reviewed by ${reviewer}` : ''}`;
  switch (action.do) {
    case 'draw': {
      const words = action.shapes.map((shape) => shape.text).filter(Boolean);
      return `Draw on the whiteboard of ${action.project}, ${action.shapes.length} shapes: ${words.join(', ')}`;
    }
    case 'create_project':
      return `Create the project ${action.name}${action.folder ? ` from ${action.folder}` : ''} with ${team(action.agents, action.reviewer)}`;
    case 'set_team':
      return `Set the team of ${action.project}: ${team(action.agents, action.reviewer)}`;
    case 'add_note':
      return `Add a draft note to the Brain of ${action.project} (${action.for}): “${action.title}”. ${action.text}`;
    case 'add_automation': {
      const when = action.daily ? `every day at ${action.daily}` : action.every_minutes ? `every ${action.every_minutes} minutes` : 'when you press Run';
      return `Add the automation ${action.name} to ${action.project}, ${when}${action.human_first ? ' (human-first, waits for your confirmation)' : ' (runs through the Orchestrator)'}: ${action.prompt}`;
    }
  }
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Only a human-first automation waits for the owner's confirmation click; everything else runs directly. */
export function needsConfirmation(action: AppAction): boolean {
  return action.do === 'add_automation' && action.human_first === true;
}

async function saveTeam(projectId: string, agents: string[], reviewer: string | undefined, verticals: EngineeringVertical[]): Promise<void> {
  await api.getProjectTeam(projectId); // Creates the project on the control plane the first time.
  const all: TeamAssignableAgent[] = (await api.getOrganisationAgents()).agents.filter((agent) => agent.enabled);
  const id = (name: string): string => {
    const found = all.find((agent) => same(agent.name, name));
    if (!found) throw new Error(`There is no agent called ${name}.`);
    return found.id;
  };
  const choice = { leadId: id('Orchestrator'), workerIds: agents.map(id), reviewerId: reviewer ? id(reviewer) : '' };
  await api.updateProjectTeam(projectId, { members: teamMembers(choice, all, verticals), note: 'Asked to the Orchestrator' });
}

/** Runs one owner-authorized action. Returns the project it touched. */
export async function runAction(action: AppAction, projects: Project[], verticals: EngineeringVertical[]): Promise<string> {
  const find = (name: string): Project | undefined => projects.find((project) => same(project.name, name));
  if (action.do === 'create_project') {
    if (find(action.name)) throw new Error(`The project ${action.name} already exists.`);
    const { project } = await api.createProject({ name: action.name, environment: 'development' });
    await saveTeam(project.id, action.agents, action.reviewer, verticals);
    if (action.folder && /^(https:\/\/|git@)/.test(action.folder)) await api.cloneGitHubWorkspace(action.folder, project.id);
    else if (action.folder) await api.attachLocalRepository({ projectId: project.id, localPath: action.folder });
    return project.id;
  }

  // A project made by an earlier action of the same answer is not in the list yet.
  const project = find(action.project) ?? (await api.getProjects()).projects.find((item) => same(item.name, action.project));
  if (!project) throw new Error(`There is no project called ${action.project}.`);
  if (action.do === 'draw') {
    const write = async (): Promise<void> => {
      const board = await api.getBoard(project.id);
      const elements = addShapes(readElements(board.content), action.shapes);
      await api.saveBoard(project.id, { content: { elements }, version: board.version });
    };
    // Someone drawing at the same moment: read again and add to what is there now.
    await write().catch((err: unknown) => (err instanceof ApiError && err.status === 409 ? write() : Promise.reject(err)));
  } else if (action.do === 'set_team') {
    await saveTeam(project.id, action.agents, action.reviewer, verticals);
  } else if (action.do === 'add_note') {
    const scope = same(action.for, 'project') ? 'project' : same(action.for, 'team') ? 'team' : 'agent';
    const agent = scope === 'agent' ? (await api.getBrainNotes(project.id)).agents.find((item) => same(item.name, action.for)) : undefined;
    if (scope === 'agent' && !agent) throw new Error(`${action.for} is not in the team of ${project.name}.`);
    await api.createBrainNote(project.id, { scope, agentId: agent?.id, kind: 'context', title: action.title, content: action.text });
  } else {
    const [hour, minute] = (action.daily ?? '').split(':').map(Number);
    const trigger = action.daily
      ? { kind: 'daily', hour, minute }
      : action.every_minutes
        ? { kind: 'every', minutes: action.every_minutes }
        : { kind: 'manual' };
    await api.createRoutine({ projectId: project.id, name: action.name, prompt: action.prompt, trigger, autoLaunch: !action.human_first, maxLaunchesPerDay: 3 });
  }
  return project.id;
}
