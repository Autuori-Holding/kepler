/** Pure rules: when a routine is due, whether its leash allows a launch, what happened while away. */
import type { Task } from '../../shared/commandCenter';
import type { AwayReport, Routine, RoutineRun, RoutineTrigger } from '../../shared/routines';

export const MIN_EVERY_MINUTES = 15;
const DAY_MS = 24 * 60 * 60_000;
const HISTORY_KEPT = 30;

export function parseTrigger(raw: unknown): RoutineTrigger | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const int = (n: unknown, min: number, max: number): number | null =>
    typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? n : null;
  switch (value.kind) {
    case 'manual':
    case 'card_failed':
    case 'card_ready':
      return { kind: value.kind };
    case 'every': {
      const minutes = int(value.minutes, MIN_EVERY_MINUTES, 10_080);
      return minutes === null ? null : { kind: 'every', minutes };
    }
    case 'daily': {
      const hour = int(value.hour, 0, 23);
      const minute = int(value.minute, 0, 59);
      return hour === null || minute === null ? null : { kind: 'daily', hour, minute };
    }
    default:
      return null;
  }
}

/** Clock triggers only. A missed day fires once, never once per missed day. */
export function isDue(routine: Routine, now: Date): boolean {
  if (routine.paused) return false;
  const last = Date.parse(routine.lastRunAt ?? routine.createdAt);
  const trigger = routine.trigger;
  if (trigger.kind === 'every') return now.getTime() - last >= trigger.minutes * 60_000;
  if (trigger.kind === 'daily') {
    const today = new Date(now);
    today.setHours(trigger.hour, trigger.minute, 0, 0);
    return now >= today && last < today.getTime();
  }
  return false;
}

export function launchesInLastDay(routine: Routine, now: Date): number {
  const from = now.getTime() - DAY_MS;
  return routine.history.filter((run) => run.outcome === 'launched' && Date.parse(run.at) >= from).length;
}

export function addRun(routine: Routine, run: RoutineRun): void {
  routine.lastRunAt = run.at;
  routine.history = [run, ...routine.history].slice(0, HISTORY_KEPT);
}

/** What Kepler did on its own since `since`: routine runs and cards moved by the workers. */
export function awayReport(routines: readonly Routine[], tasks: readonly Task[], since: string): AwayReport {
  const from = Date.parse(since) || 0;
  const runs = routines
    .flatMap((routine) =>
      routine.history
        .filter((run) => Date.parse(run.at) > from)
        .map((run) => ({ routineId: routine.id, routineName: routine.name, projectId: routine.projectId, run })),
    )
    .sort((a, b) => Date.parse(b.run.at) - Date.parse(a.run.at));
  const cards = tasks
    .flatMap((task) => {
      const moved = task.events.filter((e) => e.actor === 'Kepler' && Date.parse(e.timestamp) > from);
      const last = moved[moved.length - 1];
      return last
        ? [{ key: task.key, projectId: task.projectId, status: task.status, summary: last.summary, at: last.timestamp }]
        : [];
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { since, runs, cards };
}
