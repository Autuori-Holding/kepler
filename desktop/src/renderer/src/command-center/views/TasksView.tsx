import { TaskTreeBoard } from './TaskTreeBoard';
import type { TaskFilter } from '../taskTree';
import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react';
import { ArrowUpRight, Plus, Search, Trash2 } from 'lucide-react';
import type { Agent, Project, Repository, Task, TaskPriority, TaskStatus, UserPublic } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import { sliceWithShowMore } from '../uiPrimitives';
import { EmptyStateCard, FilterChipBar, ListShowMore, SideSheet } from '../components/UiStates';

interface TasksViewProps {
  tasks: Task[];
  projects: Project[];
  repositories: Repository[];
  members: UserPublic[];
  agents: Agent[];
  currentUser: UserPublic;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  hideHeader?: boolean;
  treeFilter?: TaskFilter;
}

type ViewTab = 'tree' | 'list' | 'board' | 'timeline' | 'my_work' | 'team_work' | 'blocked' | 'completed';

const STATUSES: TaskStatus[] = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done'];
const STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  in_review: 'In Review',
  blocked: 'Blocked',
  done: 'Done',
};

export function TasksView({
  tasks,
  projects,
  repositories,
  members,
  agents,
  currentUser,
  onRefresh,
  onToast,
  hideHeader = false,
  treeFilter,
}: TasksViewProps): ReactElement {
  const [viewTab, setViewTab] = useState<ViewTab>(treeFilter ? 'tree' : 'list');
  useEffect(() => {
    if (treeFilter) setViewTab('tree');
  }, [treeFilter]);
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  // Create form state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '');
  const [repositoryId, setRepositoryId] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [status, setStatus] = useState<TaskStatus>('todo');
  const [assigneeUserId, setAssigneeUserId] = useState('');
  const [assigneeAgentId, setAssigneeAgentId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [linkedPrUrl, setLinkedPrUrl] = useState('');
  const [blockedReason, setBlockedReason] = useState('');
  const [blockedBy, setBlockedBy] = useState('');
  const [evidenceInput, setEvidenceInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [listLimit, setListLimit] = useState(15);

  const projectScoped = useMemo(
    () => tasks.filter((t) => projectFilter === 'all' || t.projectId === projectFilter),
    [tasks, projectFilter],
  );

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projectScoped.filter((t) => {
      if (viewTab === 'my_work' && !(t.assigneeUserId === currentUser.id && t.status !== 'done')) return false;
      if (viewTab === 'team_work' && t.status === 'done') return false;
      if (viewTab === 'blocked' && t.status !== 'blocked') return false;
      if (viewTab === 'completed' && t.status !== 'done') return false;
      if (!q) return true;
      return `${t.key} ${t.title} ${t.description ?? ''} ${t.priority} ${t.status}`.toLowerCase().includes(q);
    });
  }, [projectScoped, viewTab, currentUser.id, searchQuery]);

  const listSlice = sliceWithShowMore(filtered, listLimit);

  const activeTask = tasks.find((t) => t.id === selectedTaskId) ?? null;

  function projectName(id: string): string {
    return projects.find((p) => p.id === id)?.key ?? id;
  }

  function userName(id?: string): string {
    if (!id) return 'Unassigned';
    return members.find((m) => m.id === id)?.name ?? id;
  }

  function agentName(id?: string): string {
    if (!id) return 'None';
    return agents.find((a) => a.id === id)?.name ?? id;
  }

  async function handleCreate(e: FormEvent): Promise<void> {
    e.preventDefault();
    const targetProj = projectId || projects[0]?.id;
    if (!targetProj) {
      onToast('Create a project first');
      return;
    }
    setBusy(true);
    try {
      const { task } = await api.createTask({
        title,
        description,
        projectId: targetProj,
        repositoryId: repositoryId || undefined,
        priority,
        status,
        assigneeUserId: assigneeUserId || undefined,
        assigneeAgentId: assigneeAgentId || undefined,
        dueDate: dueDate || undefined,
        linkedPrUrl: linkedPrUrl || undefined,
        blockedReason: status === 'blocked' ? blockedReason : undefined,
        blockedBy: status === 'blocked' ? blockedBy : undefined,
      });
      setTitle('');
      setDescription('');
      setLinkedPrUrl('');
      setBlockedReason('');
      setBlockedBy('');
      setShowCreate(false);
      setSelectedTaskId(task.id);
      await onRefresh();
      onToast(`Created task ${task.key}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create task');
    } finally {
      setBusy(false);
    }
  }

  async function handleStatusChange(taskId: string, nextStatus: TaskStatus): Promise<void> {
    try {
      await api.updateTask(taskId, { status: nextStatus });
      await onRefresh();
      onToast(`Task moved to ${STATUS_LABELS[nextStatus]}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update task');
    }
  }

  async function handleAddEvidence(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!activeTask || !evidenceInput.trim()) return;
    try {
      await api.updateTask(activeTask.id, { addEvidence: evidenceInput.trim() });
      setEvidenceInput('');
      await onRefresh();
      onToast('Evidence attached to task');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add evidence');
    }
  }

  async function handleDeleteTask(task: Task): Promise<void> {
    try {
      await api.deleteTask(task.id);
      if (selectedTaskId === task.id) setSelectedTaskId(null);
      await onRefresh();
      onToast(`Deleted task ${task.key}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to delete task');
    }
  }

  return (
    <div className="kp-view-page">
      {!hideHeader ? (
        <header className="kp-view-header">
          <div>
            <h1 className="kp-view-title">Tasks</h1>
            <p className="kp-view-subtitle">
              Engineering backlog, human and agent assignment, linked pull requests, and verification evidence.
            </p>
          </div>
          <div className="kp-view-actions">
            <select
              aria-label="Filter by project"
              className="cc-select"
              style={{ width: 176 }}
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
            >
              <option value="all">All Projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.key} · {p.name}</option>
              ))}
            </select>
            <button type="button" className="cc-btn cc-btn-primary" onClick={() => setShowCreate(true)}>
              <Plus size={14} aria-hidden="true" />
              <span>New Task</span>
            </button>
          </div>
        </header>
      ) : (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <select
            aria-label="Filter by project"
            className="cc-select"
            style={{ width: 176 }}
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
          >
            <option value="all">All Projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.key} · {p.name}</option>
            ))}
          </select>
          <button type="button" className="cc-btn cc-btn-primary cc-btn-sm" onClick={() => setShowCreate(true)}>
            <Plus size={14} aria-hidden="true" />
            <span>New Task</span>
          </button>
        </div>
      )}

      <div className="kp-view-toolbar">
        <label className="kp-search-field">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search tasks"
            placeholder="Search tasks by key, title, priority, or status..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </label>
        <FilterChipBar
          label="Task views"
          activeId={viewTab}
          onChange={(id) => setViewTab(id as ViewTab)}
          chips={[
            { id: 'tree', label: 'Tree board', count: projectScoped.length },
            { id: 'list', label: 'List', count: projectScoped.length },
            { id: 'board', label: 'Board', count: projectScoped.length },
            { id: 'timeline', label: 'Timeline', count: projectScoped.length },
            { id: 'my_work', label: 'My Work', count: projectScoped.filter((t) => t.assigneeUserId === currentUser.id && t.status !== 'done').length },
            { id: 'team_work', label: 'Team Work', count: projectScoped.filter((t) => t.status !== 'done').length },
            { id: 'blocked', label: 'Blocked', count: projectScoped.filter((t) => t.status === 'blocked').length },
            { id: 'completed', label: 'Completed', count: projectScoped.filter((t) => t.status === 'done').length },
          ]}
        />
      </div>

      <SideSheet
        open={showCreate}
        title="New Task"
        subtitle="Track scope, assignees, pull requests, and verification criteria."
        onClose={() => setShowCreate(false)}
      >
        <form onSubmit={handleCreate} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="cc-field">
            <label className="cc-label">Task Title</label>
            <input className="cc-input" placeholder="Implement webhook signature verification" value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus />
          </div>
          <div className="cc-field">
            <label className="cc-label">Project</label>
            <select className="cc-select" value={projectId || projects[0]?.id || ''} onChange={(e) => setProjectId(e.target.value)} required>
              {projects.length === 0 && <option value="">Create a project first</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.key} · {p.name}</option>
              ))}
            </select>
          </div>
          <div className="cc-field">
            <label className="cc-label">Description &amp; Acceptance Criteria</label>
            <textarea className="cc-textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Technical scope, verification steps, and rollback criteria" />
          </div>
          <div className="cc-field">
            <label className="cc-label">Repository (optional)</label>
            <select className="cc-select" value={repositoryId} onChange={(e) => setRepositoryId(e.target.value)}>
              <option value="">None</option>
              {repositories.map((r) => (
                <option key={r.id} value={r.id}>{r.fullName}</option>
              ))}
            </select>
          </div>
          <div className="cc-grid-2">
            <div className="cc-field">
              <label className="cc-label">Priority</label>
              <select className="cc-select" value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </div>
            <div className="cc-field">
              <label className="cc-label">Status</label>
              <select className="cc-select" value={status} onChange={(e) => setStatus(e.target.value as TaskStatus)}>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>{STATUS_LABELS[s]}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="cc-grid-2">
            <div className="cc-field">
              <label className="cc-label">Human Assignee</label>
              <select className="cc-select" value={assigneeUserId} onChange={(e) => setAssigneeUserId(e.target.value)}>
                <option value="">Unassigned</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>{m.name} ({m.role})</option>
                ))}
              </select>
            </div>
            <div className="cc-field">
              <label className="cc-label">Assigned AI Agent</label>
              <select className="cc-select" value={assigneeAgentId} onChange={(e) => setAssigneeAgentId(e.target.value)}>
                <option value="">None</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({a.provider})</option>
                ))}
              </select>
            </div>
          </div>
          <div className="cc-grid-2">
            <div className="cc-field">
              <label className="cc-label">Due Date</label>
              <input type="date" className="cc-input" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            </div>
            <div className="cc-field">
              <label className="cc-label">Linked Pull Request URL</label>
              <input className="cc-input" placeholder="https://github.com/org/repo/pull/42" value={linkedPrUrl} onChange={(e) => setLinkedPrUrl(e.target.value)} />
            </div>
          </div>
          {status === 'blocked' && (
            <div className="cc-grid-2">
              <div className="cc-field">
                <label className="cc-label">Blocked Reason</label>
                <input className="cc-input" value={blockedReason} onChange={(e) => setBlockedReason(e.target.value)} placeholder="Waiting on staging DB migration" />
              </div>
              <div className="cc-field">
                <label className="cc-label">Blocked By</label>
                <input className="cc-input" value={blockedBy} onChange={(e) => setBlockedBy(e.target.value)} placeholder="Infra Security" />
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button type="submit" className="cc-btn cc-btn-primary" disabled={busy || projects.length === 0}>Create Task</button>
            <button type="button" className="cc-btn" onClick={() => setShowCreate(false)}>Cancel</button>
          </div>
        </form>
      </SideSheet>

      {viewTab === 'tree' ? (
        <TaskTreeBoard
          tasks={filtered}
          projects={projects}
          agents={agents}
          initialFilter={treeFilter}
          onMove={handleStatusChange}
          onAssign={async (taskId, agentId) => {
            try {
              await api.updateTask(taskId, { assigneeAgentId: agentId });
              await onRefresh();
              onToast('Task assigned');
            } catch (err) {
              onToast(err instanceof Error ? err.message : 'Failed to assign task');
            }
          }}
          onOpen={(taskId) => setSelectedTaskId(taskId)}
        />
      ) : viewTab === 'board' ? (
        <div className="cc-board">
          {STATUSES.map((col) => {
            const colTasks = filtered.filter((t) => t.status === col);
            return (
              <div className="cc-board-col" key={col}>
                <div className="cc-board-col-head">
                  <span>{STATUS_LABELS[col]}</span>
                  <span className="cc-mono" style={{ color: 'var(--cc-text-3)' }}>{colTasks.length}</span>
                </div>
                <div className="cc-board-cards">
                  {colTasks.map((t) => (
                    <div className="cc-board-card" key={t.id} onClick={() => setSelectedTaskId(t.id)}>
                      <div className="cc-mono" style={{ fontSize: 11, color: 'var(--cc-text-3)' }}>{t.key} · {t.priority}</div>
                      <div style={{ fontWeight: 500, margin: '4px 0' }}>{t.title}</div>
                      <div className="cc-row-meta">{userName(t.assigneeUserId)}</div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : viewTab === 'timeline' ? (
        <div className="cc-panel">
          <div className="cc-panel-head">
            <h2 className="cc-panel-title">Delivery Timeline ({filtered.length} tasks)</h2>
          </div>
          {filtered.length === 0 ? (
            <div className="cc-empty">No tasks match this view.</div>
          ) : (
            <div className="cc-row-list">
              {[...filtered]
                .sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'))
                .map((t) => (
                  <div className="cc-row-item" key={t.id} onClick={() => setSelectedTaskId(t.id)} style={{ cursor: 'pointer' }}>
                    <div>
                      <div className="cc-row-title">
                        <span className="cc-mono" style={{ color: 'var(--cc-text-3)', marginRight: 8 }}>{t.key}</span>
                        {t.title}
                      </div>
                      <div className="cc-row-meta">
                        {projectName(t.projectId)} · {userName(t.assigneeUserId)} · {t.status.replace('_', ' ')}
                      </div>
                    </div>
                    <div className="cc-mono" style={{ fontSize: 12, color: t.dueDate ? 'var(--cc-text)' : 'var(--cc-text-3)' }}>
                      {t.dueDate || 'No due date'}
                    </div>
                  </div>
                ))}
            </div>
          )}
        </div>
      ) : (
        <div className="cc-grid-main-side">
          <div className="cc-panel">
            <div className="cc-panel-head">
              <h2 className="cc-panel-title">Tasks ({filtered.length})</h2>
            </div>
            {listSlice.visible.length === 0 ? (
              <EmptyStateCard
                title="No tasks in this view"
                description="Create an engineering task to track deliverables, blockers, linked PRs, and agent runs."
                actionLabel="New Task"
                onAction={() => setShowCreate(true)}
              />
            ) : (
              <>
                <div className="kp-table-wrap">
                  <table className="cc-table">
                    <thead>
                      <tr>
                        <th>Key</th>
                        <th>Title</th>
                        <th>Status</th>
                        <th>Priority</th>
                        <th>Assignee</th>
                        <th>Due</th>
                      </tr>
                    </thead>
                    <tbody>
                      {listSlice.visible.map((t) => (
                        <tr
                          key={t.id}
                          onClick={() => setSelectedTaskId(t.id)}
                          style={{ cursor: 'pointer', background: activeTask?.id === t.id ? 'var(--cc-accent-subtle)' : undefined }}
                        >
                          <td data-label="Key" className="cc-mono" style={{ fontWeight: 600 }}>{t.key}</td>
                          <td data-label="Title">
                            <div style={{ fontWeight: 500 }}>{t.title}</div>
                            {t.status === 'blocked' && t.blockedReason && (
                              <div className="cc-row-meta" style={{ color: 'var(--cc-warn)' }}>Blocked: {t.blockedReason}</div>
                            )}
                          </td>
                          <td data-label="Status" onClick={(e) => e.stopPropagation()}>
                            <select
                              aria-label={`Status for ${t.key}`}
                              className="cc-select"
                              style={{ padding: '3px 6px', fontSize: 12 }}
                              value={t.status}
                              onChange={(e) => void handleStatusChange(t.id, e.target.value as TaskStatus)}
                            >
                              {STATUSES.map((s) => (
                                <option key={s} value={s}>{STATUS_LABELS[s]}</option>
                              ))}
                            </select>
                          </td>
                          <td data-label="Priority">
                            <span className={`cc-status ${t.priority === 'critical' ? 'danger' : t.priority === 'high' ? 'warn' : ''}`}>
                              <span className="cc-status-dot" aria-hidden="true" />
                              {t.priority}
                            </span>
                          </td>
                          <td data-label="Assignee">{userName(t.assigneeUserId)}</td>
                          <td data-label="Due" className="cc-mono" style={{ fontSize: 12 }}>{t.dueDate || 'None'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <ListShowMore
                  remaining={listSlice.remaining}
                  total={listSlice.total}
                  onShowMore={() => setListLimit((n) => n + 15)}
                />
              </>
            )}
          </div>

          <div className="cc-panel">
            <div className="cc-panel-head">
              <h2 className="cc-panel-title">{activeTask ? `${activeTask.key} Detail` : 'Task Inspector'}</h2>
              {activeTask && (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-danger"
                  onClick={() => void handleDeleteTask(activeTask)}
                  title="Delete task"
                >
                  <Trash2 size={12} /> Delete
                </button>
              )}
            </div>
            {activeTask ? (
              <div className="cc-panel-body">
                <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4 }}>{activeTask.title}</div>
                <div className="cc-row-meta" style={{ marginBottom: 12 }}>
                  Project {projectName(activeTask.projectId)} · Priority {activeTask.priority} · Human: {userName(activeTask.assigneeUserId)} · Agent: {agentName(activeTask.assigneeAgentId)}
                </div>
                <p style={{ margin: '0 0 12px', color: 'var(--cc-text-2)' }}>
                  {activeTask.description || 'No description provided.'}
                </p>
                {activeTask.linkedPrUrl && (
                  <div style={{ marginBottom: 12 }}>
                    <a href={activeTask.linkedPrUrl} target="_blank" rel="noopener noreferrer" className="cc-link">
                      Linked Pull Request <ArrowUpRight size={12} style={{ verticalAlign: 'middle' }} />
                    </a>
                  </div>
                )}
                <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 6 }}>Evidence ({activeTask.evidence.length})</div>
                {activeTask.evidence.map((ev, i) => (
                  <div key={i} className="cc-row-meta" style={{ padding: '4px 0', borderBottom: '1px solid var(--cc-border)' }}>
                    {ev}
                  </div>
                ))}
                <form onSubmit={handleAddEvidence} style={{ display: 'flex', gap: 6, marginTop: 8, marginBottom: 14 }}>
                  <input
                    className="cc-input"
                    placeholder="Attach test output, commit SHA, or artifact note"
                    value={evidenceInput}
                    onChange={(e) => setEvidenceInput(e.target.value)}
                  />
                  <button type="submit" className="cc-btn cc-btn-sm">Add</button>
                </form>

                <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 6 }}>Event History</div>
                {activeTask.events.map((ev) => (
                  <div key={ev.id} className="cc-row-meta" style={{ padding: '5px 0', borderBottom: '1px solid var(--cc-border)' }}>
                    {ev.actor}: {ev.summary} · {new Date(ev.timestamp).toLocaleString()}
                  </div>
                ))}
              </div>
            ) : (
              <div className="cc-empty">Select a task to inspect details, linked PRs, evidence, and history.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
