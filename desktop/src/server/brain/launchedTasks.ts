/**
 * Work launched from a plan card becomes cards on the board, and the cards follow the workers.
 * The control plane is the source of the state; nothing here claims more than it reports.
 */
import { randomUUID } from 'node:crypto';
import type { Task } from '../../shared/commandCenter';
import type { CommandCenterStore } from '../store';

export interface RemoteTask {
  status: string;
  result_summary?: string | null;
}

const nowIso = (): string => new Date().toISOString();

export function recordLaunched(
  store: CommandCenterStore,
  input: {
    projectId: string;
    projectKey: string;
    runId: string;
    actor: { id: string; name: string };
    tasks: ReadonlyArray<{ taskId: string; title: string; agent?: string }>;
  },
): Task[] {
  const created = input.tasks.map((launched): Task => {
    const ts = nowIso();
    const key = store.nextTaskKey(input.projectKey);
    const task: Task = {
      id: `tsk-${randomUUID().slice(0, 8)}`,
      key,
      title: launched.title.slice(0, 200),
      description: '',
      projectId: input.projectId,
      status: 'in_progress',
      priority: 'medium',
      dependencyTaskIds: [],
      linkedRunIds: [input.runId],
      evidence: [],
      events: [{ id: `tev-${randomUUID().slice(0, 6)}`, timestamp: ts, actor: input.actor.name, summary: 'Launched workers' }],
      controlPlaneTaskId: launched.taskId,
      ...(launched.agent ? { workerName: launched.agent } : {}),
      createdBy: input.actor.id,
      createdAt: ts,
      updatedAt: ts,
    };
    store.getState().tasks.unshift(task);
    return task;
  });
  store.save();
  return created;
}

/** Moves a card according to the worker's state. A card a person already moved is left alone. */
export function applyRemoteStatus(task: Task, remote: RemoteTask): boolean {
  if (task.status !== 'in_progress') return false;
  const summary = remote.result_summary ?? '';
  if (remote.status === 'done') {
    const branch = /branch=Some\("([^"]+)"\)/.exec(summary)?.[1];
    // Done for the worker means a branch to look at: nothing is merged.
    task.status = 'in_review';
    addEvent(task, branch ? `Ready to review on ${branch}, not merged` : 'Ready to review');
    return true;
  }
  if (remote.status === 'failed') {
    task.status = 'blocked';
    task.blockedReason = summary.split('; exit_code=')[0]!.replace(/^failed: /, '').slice(0, 400) || 'The worker failed';
    task.blockedBy = 'worker';
    addEvent(task, task.blockedReason);
    return true;
  }
  return false;
}

function addEvent(task: Task, summary: string): void {
  const ts = nowIso();
  task.events = [...task.events, { id: `tev-${randomUUID().slice(0, 6)}`, timestamp: ts, actor: 'Kepler', summary }];
  task.updatedAt = ts;
}

export function pendingLaunched(tasks: readonly Task[]): Task[] {
  return tasks.filter((t) => t.controlPlaneTaskId && t.status === 'in_progress');
}

/** Asks for the state of every running card. Returns how many moved. */
export async function syncLaunched(
  store: CommandCenterStore,
  fetchStatus: (controlPlaneTaskId: string) => Promise<RemoteTask>,
  onMoved: (cards: Task[]) => void = () => undefined,
): Promise<number> {
  const pending = pendingLaunched(store.getState().tasks).slice(0, 50);
  const moved: Task[] = [];
  for (const card of pending) {
    try {
      const remote = await fetchStatus(card.controlPlaneTaskId!);
      // The list may have been replaced while waiting: change the card that is there now.
      const current = store.getState().tasks.find((t) => t.id === card.id);
      if (current && applyRemoteStatus(current, remote)) moved.push(current);
    } catch {
      // Unreachable now: the card stays where it is and the next round asks again.
    }
  }
  if (moved.length > 0) {
    store.save();
    onMoved(moved);
  }
  return moved.length;
}
