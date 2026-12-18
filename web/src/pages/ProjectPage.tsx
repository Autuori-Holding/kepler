import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { ProductionView, Project, ProjectBoardTask, ProjectMessage, Run } from '../api/types';
import { navigate, runPath } from '../router';
import { ArrowRightIcon, ChevronLeftIcon, PlusIcon } from '../components/Icons';
import {
  EmptyState,
  ErrorNotice,
  LoadingLine,
  PageHeader,
  Panel,
  StatusPill,
  formatRelative,
} from '../components/ui';

export function ProjectPage({ projectId }: { projectId: string }) {
  const [project, setProject] = useState<Project | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [cards, setCards] = useState<ProjectBoardTask[]>([]);
  const [messages, setMessages] = useState<ProjectMessage[]>([]);
  const [production, setProduction] = useState<ProductionView | null>(null);
  const [unread, setUnread] = useState(0);
  const [handoffTo, setHandoffTo] = useState('');
  const [handoffTask, setHandoffTask] = useState('');
  const [handoffSubject, setHandoffSubject] = useState('');
  const [handoffBody, setHandoffBody] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [goal, setGoal] = useState('');
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskBusy, setTaskBusy] = useState<string | null>(null);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [editingCardTitle, setEditingCardTitle] = useState('');

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const [projectList, runList, cardList, messageList, productionView] = await Promise.all([
        api.listProjects(),
        api.listRuns(projectId),
        api.listProjectCards(),
        api.listProjectMessages(projectId),
        api.getProjectProduction(projectId),
      ]);
      setProject(projectList.items.find((item) => item.id === projectId) ?? null);
      setRuns(runList);
      setCards(cardList.filter((card) => card.projectId === projectId));
      setMessages(messageList.messages);
      setUnread(messageList.unreadCount);
      setProduction(productionView);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load the project');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, [projectId]);

  async function onCreateRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = goal.trim();
    if (!trimmed) return;

    setSubmitting(true);
    setError(null);
    try {
      const run = await api.createRun(projectId, trimmed);
      setRuns((current) => [run, ...current]);
      setGoal('');
      setCreating(false);
      navigate(runPath(run.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the run');
    } finally {
      setSubmitting(false);
    }
  }

  async function onMarkRead(messageId: string): Promise<void> {
    try {
      await api.markProjectMessageRead(projectId, messageId);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not mark the handoff read');
    }
  }

  async function onCreateHandoff(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!handoffTo.trim() || !handoffSubject.trim() || !handoffBody.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.createProjectMessage(projectId, {
        taskId: handoffTask || undefined,
        toSessionId: handoffTo.trim(),
        subject: handoffSubject.trim(),
        body: handoffBody.trim(),
      });
      setHandoffTo('');
      setHandoffTask('');
      setHandoffSubject('');
      setHandoffBody('');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not post the handoff');
    } finally {
      setSubmitting(false);
    }
  }

  async function onCreateCard(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = taskTitle.trim();
    if (!title) return;
    setTaskBusy('new');
    setError(null);
    try {
      await api.createProjectCard({ projectId, title, status: 'todo', priority: 'medium' });
      setTaskTitle('');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the task');
    } finally {
      setTaskBusy(null);
    }
  }

  async function onUpdateCard(id: string, patch: Partial<Pick<ProjectBoardTask, 'title' | 'status' | 'priority'>>) {
    setTaskBusy(id);
    setError(null);
    try {
      await api.updateProjectCard(id, patch);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the task');
    } finally {
      setTaskBusy(null);
    }
  }

  async function onDeleteCard(id: string) {
    setTaskBusy(id);
    setError(null);
    try {
      await api.deleteProjectCard(id);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete the task');
    } finally {
      setTaskBusy(null);
    }
  }

  if (loading) {
    return (
      <div className="k-page">
        <LoadingLine label="Loading project" />
      </div>
    );
  }

  if (!project) {
    return (
      <div className="k-page">
        <ErrorNotice message={error ?? 'This project does not exist in your organization.'} onRetry={() => void load()} />
        <button type="button" className="k-button k-button--ghost" onClick={() => navigate('/projects')}>
          <ChevronLeftIcon size={16} />
          Back to projects
        </button>
      </div>
    );
  }

  return (
    <div className="k-page">
      <button type="button" className="k-back" onClick={() => navigate('/projects')}>
        <ChevronLeftIcon size={15} />
        Projects
      </button>

      <PageHeader
        eyebrow="Project"
        title={project.name}
        description={`Created ${new Date(project.created_at).toLocaleDateString()}. Each run is a goal with its own task graph and evidence.`}
        actions={
          <button
            type="button"
            className="k-button k-button--primary"
            onClick={() => setCreating((value) => !value)}
          >
            <PlusIcon size={16} />
            New run
          </button>
        }
      />

      {error && <ErrorNotice message={error} onRetry={() => void load()} />}

      {creating && (
        <Panel className="k-create-panel">
          <form className="k-form k-form--run" onSubmit={onCreateRun}>
            <label className="k-field">
              <span className="k-field__label">Goal</span>
              <textarea
                className="k-textarea"
                autoFocus
                required
                rows={3}
                value={goal}
                onChange={(event) => setGoal(event.target.value)}
                placeholder="Add input validation to the public API and prove it with tests."
              />
              <span className="k-field__hint">
                Write the outcome, not the steps. Tasks and agents are assigned inside the run.
              </span>
            </label>
            <div className="k-inline-form__actions">
              <button type="button" className="k-button k-button--ghost" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button type="submit" className="k-button k-button--primary" disabled={submitting}>
                {submitting ? 'Starting…' : 'Start run'}
              </button>
            </div>
          </form>
        </Panel>
      )}

      <div className="k-section-head">
        <h2 className="k-section-title">Runs</h2>
        <span className="k-count">{runs.length}</span>
      </div>

      {runs.length === 0 ? (
        <EmptyState
          title="No runs yet"
          description="Start a run with the outcome you want. Kepler keeps the task graph and the evidence together."
          action={
            <button type="button" className="k-button k-button--primary" onClick={() => setCreating(true)}>
              <PlusIcon size={16} />
              Start the first run
            </button>
          }
        />
      ) : (
        <div className="k-list">
          {runs.map((run) => (
            <button
              key={run.id}
              type="button"
              className="k-run-row"
              onClick={() => navigate(runPath(run.id))}
            >
              <span className="k-run-row__status">
                <StatusPill status={run.status} />
              </span>
              <span className="k-run-row__goal">{run.goal}</span>
              <span className="k-run-row__meta">
                Round {run.current_round} · {formatRelative(run.updated_at)}
              </span>
              <span className="k-run-row__arrow" aria-hidden>
                <ArrowRightIcon size={16} />
              </span>
            </button>
          ))}
        </div>
      )}

      {production && (
        <>
          <div className="k-section-head">
            <h2 className="k-section-title">Production</h2>
            <StatusPill status={production.overallStatus} />
          </div>
          <Panel>
            <p className="k-description">
              {production.services.length === 0
                ? 'No service checks recorded yet: status is unknown, not green.'
                : `${production.services.length} service check(s) · ${production.openIncidents.length} open incident(s) · ${production.failedRuns.length} failed run(s) · ${production.activeAgents.length} active agent(s)`}
            </p>
            {production.lastRelease && (
              <p className="k-description">
                Last release {production.lastRelease.version}
                {production.lastRelease.commitSha ? ` (${production.lastRelease.commitSha.slice(0, 8)})` : ''} · {formatRelative(production.lastRelease.deployedAt)}
              </p>
            )}
            {production.services.map((service) => (
              <div key={service.id} className="k-list__row">
                <span>{service.serviceName}</span>
                <span className="k-badge">{service.state}</span>
                <span className="k-description">{formatRelative(service.checkedAt)}</span>
              </div>
            ))}
            {production.openIncidents.map((incident) => (
              <div key={incident.id} className="k-list__row">
                <span>{incident.title}</span>
                <span className="k-badge">{incident.severity} · {incident.status}</span>
              </div>
            ))}
            {production.failedRuns.map((run) => (
              <div key={run.id} className="k-list__row">
                <span>Failed run: {run.goal}</span>
                <span className="k-badge">{run.status}</span>
              </div>
            ))}
            {production.activeAgents.map((agent) => (
              <div key={agent.id} className="k-list__row">
                <span>{agent.name} · {agent.cliId}</span>
                <span className="k-badge">{agent.state}</span>
              </div>
            ))}
          </Panel>
        </>
      )}

      <div className="k-section-head">
        <h2 className="k-section-title">Board tasks</h2>
        <span className="k-count">{cards.length}</span>
      </div>
      <Panel>
        <form className="k-inline-form" onSubmit={onCreateCard}>
          <label className="k-field k-field--grow">
            <span className="k-field__label">New task title</span>
            <input
              className="k-input"
              required
              value={taskTitle}
              onChange={(event) => setTaskTitle(event.target.value)}
              placeholder="Add a task to this project"
            />
          </label>
          <button type="submit" className="k-button k-button--primary" disabled={taskBusy !== null || !taskTitle.trim()}>
            <PlusIcon size={16} />
            {taskBusy === 'new' ? 'Adding…' : 'Add task'}
          </button>
        </form>
      </Panel>
      {cards.length === 0 ? (
        <EmptyState title="No board tasks yet" description="Add the first task above; status, title and priority can be changed here." />
      ) : (
        <div className="k-list">
          {cards.map((card) => (
            <div key={card.id} className="k-list__row k-task-card-row">
              <div className="k-task-card-row__main">
                {editingCardId === card.id ? (
                  <form
                    className="k-inline-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const title = editingCardTitle.trim();
                      if (title) {
                        void onUpdateCard(card.id, { title });
                        setEditingCardId(null);
                      }
                    }}
                  >
                    <input className="k-input" autoFocus value={editingCardTitle} onChange={(event) => setEditingCardTitle(event.target.value)} aria-label="Task title" />
                    <button type="submit" className="k-button k-button--primary">Save</button>
                    <button type="button" className="k-button k-button--ghost" onClick={() => setEditingCardId(null)}>Cancel</button>
                  </form>
                ) : (
                  <strong>{card.key} · {card.title}</strong>
                )}
                <div className="k-task-card-row__actions">
                  <select
                    className="k-input k-task-card-row__select"
                    aria-label={`Status for ${card.title}`}
                    value={card.status}
                    disabled={taskBusy !== null}
                    onChange={(event) => void onUpdateCard(card.id, { status: event.target.value })}
                  >
                    {['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done'].map((status) => (
                      <option key={status} value={status}>{status.replace('_', ' ')}</option>
                    ))}
                  </select>
                  <select
                    className="k-input k-task-card-row__select"
                    aria-label={`Priority for ${card.title}`}
                    value={card.priority}
                    disabled={taskBusy !== null}
                    onChange={(event) => void onUpdateCard(card.id, { priority: event.target.value })}
                  >
                    {['critical', 'high', 'medium', 'low'].map((priority) => (
                      <option key={priority} value={priority}>{priority}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="k-button k-button--ghost"
                    disabled={taskBusy !== null}
                    onClick={() => {
                      setEditingCardId(card.id);
                      setEditingCardTitle(card.title);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="k-button k-button--ghost"
                    disabled={taskBusy !== null}
                    onClick={() => void onDeleteCard(card.id)}
                  >
                    Delete
                  </button>
                </div>
                {card.description && <div className="k-description">{card.description}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="k-section-head">
        <h2 className="k-section-title">Handoffs</h2>
        <span className="k-count">{unread} unread</span>
      </div>
      <Panel>
        <form className="k-form" onSubmit={onCreateHandoff}>
          <label className="k-field">
            <span className="k-field__label">To session or pane id</span>
            <input className="k-input" value={handoffTo} onChange={(event) => setHandoffTo(event.target.value)} placeholder="hs-… or w1:p1" />
          </label>
          <label className="k-field">
            <span className="k-field__label">Board task (optional)</span>
            <select className="k-input" value={handoffTask} onChange={(event) => setHandoffTask(event.target.value)}>
              <option value="">No task</option>
              {cards.map((card) => (
                <option key={card.id} value={card.id}>{card.key} · {card.title}</option>
              ))}
            </select>
          </label>
          <label className="k-field">
            <span className="k-field__label">Subject</span>
            <input className="k-input" value={handoffSubject} onChange={(event) => setHandoffSubject(event.target.value)} />
          </label>
          <label className="k-field">
            <span className="k-field__label">Message</span>
            <textarea className="k-textarea" rows={2} value={handoffBody} onChange={(event) => setHandoffBody(event.target.value)} />
          </label>
          <button type="submit" className="k-button k-button--primary" disabled={submitting || !handoffTo.trim() || !handoffSubject.trim() || !handoffBody.trim()}>
            {submitting ? 'Posting…' : 'Post handoff'}
          </button>
        </form>
      </Panel>
      {messages.length === 0 ? (
        <p className="k-description">No handoffs in this project yet.</p>
      ) : (
        <div className="k-list">
          {messages.map((message) => {
            const task = cards.find((card) => card.id === message.taskId);
            return (
              <div key={message.id} className="k-list__row">
                <div>
                  <strong>{message.subject}</strong>{' '}
                  <span className="k-badge">{message.readAt ? `read ${formatRelative(message.readAt)}` : 'unread'}</span>
                  <div className="k-description">
                    To {message.toSessionId ?? message.toAgentId ?? message.toRole}
                    {message.fromSessionId ? ` · from ${message.fromSessionId}` : ''}
                    {task ? ` · ${task.key}` : ''}
                  </div>
                  <div className="k-description">{message.body}</div>
                </div>
                {!message.readAt && (
                  <button type="button" className="k-button" onClick={() => void onMarkRead(message.id)}>
                    Mark read
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
