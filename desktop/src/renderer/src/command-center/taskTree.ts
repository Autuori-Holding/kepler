export interface TreeTask { id: string; projectId: string; assigneeAgentId?: string; status: string; dependencyTaskIds: string[] }
export interface TreeMember { agent_id: string; role: string }
export interface TaskFilter { projectId?: string; role?: string; agentId?: string; taskId?: string }
export interface TreeBranch { key: string; label: string; count: number; open: number; filter: TaskFilter; children: TreeBranch[] }
export interface DependencyNode<T> { task: T; children: DependencyNode<T>[] }

const roleOrder = ['coordinator', 'worker', 'reviewer', 'monitor'] as const;
const roleLabels: Record<(typeof roleOrder)[number], string> = {
  coordinator: 'Coordinators',
  worker: 'Workers',
  reviewer: 'Reviewers',
  monitor: 'Monitors',
};

export function filterTasks<T extends TreeTask>(tasks: T[], filter: TaskFilter, teams: Record<string, TreeMember[]>): T[] {
  return tasks.filter((task) => {
    if (filter.projectId !== undefined && task.projectId !== filter.projectId) return false;

    const members = teams[task.projectId] ?? [];
    if (filter.role !== undefined && !members.some((member) => member.agent_id === task.assigneeAgentId && member.role === filter.role)) return false;

    if (filter.agentId !== undefined) {
      if (filter.agentId === '') {
        if (task.assigneeAgentId && members.some((member) => member.agent_id === task.assigneeAgentId)) return false;
      } else if (task.assigneeAgentId !== filter.agentId) {
        return false;
      }
    }

    return true;
  });
}

export function buildTaskTree(
  projects: Array<{ id: string; name: string }>,
  agents: Array<{ id: string; name: string }>,
  teams: Record<string, TreeMember[]>,
  tasks: TreeTask[],
): TreeBranch[] {
  return projects.map((project) => {
    const projectTasks = filterTasks(tasks, { projectId: project.id }, teams);
    const members = teams[project.id] ?? [];
    const children: TreeBranch[] = [];

    for (const role of roleOrder) {
      const roleMembers = members.filter((member) => member.role === role);
      if (roleMembers.length === 0) continue;

      const roleFilter: TaskFilter = { projectId: project.id, role };
      const roleTasks = filterTasks(tasks, roleFilter, teams);
      const memberBranches = roleMembers.map((member): TreeBranch => {
        const filter: TaskFilter = { projectId: project.id, agentId: member.agent_id };
        const memberTasks = filterTasks(tasks, filter, teams);
        return {
          key: `p:${project.id}/a:${member.agent_id}`,
          label: agents.find((agent) => agent.id === member.agent_id)?.name ?? member.agent_id,
          count: memberTasks.length,
          open: memberTasks.filter((task) => task.status !== 'done').length,
          filter,
          children: [],
        };
      });

      children.push({
        key: `p:${project.id}/r:${role}`,
        label: roleLabels[role],
        count: roleTasks.length,
        open: roleTasks.filter((task) => task.status !== 'done').length,
        filter: roleFilter,
        children: memberBranches,
      });
    }

    const unassignedFilter: TaskFilter = { projectId: project.id, agentId: '' };
    const unassignedTasks = filterTasks(tasks, unassignedFilter, teams);
    if (unassignedTasks.length > 0) {
      children.push({
        key: `p:${project.id}/unassigned`,
        label: 'Unassigned',
        count: unassignedTasks.length,
        open: unassignedTasks.filter((task) => task.status !== 'done').length,
        filter: unassignedFilter,
        children: [],
      });
    }

    return {
      key: `p:${project.id}`,
      label: project.name,
      count: projectTasks.length,
      open: projectTasks.filter((task) => task.status !== 'done').length,
      filter: { projectId: project.id },
      children,
    };
  });
}

export function dependencyTree<T extends TreeTask>(tasks: T[], rootId: string): DependencyNode<T>[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));

  const buildChildren = (task: T, path: Set<string>): DependencyNode<T>[] => task.dependencyTaskIds.flatMap((dependencyId) => {
    const dependency = byId.get(dependencyId);
    if (!dependency || path.has(dependencyId)) return [];

    const nextPath = new Set(path);
    nextPath.add(dependencyId);
    return [{ task: dependency, children: buildChildren(dependency, nextPath) }];
  });

  const root = byId.get(rootId);
  if (!root) return [];
  return buildChildren(root, new Set([rootId]));
}
