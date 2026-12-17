// The board filtered by a tree: project, then role, then agent. Cards move by drag or by their menu.
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { Agent, Project, Repository, Task, TaskStatus } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import type { MenuNode } from '../cascadeMenu';
import { taskAttention } from '../agentStatus';
import { buildTaskTree, dependencyTree, filterTasks, type DependencyNode, type TaskFilter, type TreeBranch, type TreeMember } from '../taskTree';
import { CascadeMenu } from '../components/CascadeMenu';
import { AttentionGlyph, TaskStatusBadge } from '../components/AttentionBadge';
import { TaskWorkspaceDialog } from '../components/TaskWorkspaceAction';
import { useLiveSessions } from '../useLiveSessions';
import { linkedTaskSession, openTaskSession } from '../taskWorkspace';
import './taskTree.css';

interface Props {
  tasks: Task[];
  projects: Project[];
  repositories?: Repository[];
  agents: Agent[];
  initialFilter?: TaskFilter;
  onToast?: (msg: string) => void;
  onWorkspaceCreated?: () => void | Promise<void>;
  onMove: (taskId: string, status: TaskStatus) => Promise<void>;
  onAssign: (taskId: string, agentId: string) => Promise<void>;
  onOpen: (taskId: string) => void;
}

const COLUMNS: Array<[TaskStatus, string]> = [
  ['backlog', 'Backlog'],
  ['todo', 'To do'],
  ['in_progress', 'In progress'],
  ['in_review', 'In review'],
  ['blocked', 'Blocked'],
  ['done', 'Done'],
];

const same = (a: TaskFilter, b: TaskFilter): boolean => a.projectId === b.projectId && a.role === b.role && a.agentId === b.agentId;

function Dependencies({ nodes }: { nodes: DependencyNode<Task>[] }): ReactElement {
  return (
    <ul>
      {nodes.map((node) => (
        <li key={node.task.id} className={node.task.status === 'done' ? 'is-done' : ''}>
          {node.task.title}
          {node.children.length > 0 && <Dependencies nodes={node.children} />}
        </li>
      ))}
    </ul>
  );
}

export function TaskTreeBoard({ tasks, projects, repositories = [], agents, initialFilter, onToast, onWorkspaceCreated, onMove, onAssign, onOpen }: Props): ReactElement {
  const sessions = useLiveSessions();
  const [teams, setTeams] = useState<Record<string, TreeMember[]>>({});
  const [names, setNames] = useState<Array<{ id: string; name: string }>>([]);
  const [filter, setFilter] = useState<TaskFilter>(initialFilter ?? {});
  const [over, setOver] = useState<TaskStatus | null>(null);
  const [menu, setMenu] = useState<{ task: Task; anchor: HTMLElement } | null>(null);
  const [workspaceTask, setWorkspaceTask] = useState<Task | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(() => {
    if (initialFilter) setFilter(initialFilter);
  }, [initialFilter]);

  const projectIds = projects.map((project) => project.id).join(',');
  useEffect(() => {
    let live = true;
    void Promise.allSettled(projects.map((project) => api.getProjectTeam(project.id))).then((results) => {
      if (!live) return;
      const nextTeams: Record<string, TreeMember[]> = {};
      const nextNames = new Map<string, string>();
      results.forEach((result, index) => {
        if (result.status !== 'fulfilled') return;
        nextTeams[projects[index]!.id] = result.value.members;
        for (const agent of result.value.available_agents ?? []) nextNames.set(agent.id, agent.name);
      });
      setTeams(nextTeams);
      setNames([...nextNames].map(([id, name]) => ({ id, name })));
    });
    return () => {
      live = false;
    };
  }, [projectIds]);

  const everyone = useMemo(() => [...names, ...agents.map((agent) => ({ id: agent.id, name: agent.name }))], [names, agents]);
  const treeTasks = useMemo(() => tasks, [tasks]);
  const tree = useMemo(() => buildTaskTree(projects, everyone, teams, treeTasks), [projects, everyone, teams, treeTasks]);
  const shown = filterTasks(treeTasks, filter, teams);
  const agentName = (id?: string): string => (id ? (everyone.find((agent) => agent.id === id)?.name ?? id) : 'Unassigned');

  // A team has a dozen agents: the tree lists only the ones that hold a task, plus the selected one.
  const relevant = (nodes: TreeBranch[]): TreeBranch[] => nodes.filter((node) => node.count > 0 || same(node.filter, filter));

  const branch = (node: TreeBranch, depth: number): ReactElement => (
    <li key={node.key} role="treeitem" aria-selected={same(node.filter, filter)}>
      <button type="button" style={{ paddingLeft: 8 + depth * 14 }} className={same(node.filter, filter) ? 'is-selected' : ''} onClick={() => setFilter(node.filter)}>
        <span>{node.filter.agentId === '' ? 'Unassigned or outside the team' : node.label}</span>
        <em title={`${node.open} open of ${node.count}`}>{node.open}/{node.count}</em>
      </button>
      {relevant(node.children).length > 0 && <ul role="group">{relevant(node.children).map((child) => branch(child, depth + 1))}</ul>}
    </li>
  );

  const assignable = (task: Task): MenuNode[] => {
    const roster = (teams[task.projectId] ?? []).map((member) => ({ id: member.agent_id, name: agentName(member.agent_id), section: 'Project team' }));
    const others = agents.filter((agent) => !roster.some((member) => member.id === agent.id)).map((agent) => ({ id: agent.id, name: agent.name, section: 'Other agents' }));
    return [...roster, ...others].map((agent) => ({
      id: `assign:${agent.id}`,
      label: agent.name,
      section: agent.section,
      dot: 'agent' as const,
      checked: task.assigneeAgentId === agent.id,
      onSelect: () => void onAssign(task.id, agent.id),
    }));
  };

  const menuNodes = (task: Task): MenuNode[] => {
    const linked = linkedTaskSession(task, sessions);
    return [
      {
        id: 'workspace',
        label: linked ? 'Open workspace' : 'Start workspace',
        onSelect: () => {
          if (linked) openTaskSession(linked);
          else setWorkspaceTask(task);
        },
      },
      { id: 'open', label: 'Open details', onSelect: () => onOpen(task.id) },
      {
        id: 'move',
        label: 'Move to',
        children: COLUMNS.map(([status, label]) => ({ id: `move:${status}`, label, checked: task.status === status, onSelect: () => void onMove(task.id, status) })),
      },
      {
        id: 'assign',
        label: 'Assign to',
        children: [
          {
            id: 'assign:',
            label: 'Unassigned',
            section: 'Unassigned',
            checked: !task.assigneeAgentId,
            onSelect: () => void onAssign(task.id, ''),
          },
          ...assignable(task),
        ],
      },
    ];
  };

  return (
    <div className="kp-tree-board">
      <nav className="kp-tree" aria-label="Filter by project, role and agent">
        <ul role="tree">
          <li role="treeitem" aria-selected={same({}, filter)}>
            <button type="button" className={same({}, filter) ? 'is-selected' : ''} onClick={() => setFilter({})}>
              <span>All projects</span>
              <em>{tasks.filter((task) => task.status !== 'done').length}/{tasks.length}</em>
            </button>
          </li>
          {tree.map((node) => branch(node, 0))}
        </ul>
      </nav>
      <div className="kp-columns">
        {COLUMNS.map(([status, label]) => {
          const list = shown.filter((task) => task.status === status);
          return (
            <section
              key={status}
              className={`kp-column${over === status ? ' is-over' : ''}`}
              aria-label={label}
              onDragOver={(event) => {
                event.preventDefault();
                setOver(status);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setOver(null);
                const id = event.dataTransfer.getData('text/plain');
                if (tasks.some((task) => task.id === id && task.status !== status)) void onMove(id, status);
              }}
            >
              <h3>
                <AttentionGlyph state={taskAttention(status)} /> {label} <span>{list.length}</span>
              </h3>
              {list.length === 0 && <p>Nothing here. Drag a card in.</p>}
              {list.map((task) => {
                const needs = dependencyTree(tasks, task.id);
                return (
                  <article key={task.id} className="kp-card" draggable onDragStart={(event) => event.dataTransfer.setData('text/plain', task.id)}>
                    <header>
                      <button type="button" className="kp-card-title" onClick={() => onOpen(task.id)}>
                        {task.title}
                      </button>
                      <button type="button" className="kp-card-more" aria-label={`Actions for ${task.title}`} aria-haspopup="menu" onClick={(event) => setMenu({ task, anchor: event.currentTarget })}>
                        <MoreHorizontal size={14} aria-hidden="true" />
                      </button>
                    </header>
                    <p className="kp-card-meta">
                      {task.key} · {task.priority} · {agentName(task.assigneeAgentId)}
                    </p>
                    <TaskStatusBadge status={task.status} className="kp-card-status" />
                    {task.status === 'blocked' && task.blockedReason && <p className="kp-card-blocked">{task.blockedReason}</p>}
                    {needs.length > 0 && (
                      <details>
                        <summary>Needs {needs.length} task{needs.length === 1 ? '' : 's'}</summary>
                        <Dependencies nodes={needs} />
                      </details>
                    )}
                  </article>
                );
              })}
            </section>
          );
        })}
      </div>
      {menu && <CascadeMenu anchor={menu.anchor} label={`Actions for ${menu.task.title}`} nodes={menuNodes(menu.task)} onClose={closeMenu} />}
      <TaskWorkspaceDialog
        task={workspaceTask}
        projects={projects}
        repositories={repositories}
        onClose={() => setWorkspaceTask(null)}
        onCreated={onWorkspaceCreated}
        onToast={onToast}
      />
    </div>
  );
}
