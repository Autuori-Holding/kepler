GOAL: a pure, tested model for a kanban board with swimlanes. Write exactly two files and nothing else:
`desktop/src/renderer/src/command-center/hyperBoard.ts` and `desktop/src/renderer/src/command-center/hyperBoard.test.ts`.

Read `desktop/src/shared/commandCenter.ts` for the `Task`, `TaskStatus`, `Agent` and `Project` types. Import them with
`import type { Agent, Project, Task, TaskStatus } from '../../../shared/commandCenter';`

1. In `hyperBoard.ts` export exactly this API (no other exports, no React, no new dependencies, no `any`):

```ts
export const BOARD_COLUMNS: ReadonlyArray<{ status: TaskStatus; label: string }>;
// backlog "Backlog", todo "To do", in_progress "In progress", in_review "In review", blocked "Blocked", done "Done"
export type LaneBy = 'agent' | 'project' | 'priority';
export interface BoardFilter { projectId?: string; agentId?: string; query?: string }
export interface Lane { id: string; label: string; cells: Record<TaskStatus, Task[]>; total: number; done: number }
export function filterBoard(tasks: readonly Task[], filter: BoardFilter): Task[];
export function buildLanes(tasks: readonly Task[], laneBy: LaneBy, names: { agents: readonly Agent[]; projects: readonly Project[] }): Lane[];
export function nextStatus(status: TaskStatus, direction: -1 | 1): TaskStatus | null;
```

2. `filterBoard`: every given field must match. `agentId` compares `task.assigneeAgentId`. `query` is trimmed,
case-insensitive, and matches `task.title` or `task.key`; an empty query matches everything.

3. `buildLanes`: one lane per distinct value of the grouping that has at least one task.
- `agent`: lane id is `task.assigneeAgentId`, label is that agent's `name`, or the id when the agent is unknown.
  Tasks without an agent go to a lane with id `unassigned` and label `Unassigned`.
- `project`: lane id is `task.projectId`, label is that project's `name`, or the id when unknown.
- `priority`: lanes in the order critical, high, medium, low, labels `Critical`, `High`, `Medium`, `Low`.
For `agent` and `project`, sort lanes by label with `localeCompare`; `Unassigned` is always last.
Every lane has all six cells, empty arrays included. Inside a cell sort by priority (critical first), then by
`updatedAt` descending. `total` counts the lane's tasks, `done` counts those with status `done`.

4. `nextStatus`: the neighbour in `BOARD_COLUMNS` order, or `null` at either end.

5. In `hyperBoard.test.ts` use `import { describe, expect, it } from 'vitest';`. Build tasks with a small helper that
fills every required `Task` field. Test: filtering by each field and combined; lane order with `Unassigned` last;
sorting inside a cell; `total` and `done`; priority lanes order and omission of empty ones; `nextStatus` at both ends.

CHECK:
- only the two files above are created
- `pnpm exec vitest run src/renderer/src/command-center/hyperBoard.test.ts` passes (run from `desktop/`)
