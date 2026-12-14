import { controlPlaneClient, UUID } from '../controlPlaneClient';
import type { ControlPlaneConfig } from '../controlPlane';

/**
 * From an approved plan to running workers. The control plane already has every step: a project,
 * the indexed folder of its code, a run and the dispatcher. This only asks for them in order.
 */

export interface PlanRunInput {
  projectName: string;
  rootPath: string;
  goal: string;
  orders: string[];
}

export interface PlanRun {
  runId: string;
  tasks: Array<{ taskId: string; title: string; agent: string }>;
}

/**
 * The control plane's own id for the project of this name, read-only: it does not create one.
 * The desktop's project and the control plane's are different records (different id spaces); a
 * name match is the only link between them until a plan is actually run for that project.
 */
export async function findControlPlaneProjectId(config: ControlPlaneConfig, projectName: string): Promise<string | null> {
  const listed = await controlPlaneClient.listProjects();
  const matches = listed.items.filter((project) => project.name === projectName);
  if (matches.length > 1) {
    throw new Error(
      `More than one control-plane project is named "${projectName}". Resolve the project link before continuing.`,
    );
  }
  const found = matches[0];
  return found && UUID.test(found.id) ? found.id : null;
}

const resolving = new Map<string, Promise<string>>();

/**
 * Finds or creates the project once, however many callers ask at the same moment. Two of them used
 * to race (team page, chat, routines) and leave two projects with one name, which blocks every run.
 */
export function resolveControlPlaneProjectOnce(config: ControlPlaneConfig, projectName: string): Promise<string> {
  let pending = resolving.get(projectName);
  if (!pending) {
    pending = (async () =>
      (await findControlPlaneProjectId(config, projectName)) ?? (await controlPlaneClient.createProject(projectName)).id)()
      .finally(() => resolving.delete(projectName));
    resolving.set(projectName, pending);
  }
  return pending;
}

/**
 * The control-plane project of this name, created if missing, with its folder indexed when known.
 * A chat turn needs its id even when nothing runs: the thread's memory is kept per project.
 */
export async function ensureControlPlaneProject(
  config: ControlPlaneConfig,
  projectName: string,
  rootPath?: string,
): Promise<string> {
  const projectId = await resolveControlPlaneProjectOnce(config, projectName);
  // Indexing again is how the control plane learns where the code is, and it is idempotent.
  if (rootPath) await controlPlaneClient.indexKnowledge(projectId, projectName, rootPath);
  return projectId;
}

/**
 * Ensures the project and creates a run. It dispatches nothing: the caller decides when workers
 * start. Returns the run id.
 */
export async function ensureControlPlaneRun(
  config: ControlPlaneConfig,
  projectName: string,
  rootPath: string,
  goal: string,
): Promise<string> {
  const projectId = await ensureControlPlaneProject(config, projectName, rootPath);
  const run = await controlPlaneClient.createRun(projectId, goal);
  return run.id;
}

export async function taskStatuses(
  config: ControlPlaneConfig,
  taskIds: string[],
): Promise<Array<{ taskId: string; status: string; summary: string }>> {
  return Promise.all(
    taskIds
      .filter((id) => UUID.test(id))
      .slice(0, 20)
      .map(async (taskId) => {
        const task = await controlPlaneClient.getTaskStatus(taskId);
        return { taskId, status: task.status, summary: task.result_summary ?? '' };
      }),
  );
}
