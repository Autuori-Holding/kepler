GOAL: the HyperKanban view. Write exactly two files and nothing else:
`desktop/src/renderer/src/command-center/views/HyperBoard.tsx` and
`desktop/src/renderer/src/command-center/views/hyperBoard.css`.

Another worker is writing `desktop/src/renderer/src/command-center/hyperBoard.ts` with this API; import it, do not
write it:

```ts
import { BOARD_COLUMNS, buildLanes, filterBoard, nextStatus, type LaneBy, type Lane } from '../hyperBoard';
// BOARD_COLUMNS: ReadonlyArray<{ status: TaskStatus; label: string }>
// buildLanes(tasks, laneBy /* 'agent'|'project'|'priority' */, { agents, projects }): Lane[]
// Lane = { id: string; label: string; cells: Record<TaskStatus, Task[]>; total: number; done: number }
// filterBoard(tasks, { projectId?, agentId?, query? }): Task[]
// nextStatus(status, -1 | 1): TaskStatus | null
```

Read for style and usage: `views/TaskTreeBoard.tsx`, `views/taskTree.css`, `components/AgentFace.tsx`, and in
`views/AgentsRunsView.tsx` how `BorderBeam` from `border-beam` is used.

1. Export `function HyperBoard(props: HyperBoardProps)` with exactly these props (types from
`'../../../../shared/commandCenter'`):

```ts
export interface HyperBoardProps {
  tasks: Task[];
  projects: Project[];
  agents: Agent[];
  projectId?: string;
  onMove: (taskId: string, status: TaskStatus) => Promise<void>;
  onOpen: (taskId: string) => void;
}
```

2. Toolbar: a search input (`aria-label="Search tasks"`), a group of three toggle buttons "By agent", "By project",
"By priority" with `aria-pressed`, and the number of tasks shown.

3. Body: one header row with the six column labels and the count of each column; then one section per lane. A lane
header is a button that collapses the lane (`aria-expanded`), shows the label, `done/total`, a thin progress bar
(width = done/total) and, when the lane is an agent, `<AgentFace id name size={22} />` with `status="running"` if the
lane has a task in `in_progress`.

4. A card is a focusable element (`tabIndex={0}`) showing key, priority, title, agent face when assigned and a
"blocked" reason when present. Click or Enter calls `onOpen`. ArrowLeft and ArrowRight call `onMove` with
`nextStatus`. Cards are `draggable`; each cell accepts the drop and calls `onMove` with the cell's status.
While a move is pending the card has `aria-busy="true"`. If `onMove` rejects, show the message in a
`role="alert"` line. Keep keyboard focus on the moved card.

5. Cards with status `in_progress` are wrapped in `BorderBeam` (same props style as in `AgentsRunsView.tsx`,
`size="md"`, `colorVariant="ocean"`), `theme="auto"`.

6. When there are no tasks to show, render a short empty state: "No tasks here yet. Launch a plan from the
Orchestrator, or create a task."

7. CSS: class names start with `kp-hb-`. Use only existing variables `--cc-bg`, `--cc-surface`, `--cc-surface-2`,
`--cc-border`, `--cc-text`, `--cc-text-2`, `--cc-text-3`, `--cc-accent`, `--cc-warn`. Six columns with
`grid-template-columns: repeat(6, minmax(180px, 1fr))` in a horizontally scrollable area with sticky column headers
and `scroll-snap-type: x proximity`. Visible `:focus-visible` outline. Card hover lifts by 1px with a transition.
New cards fade in with a short `@keyframes`. Under `@media (prefers-reduced-motion: reduce)` remove transitions and
animations. Under `@media (max-width: 720px)` columns are `minmax(78vw, 1fr)`.

8. No new dependencies, no `any`, no inline styles except the progress bar width. UI text in English.

CHECK:
- only the two files above are created
- the component uses `buildLanes` and `filterBoard` and does not reimplement them
