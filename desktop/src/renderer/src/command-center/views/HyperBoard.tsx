import { BorderBeam } from 'border-beam';
import { ChevronLeft, ChevronRight, Plus, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState, type ReactElement } from 'react';
import { ThinkingOrb } from 'thinking-orbs';
import type { Agent, Project, Task, TaskStatus } from '../../../../shared/commandCenter';
import { AgentFace } from '../components/AgentFace';
import { BOARD_COLUMNS, buildLanes, filterBoard, nextStatus, type LaneBy } from '../hyperBoard';
import './hyperBoard.css';

const Whiteboard = lazy(() => import('./Whiteboard').then((m) => ({ default: m.Whiteboard })));

interface HyperBoardProps {
  tasks: Task[];
  projects: Project[];
  agents: Agent[];
  /** The project chosen in the header: the board opens on it. */
  projectId?: string;
  onMove: (taskId: string, status: TaskStatus) => Promise<void>;
  onCreate: (projectId: string, title: string) => Promise<void>;
}

const LANES: ReadonlyArray<{ id: LaneBy; label: string }> = [
  { id: 'agent', label: 'By agent' },
  { id: 'project', label: 'By project' },
  { id: 'priority', label: 'By priority' },
];

export function elapsed(from: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(from)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** Ticks only while something runs, so an idle board costs nothing. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

export function HyperBoard({ tasks, projects, agents, projectId, onMove, onCreate }: HyperBoardProps): ReactElement {
  const [view, setView] = useState<'board' | 'live' | 'whiteboard'>('board');
  const [laneBy, setLaneBy] = useState<LaneBy>(projectId ? 'agent' : 'project');
  const [project, setProject] = useState(projectId ?? '');
  const [query, setQuery] = useState('');
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setProject(projectId ?? ''), [projectId]);

  const shown = useMemo(() => filterBoard(tasks, { projectId: project || undefined, query }), [tasks, project, query]);
  const lanes = useMemo(() => buildLanes(shown, laneBy, { agents, projects }), [shown, laneBy, agents, projects]);
  const running = shown.filter((t) => t.status === 'in_progress');
  const now = useNow(running.length > 0);
  const projectName = (id: string): string => projects.find((p) => p.id === id)?.name ?? id;
  const open = openId ? tasks.find((t) => t.id === openId) : undefined;

  const attempt = (work: Promise<void>): void => {
    setError(null);
    work.catch((e: unknown) => setError(e instanceof Error ? e.message : 'The change was not saved.'));
  };
  const move = (id: string, status: TaskStatus | null): void => {
    if (status && tasks.find((t) => t.id === id)?.status !== status) attempt(onMove(id, status));
  };
  const create = (): void => {
    const title = draft.trim();
    if (!title || !project) return;
    setDraft('');
    attempt(onCreate(project, title));
  };

  const card = (task: Task): ReactElement => {
    const agent = agents.find((a) => a.id === task.assigneeAgentId);
    const last = task.events.slice(-1)[0]?.summary;
    const working = task.status === 'in_progress' && Boolean(task.controlPlaneTaskId);
    const body = (
      <article
        className={`kp-hb-card is-${task.priority}${openId === task.id ? ' is-open' : ''}`}
        draggable
        tabIndex={0}
        aria-label={`${task.key} ${task.title}, ${task.status.replace('_', ' ')}. Arrow keys move it, Enter opens it.`}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', task.id);
          e.dataTransfer.effectAllowed = 'move';
          setDragged(task.id);
        }}
        onDragEnd={() => {
          setDragged(null);
          setOver(null);
        }}
        onClick={() => setOpenId(task.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter') setOpenId(task.id);
          if (e.key === 'ArrowRight') move(task.id, nextStatus(task.status, 1));
          if (e.key === 'ArrowLeft') move(task.id, nextStatus(task.status, -1));
        }}
      >
        <header>
          <span className="kp-hb-key">{task.key}</span>
          {!project && laneBy !== 'project' && <span className="kp-hb-tag">{projectName(task.projectId)}</span>}
          <span className="kp-hb-age">{elapsed(task.updatedAt, now)}</span>
        </header>
        <p className="kp-hb-title">{task.title}</p>
        {(task.blockedReason || last) && (
          <p className={`kp-hb-note${task.status === 'blocked' ? ' is-bad' : ''}`}>{task.status === 'blocked' ? (task.blockedReason ?? last) : last}</p>
        )}
        <footer>
          {working && <ThinkingOrb state="working" size={20} theme="auto" aria-hidden="true" />}
          {agent && <AgentFace id={agent.id} name={agent.name} status={working ? 'running' : 'idle'} size={22} paused={!working} />}
          <span className="kp-hb-moves">
            <button type="button" aria-label={`Move ${task.key} back`} disabled={!nextStatus(task.status, -1)} onClick={(e) => { e.stopPropagation(); move(task.id, nextStatus(task.status, -1)); }}>
              <ChevronLeft size={13} aria-hidden="true" />
            </button>
            <button type="button" aria-label={`Move ${task.key} forward`} disabled={!nextStatus(task.status, 1)} onClick={(e) => { e.stopPropagation(); move(task.id, nextStatus(task.status, 1)); }}>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </span>
        </footer>
      </article>
    );
    return working ? (
      <BorderBeam key={task.id} size="sm" colorVariant="ocean" theme="auto" borderRadius={8}>
        {body}
      </BorderBeam>
    ) : (
      <div key={task.id}>{body}</div>
    );
  };

  return (
    <section className="kp-hb" aria-label="Task board">
      <header className="kp-hb-bar">
        <div className="kp-hb-seg" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'board'} onClick={() => setView('board')}>Board</button>
          <button type="button" aria-pressed={view === 'live'} onClick={() => setView('live')}>
            Live{running.length > 0 ? ` · ${running.length}` : ''}
          </button>
          <button type="button" aria-pressed={view === 'whiteboard'} onClick={() => { setView('whiteboard'); setProject(project || projects[0]?.id || ''); }}>Whiteboard</button>
        </div>
        <select className="cc-input" aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
          {view !== 'whiteboard' && <option value="">All projects</option>}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        {view === 'board' && (
          <div className="kp-hb-seg" role="group" aria-label="Swimlanes">
            {LANES.map((lane) => (
              <button key={lane.id} type="button" aria-pressed={laneBy === lane.id} onClick={() => setLaneBy(lane.id)}>{lane.label}</button>
            ))}
          </div>
        )}
        {view !== 'whiteboard' && (
          <>
            <input className="cc-input kp-hb-search" type="search" aria-label="Search cards" placeholder="Search key or title" value={query} onChange={(e) => setQuery(e.target.value)} />
            <form className="kp-hb-add" onSubmit={(e) => { e.preventDefault(); create(); }}>
              <input className="cc-input" aria-label="New task title" placeholder={project ? `New task in ${projectName(project)}` : 'Pick a project to add a task'} value={draft} disabled={!project} onChange={(e) => setDraft(e.target.value)} />
              <button type="submit" className="kp-hb-btn" disabled={!project || !draft.trim()}>
                <Plus size={14} aria-hidden="true" /> Add
              </button>
            </form>
          </>
        )}
      </header>

      {error && <p className="kp-hb-error" role="alert">{error}</p>}

      {view === 'whiteboard' ? (
        project ? (
          <Suspense fallback={<p className="kp-hb-empty">Opening the whiteboard…</p>}>
            <Whiteboard projectId={project} />
          </Suspense>
        ) : (
          <p className="kp-hb-empty">Add a project to draw on its whiteboard.</p>
        )
      ) : view === 'live' ? (
        <div className="kp-hb-station">
          {running.length === 0 && (
            <p className="kp-hb-empty">Nobody is working right now. Launch a plan from the Orchestrator or run a routine, and each worker takes a desk here.</p>
          )}
          {[...new Set(running.map((t) => t.projectId))].map((id) => (
            <section key={id} className="kp-hb-room" aria-label={`${projectName(id)} desks`}>
              <h3>{projectName(id)}</h3>
              <ul>
                {running.filter((t) => t.projectId === id).map((task) => {
                  const agent = agents.find((a) => a.id === task.assigneeAgentId);
                  const automatic = Boolean(task.controlPlaneTaskId);
                  return (
                    <li key={task.id}>
                      <BorderBeam size="sm" colorVariant="ocean" theme="auto" borderRadius={10} active={automatic}>
                        <button type="button" className="kp-hb-desk" onClick={() => setOpenId(task.id)}>
                          <AgentFace id={agent?.id ?? task.id} name={agent?.name ?? task.workerName ?? 'Worker'} status={automatic ? 'running' : 'idle'} size={56} />
                          <span className="kp-hb-desk-who">{agent?.name ?? task.workerName ?? (automatic ? 'Worker' : 'No agent')}</span>
                          <span className="kp-hb-desk-what">{task.title}</span>
                          <span className="kp-hb-desk-time">
                            {automatic && <ThinkingOrb state="working" size={20} theme="auto" aria-hidden="true" />}
                            {task.key} · {elapsed(task.createdAt, now)}
                          </span>
                        </button>
                      </BorderBeam>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      ) : lanes.length === 0 ? (
        <p className="kp-hb-empty">No cards {query ? 'match this search' : 'yet'}. Add one above, or launch a plan from the Orchestrator.</p>
      ) : (
        <div className="kp-hb-scroll">
          <div className="kp-hb-head" aria-hidden="true">
            {BOARD_COLUMNS.map((column) => (
              <span key={column.status}>{column.label} <b>{shown.filter((t) => t.status === column.status).length}</b></span>
            ))}
          </div>
          {lanes.map((lane) => (
            <section key={lane.id} className="kp-hb-lane" aria-label={lane.label}>
              <h3>
                {lane.label}
                <span className="kp-hb-progress" role="img" aria-label={`${lane.done} of ${lane.total} done`}>
                  <i style={{ width: `${(lane.done / lane.total) * 100}%` }} />
                </span>
                <small>{lane.done}/{lane.total}</small>
              </h3>
              <div className="kp-hb-cells">
                {BOARD_COLUMNS.map((column) => {
                  const cell = `${lane.id}:${column.status}`;
                  return (
                    <div
                      key={column.status}
                      className={`kp-hb-cell${over === cell ? ' is-over' : ''}${dragged ? ' is-dragging' : ''}`}
                      data-label={column.label}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setOver(cell);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const id = e.dataTransfer.getData('text/plain') || dragged;
                        setOver(null);
                        setDragged(null);
                        if (id) move(id, column.status);
                      }}
                    >
                      {lane.cells[column.status].map(card)}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {open && (
        <aside className="kp-hb-detail" aria-label={`${open.key} details`}>
          <header>
            <span className="kp-hb-key">{open.key}</span>
            <span className="kp-hb-tag">{open.status.replace('_', ' ')}</span>
            <button type="button" aria-label="Close details" onClick={() => setOpenId(null)}>
              <X size={15} aria-hidden="true" />
            </button>
          </header>
          <h3>{open.title}</h3>
          <p className="kp-hb-muted">{projectName(open.projectId)}</p>
          {open.description && <p>{open.description}</p>}
          {open.blockedReason && <p className="kp-hb-note is-bad">{open.blockedReason}</p>}
          <label>
            Status
            <select className="cc-input" value={open.status} onChange={(e) => move(open.id, e.target.value as TaskStatus)}>
              {BOARD_COLUMNS.map((column) => (
                <option key={column.status} value={column.status}>{column.label}</option>
              ))}
            </select>
          </label>
          <h4>History</h4>
          <ol>
            {[...open.events].reverse().map((event) => (
              <li key={event.id}>
                <span>{event.summary}</span>
                <small>{event.actor} · {elapsed(event.timestamp, now)} ago</small>
              </li>
            ))}
          </ol>
        </aside>
      )}
    </section>
  );
}
