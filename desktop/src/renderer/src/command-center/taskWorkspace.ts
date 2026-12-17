// Pure helpers connecting a task card to the workspace that carries it.
import type { HerdrCliProfile, HerdrSession, Repository, Task } from '../../../shared/commandCenter';
import { resolveDefaultCli } from './onboarding';
import { askToOpenSession } from './useLiveSessions';

/** Sessions still alive that belong to this task, matched by explicit link, plan, or task key/title. */
export function linkedTaskSession(task: Task, sessions: HerdrSession[]): HerdrSession | undefined {
  const key = task.key.toLowerCase();
  const title = task.title.trim().toLowerCase();
  const open = sessions.filter((session) => session.state !== 'stopped' && !session.worktreeClosedAt);
  const linked = open.filter((session) => {
    const explicit = (session as HerdrSession & { taskId?: string }).taskId;
    if (explicit && explicit === task.id) return true;
    if (task.linkedRunIds.includes(session.id) || (session.brainSessionId && session.brainSessionId === task.id)) return true;
    if (task.planId && session.planId === task.planId) return true;
    const sessionTitle = session.title.toLowerCase();
    if (sessionTitle.includes(key)) return true;
    if (title.length >= 8 && sessionTitle.includes(title)) return true;
    return false;
  });
  // Prefer the one waiting on the owner, then the busiest recent one.
  return [...linked].sort((a, b) => {
    const rank = (state: HerdrSession['state']): number =>
      state === 'awaiting_input' ? 0 : state === 'running' || state === 'starting' ? 1 : state === 'failed' ? 2 : 3;
    return rank(a.state) - rank(b.state) || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '');
  })[0];
}

export function branchSlugForTask(task: Task): string {
  const key = task.key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'task';
  const slug = task.title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 4)
    .join('-');
  const branch = slug ? `task/${key}-${slug}` : `task/${key}`;
  return branch.slice(0, 64).replace(/-+$/g, '');
}

export function initialPromptForTask(task: Task, projectName: string, repositoryName?: string): string {
  const lines = [`Work on ${task.key}: ${task.title}`];
  if (task.description.trim()) lines.push('', task.description.trim());
  if (task.status === 'blocked' && task.blockedReason?.trim()) {
    lines.push('', `Blocked reason: ${task.blockedReason.trim()}`);
  }
  lines.push('', `Project: ${projectName}${repositoryName ? ` · Repository: ${repositoryName}` : ''}`);
  lines.push('Inspect the checkout first, state your plan, then make the change and show how it was verified.');
  return lines.join('\n');
}

/** The saved default CLI when it exists in the catalog, else the first installed one. */
export function preferredCliId(catalog: HerdrCliProfile[]): string {
  return resolveDefaultCli(catalog, null);
}

/** The repository a task workspace should use: the task's own, else the first local checkout of its project. */
export function taskRepository(task: Task, repositories: Repository[]): Repository | undefined {
  const own = task.repositoryId ? repositories.find((repo) => repo.id === task.repositoryId) : undefined;
  if (own) return own;
  const inProject = repositories.filter((repo) => repo.projectId === task.projectId);
  return inProject.find((repo) => repo.localPath) ?? inProject[0];
}

/** Opening a linked session works from any screen: the live session store picks it up once Agents is open. */
export function openTaskSession(session: HerdrSession, onOpenSession?: (session: HerdrSession) => void): void {
  if (onOpenSession) onOpenSession(session);
  else askToOpenSession(session.id);
}
