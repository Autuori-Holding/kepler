/**
 * One routine run: ask the Orchestrator for a plan, then launch it or keep it for the owner.
 * The same rules as the chat apply: a plan that fails validation starts nothing.
 */
import { randomUUID } from 'node:crypto';
import type { Task } from '../../shared/commandCenter';
import type { Routine, RoutineRun } from '../../shared/routines';
import { recordLaunched } from '../brain/launchedTasks';
import type { CommandCenterStore } from '../store';
import { addRun, launchesInLastDay } from './schedule';

export interface Plan {
  text: string;
  orders: string[];
  /** Why the dispatcher refused the orders the model wrote. */
  rejected: string[];
}

export interface RoutineDeps {
  ask(projectName: string, rootPath: string, prompt: string): Promise<Plan>;
  launch(
    projectName: string,
    rootPath: string,
    goal: string,
    orders: string[],
  ): Promise<{ runId: string; tasks: Array<{ taskId: string; title: string; agent?: string }> }>;
  changed(): void;
}

const running = new Set<string>();

export async function runRoutine(
  store: CommandCenterStore,
  deps: RoutineDeps,
  routineId: string,
  reason: string,
  context = '',
): Promise<RoutineRun | null> {
  const find = (): Routine | undefined => store.getState().routines.find((r) => r.id === routineId);
  const routine = find();
  // One run at a time per routine: a slow model must not stack the same work twice.
  if (!routine || running.has(routineId)) return null;
  running.add(routineId);
  const run: RoutineRun = { id: `rr-${randomUUID().slice(0, 8)}`, at: new Date().toISOString(), reason, outcome: 'failed', detail: '' };
  try {
    const project = store.getState().projects.find((p) => p.id === routine.projectId);
    const rootPath = store.getState().repositories.find((r) => r.projectId === routine.projectId && r.localPath)?.localPath;
    if (!project || !rootPath) {
      run.detail = 'This project has no attached local folder.';
    } else {
      const request = context ? `${routine.prompt}\n\n${context}` : routine.prompt;
      let plan = await deps.ask(project.name, rootPath, request);
      // A refused plan gets one second try with the reasons: models usually fix a missing path.
      if (plan.orders.length === 0 && plan.rejected.length > 0) {
        plan = await deps.ask(
          project.name,
          rootPath,
          `${request}\n\nYour last plan was refused. Write the whole order again and fix this:\n- ${plan.rejected.join('\n- ')}`,
        );
      }
      if (plan.orders.length === 0 && plan.rejected.length > 0) {
        run.detail = `The plan broke the dispatcher rules twice: ${plan.rejected.slice(0, 3).join(' ')}`;
      } else if (plan.orders.length === 0) {
        run.outcome = 'question';
        run.detail = plan.text.slice(0, 1200) || 'The Orchestrator returned no plan.';
      } else if (!routine.autoLaunch) {
        run.outcome = 'planned';
        run.detail = `${plan.orders.length} order(s) ready for you to launch.`;
        run.orders = plan.orders;
      } else if (launchesInLastDay(routine, new Date()) >= routine.maxLaunchesPerDay) {
        run.outcome = 'skipped';
        run.detail = `Daily limit of ${routine.maxLaunchesPerDay} launches reached: the plan waits for you.`;
        run.orders = plan.orders;
      } else {
        const cards = await launchPlan(store, deps, routine, plan.orders);
        run.outcome = 'launched';
        run.detail = `${cards.length} worker(s) started.`;
        run.cardKeys = cards.map((c) => c.key);
      }
    }
  } catch (error) {
    run.detail = error instanceof Error ? error.message.slice(0, 400) : 'The run failed.';
  } finally {
    running.delete(routineId);
  }
  const current = find();
  if (current) {
    addRun(current, run);
    store.save();
    deps.changed();
  }
  return run;
}

/** Launches orders for a routine, from a run or from the owner's click on a waiting plan. */
export async function launchPlan(
  store: CommandCenterStore,
  deps: RoutineDeps,
  routine: Routine,
  orders: string[],
): Promise<Task[]> {
  const project = store.getState().projects.find((p) => p.id === routine.projectId);
  const rootPath = store.getState().repositories.find((r) => r.projectId === routine.projectId && r.localPath)?.localPath;
  if (!project || !rootPath) throw new Error('This project has no attached local folder.');
  const launched = await deps.launch(project.name, rootPath, routine.name, orders);
  const cards = recordLaunched(store, {
    projectId: project.id,
    projectKey: project.key,
    runId: launched.runId,
    actor: { id: routine.createdBy, name: routine.name },
    tasks: launched.tasks,
  });
  for (const card of cards) card.routineId = routine.id;
  store.save();
  return cards;
}
