---
modello: auto
tipo: difficile
file:
  - desktop/src/renderer/src/command-center/taskTree.ts
leggi:
  - desktop/src/renderer/src/command-center/taskTree.test.ts
---
GOAL: the tree that filters the task board, so that taskTree.test.ts passes.

1. Create `desktop/src/renderer/src/command-center/taskTree.ts` exporting:
```ts
export interface TreeTask { id: string; projectId: string; assigneeAgentId?: string; status: string; dependencyTaskIds: string[] }
export interface TreeMember { agent_id: string; role: string }
export interface TaskFilter { projectId?: string; role?: string; agentId?: string }
export interface TreeBranch { key: string; label: string; count: number; open: number; filter: TaskFilter; children: TreeBranch[] }
export interface DependencyNode<T> { task: T; children: DependencyNode<T>[] }
export function buildTaskTree(projects: Array<{ id: string; name: string }>, agents: Array<{ id: string; name: string }>, teams: Record<string, TreeMember[]>, tasks: TreeTask[]): TreeBranch[]
export function filterTasks<T extends TreeTask>(tasks: T[], filter: TaskFilter, teams: Record<string, TreeMember[]>): T[]
export function dependencyTree<T extends TreeTask>(tasks: T[], rootId: string): DependencyNode<T>[]
```
2. filterTasks: projectId keeps that project; role keeps tasks whose agent has that role in the team of the task project; a non-empty agentId keeps that agent; agentId equal to the empty string keeps tasks with no agent or an agent not in the team of the project. Keep input order.
3. buildTaskTree: one branch per project, key p:<id>. count is the number of tasks, open the number with status other than done. Children: one branch per role present in the team, in the order coordinator, worker, reviewer, monitor, labels Coordinators, Workers, Reviewers, Monitors, key p:<id>/r:<role>, filter {projectId, role}; under it one branch per member, key p:<id>/a:<agentId>, label the agent name or the id when unknown, filter {projectId, agentId}. Then a branch Unassigned (key p:<id>/unassigned, filter {projectId, agentId: ''}) only when it has tasks.
4. dependencyTree: children of rootId are its dependencyTaskIds found in tasks, recursively. A task already on the current path is not repeated. Unknown ids are skipped.

CHECK:
- every test in taskTree.test.ts passes
- the only file touched is `desktop/src/renderer/src/command-center/taskTree.ts`
