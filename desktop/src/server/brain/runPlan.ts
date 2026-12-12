import type { ControlPlaneConfig } from '../controlPlane';
import { callControlPlane } from './orchestratorStream';

/**
 * From an approved plan to running workers. The control plane already has every step: a project,
 * the indexed folder of its code, a run and the dispatcher. This only asks for them in order.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMEOUT_MS = 60_000;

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

async function ask<T>(config: ControlPlaneConfig, path: string, body?: unknown): Promise<T> {
  const response = await callControlPlane(
    config,
    path,
    body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    TIMEOUT_MS,
  );
  const parsed = (await response.json().catch(() => null)) as { message?: unknown } | null;
  if (!response.ok) {
    throw new Error(typeof parsed?.message === 'string' ? parsed.message : `the control plane answered HTTP ${response.status}`);
  }
  return parsed as T;
}

function idOf(value: { id?: unknown } | null | undefined, what: string): string {
  if (typeof value?.id !== 'string' || !UUID.test(value.id)) throw new Error(`the control plane returned a ${what} without an id`);
  return value.id;
}

/**
 * The control plane's own id for the project of this name, read-only: it does not create one.
 * The desktop's project and the control plane's are different records (different id spaces); a
 * name match is the only link between them until a plan is actually run for that project.
 */
export async function findControlPlaneProjectId(config: ControlPlaneConfig, projectName: string): Promise<string | null> {
  const listed = await ask<{ items: Array<{ id: string; name: string }> }>(config, '/api/v1/projects');
  const found = listed.items.find((project) => project.name === projectName);
  return found && UUID.test(found.id) ? found.id : null;
}

export async function runPlan(config: ControlPlaneConfig, input: PlanRunInput): Promise<PlanRun> {
  const listed = await ask<{ items: Array<{ id: string; name: string }> }>(config, '/api/v1/projects');
  const known = listed.items.find((project) => project.name === input.projectName);
  const projectId = idOf(known ?? (await ask<{ id: string }>(config, '/api/v1/projects', { name: input.projectName })), 'project');
  // Indexing again is how the control plane learns where the code is, and it is idempotent.
  await ask(config, '/api/v1/knowledge/index', { project_id: projectId, name: input.projectName, root_path: input.rootPath });
  const runId = idOf(await ask<{ id: string }>(config, '/api/v1/runs', { project_id: projectId, goal: input.goal }), 'run');
  const dispatched = await ask<{ tasks: Array<{ task_id: string; title: string; agent: string }> }>(
    config,
    `/api/v1/runs/${runId}/dispatch`,
    { orders: input.orders },
  );
  return {
    runId,
    tasks: dispatched.tasks.map((task) => ({ taskId: task.task_id, title: task.title, agent: task.agent })),
  };
}

export async function taskStatuses(config: ControlPlaneConfig, taskIds: string[]): Promise<Array<{ taskId: string; status: string }>> {
  return Promise.all(
    taskIds
      .filter((id) => UUID.test(id))
      .slice(0, 20)
      .map(async (taskId) => ({ taskId, status: (await ask<{ status: string }>(config, `/api/v1/tasks/${taskId}`)).status })),
  );
}
