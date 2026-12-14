/** Work that starts by itself: on a clock, when a card changes, or by hand. */
import type { TaskStatus } from './commandCenter';

export type RoutineTrigger =
  | { kind: 'manual' }
  | { kind: 'every'; minutes: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'card_failed' }
  | { kind: 'card_ready' };

export type RoutineOutcome = 'planned' | 'launched' | 'question' | 'failed' | 'skipped';

export interface RoutineRun {
  id: string;
  at: string;
  reason: string;
  outcome: RoutineOutcome;
  detail: string;
  /** Orders waiting for the owner when the routine may not launch by itself. */
  orders?: string[];
  cardKeys?: string[];
}

export interface Routine {
  id: string;
  projectId: string;
  name: string;
  prompt: string;
  trigger: RoutineTrigger;
  /** Off: the routine prepares the plan and waits for the owner. */
  autoLaunch: boolean;
  /** The leash: launches allowed in any 24 hours. */
  maxLaunchesPerDay: number;
  paused: boolean;
  createdBy: string;
  createdAt: string;
  lastRunAt?: string;
  history: RoutineRun[];
}

export interface RoutineRecipe {
  id: string;
  name: string;
  about: string;
  prompt: string;
  trigger: RoutineTrigger;
}

export const ROUTINE_RECIPES: readonly RoutineRecipe[] = [
  {
    id: 'green-guardian',
    name: 'Green tests guardian',
    about: 'When a worker fails, prepare the smallest fix.',
    trigger: { kind: 'card_failed' },
    prompt:
      'A task just failed in this project. Read the failure below and prepare one small order that fixes its cause, with a check that fails before the fix.',
  },
  {
    id: 'security-sweep',
    name: 'Security sweep',
    about: 'Once a day, look for one real security hole.',
    trigger: { kind: 'daily', hour: 7, minute: 0 },
    prompt:
      'Look for one real security problem in this project: missing authorization, unvalidated input or a secret written to a log. Prepare one order that fixes it and proves it with a test. If you find none, say so in one sentence.',
  },
  {
    id: 'janitor',
    name: 'Janitor',
    about: 'Once a day, remove one piece of dead or duplicated code.',
    trigger: { kind: 'daily', hour: 8, minute: 0 },
    prompt:
      'Find one piece of dead or duplicated code in this project. Prepare one order that removes it without changing behaviour, verified by the existing tests.',
  },
  {
    id: 'docs-keeper',
    name: 'Docs keeper',
    about: 'After work is ready, check the docs still tell the truth.',
    trigger: { kind: 'card_ready' },
    prompt:
      'A task just became ready for review. Check whether the documentation still describes what the code does. If it does not, prepare one order that corrects it.',
  },
  {
    id: 'reviewer-run',
    name: 'Adversarial reviewer',
    about: 'On demand, hunt one defect in the latest work.',
    trigger: { kind: 'manual' },
    prompt:
      'Review the most recent work in this project as an adversary. Name one concrete input that breaks it and prepare one order that fixes it with a failing test first.',
  },
];

export interface AwayReport {
  since: string;
  runs: Array<{ routineId: string; routineName: string; projectId: string; run: RoutineRun }>;
  cards: Array<{ key: string; projectId: string; status: TaskStatus; summary: string; at: string }>;
}
