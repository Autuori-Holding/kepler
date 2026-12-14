// Who is doing what, the way Herdr tells it: waiting for you, working, done, idle.
import type { EngineeringVertical, HerdrSession, Project, Repository, Task } from '../../../shared/commandCenter';

export type AgentState = 'waiting' | 'working' | 'done' | 'idle';

export const AGENT_STATES: ReadonlyArray<{ state: AgentState; label: string }> = [
  { state: 'waiting', label: 'Waiting for you' },
  { state: 'working', label: 'Working' },
  { state: 'done', label: 'Done' },
  { state: 'idle', label: 'Idle' },
];

export interface AgentRow {
  key: string;
  state: AgentState;
  name: string;
  faceId: string;
  projectId: string;
  detail: string;
  /** A terminal session opens on the Agents screen; a task opens on the Board. */
  sessionId?: string;
  at: string;
}

const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DONE_SHOWN = 6;

/** The project a terminal works for: the one it was given, or the one whose folder it is in. */
export function sessionProject(session: HerdrSession, projects: Project[], repositories: Repository[]): string | undefined {
  if (projects.some((p) => p.id === session.projectId)) return session.projectId;
  const cwd = session.workingDirectory;
  const repo = repositories.find((r) => r.localPath && cwd && (cwd === r.localPath || cwd.startsWith(`${r.localPath}/`)));
  return projects.some((p) => p.id === repo?.projectId) ? repo?.projectId : undefined;
}

function sessionState(session: HerdrSession): { state: AgentState; detail: string } | null {
  switch (session.state) {
    case 'awaiting_input':
      return { state: 'waiting', detail: 'Needs your answer' };
    case 'failed':
      return { state: 'waiting', detail: 'Failed' };
    case 'running':
    case 'starting':
      return { state: 'working', detail: session.cliName };
    case 'completed':
      return { state: 'done', detail: session.cliName };
    case 'idle':
      return { state: 'idle', detail: session.cliName };
    default:
      return null;
  }
}

function taskState(task: Task): { state: AgentState; detail: string } | null {
  switch (task.status) {
    case 'in_progress':
      return { state: 'working', detail: task.title };
    case 'in_review':
      return { state: 'waiting', detail: `Review: ${task.title}` };
    case 'blocked':
      return { state: 'waiting', detail: `Blocked: ${task.title}` };
    case 'done':
      return { state: 'done', detail: task.title };
    default:
      return null;
  }
}

/** Every agent worth a row, newest first inside each state. Work without a project is not listed. */
export function agentRows(
  sessions: HerdrSession[],
  tasks: Task[],
  projects: Project[],
  repositories: Repository[],
  verticals: EngineeringVertical[],
  now = Date.now(),
): AgentRow[] {
  const name = (verticalId: string | undefined, fallback: string): string => verticals.find((v) => v.id === verticalId)?.name ?? fallback;
  const rows: AgentRow[] = [];

  for (const session of sessions) {
    const found = sessionState(session);
    const projectId = sessionProject(session, projects, repositories);
    if (!found || !projectId) continue;
    const who = name(session.verticalId, session.title);
    rows.push({ key: session.id, ...found, name: who, faceId: session.verticalId || session.id, projectId, sessionId: session.id, at: session.lastActivityAt ?? '' });
  }
  for (const task of tasks) {
    const found = taskState(task);
    if (!found || !projects.some((p) => p.id === task.projectId)) continue;
    // "auto" says how the worker was chosen, not who it is.
    const who = name(task.verticalId, task.workerName && task.workerName !== 'auto' ? task.workerName : task.key);
    rows.push({ key: task.id, ...found, name: who, faceId: task.verticalId || task.id, projectId: task.projectId, at: task.updatedAt });
  }

  rows.sort((a, b) => b.at.localeCompare(a.at));
  const recent = new Set(
    rows.filter((row) => row.state === 'done' && now - Date.parse(row.at) < DONE_WINDOW_MS).slice(0, DONE_SHOWN).map((row) => row.key),
  );
  return rows.filter((row) => row.state !== 'done' || recent.has(row.key));
}

/** The state a whole project shows: the most urgent one among its agents. */
export function projectState(rows: AgentRow[], projectId: string): AgentState | undefined {
  return AGENT_STATES.find(({ state }) => rows.some((row) => row.projectId === projectId && row.state === state))?.state;
}

/** The rows that have just started waiting or just finished: worth telling the owner. */
export function agentNews(before: Map<string, AgentState>, rows: AgentRow[]): AgentRow[] {
  return rows.filter((row) => (row.state === 'waiting' || row.state === 'done') && before.has(row.key) && before.get(row.key) !== row.state);
}
