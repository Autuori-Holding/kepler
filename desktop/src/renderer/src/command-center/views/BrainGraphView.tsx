// The Brain as a graph of notes: one colour per scope, written links solid, inferred links dashed.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Plus } from 'lucide-react';
import type { Project } from '../../../../shared/commandCenter';
import { BRAIN_NOTE_KINDS, type BrainNoteRecord, type BrainNoteScope, type BrainNotesView } from '../../../../shared/brainNotes';
import { api, ApiError } from '../apiClient';
import { brainHealth, brainLinks, missingLinks } from '../brainGraph';
import { projectColor } from '../projectColor';
import { agentHub, brainTree, PROJECT_HUB, TEAM_HUB, type TreePoint as Point } from '../brainTree';
import { MarkdownView } from '../MarkdownView';
import './brainGraph.css';

export interface BrainFocus {
  scope: BrainNoteScope;
  agentId?: string;
}

interface Props {
  projects: Project[];
  activeProjectId: string | null;
  focus?: BrainFocus;
  onToast: (message: string) => void;
}

const SCOPES: Array<[BrainNoteScope, string, string]> = [
  ['owner', 'Yours', 'owner'],
  ['project', 'Project', 'project'],
  ['team', 'Team', 'team'],
  ['agent', 'Agent', 'agent'],
];

interface Draft {
  id?: string;
  scope: BrainNoteScope;
  agentId?: string;
  kind: string;
  title: string;
  content: string;
}

export function BrainGraphView({ projects, activeProjectId, focus, onToast }: Props): ReactElement {
  const project = projects.find((item) => item.id === activeProjectId) ?? projects[0];
  const projectId = project?.id;
  const [data, setData] = useState<BrainNotesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hidden, setHidden] = useState<BrainNoteScope[]>([]);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [moved, setMoved] = useState<Record<string, Point>>({});
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ id: string | null; x: number; y: number; moved: boolean } | null>(null);

  const load = useCallback(async (): Promise<void> => {
    if (!projectId) return;
    setError(null);
    try {
      setData(await api.getBrainNotes(projectId));
    } catch (cause) {
      setData(null);
      setError(cause instanceof ApiError || cause instanceof Error ? cause.message : 'Unable to load the Brain.');
    }
  }, [projectId]);

  useEffect(() => {
    setData(null);
    setSelectedId(null);
    setDraft(null);
    setMoved({});
    void load();
  }, [load]);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([box]) => {
      if (box) setSize({ width: Math.round(box.contentRect.width), height: Math.round(box.contentRect.height) });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [data !== null]);

  useEffect(() => {
    if (!focus || !data) return;
    const first = data.notes.find((note) => note.scope === focus.scope && (!focus.agentId || note.scopeId === focus.agentId));
    setHidden(SCOPES.map(([scope]) => scope).filter((scope) => scope !== focus.scope));
    setSelectedId(first?.id ?? null);
    if (!first && focus.scope !== 'owner') setDraft({ scope: focus.scope, agentId: focus.agentId, kind: 'context', title: '', content: '' });
  }, [focus, data]);

  const notes = useMemo(() => data?.notes ?? [], [data]);
  const links = useMemo(() => brainLinks(notes), [notes]);
  const health = useMemo(() => brainHealth(notes, links), [notes, links]);
  const missing = useMemo(() => missingLinks(notes), [notes]);
  const positions = useMemo(
    () => brainTree(data?.agents.map((agent) => agent.id) ?? [], Boolean(data?.teamId), notes, size),
    [data, notes, size],
  );
  const at = (id: string): Point => moved[id] ?? positions.get(id) ?? { x: 0, y: 0 };

  const selected = notes.find((note) => note.id === selectedId) ?? null;
  const needle = query.trim().toLowerCase();
  const visible = notes.filter((note) => !hidden.includes(note.scope) && (!needle || `${note.title} ${note.content}`.toLowerCase().includes(needle)));
  const shown = new Set(visible.map((note) => note.id));
  const near = new Set<string>(selected ? [selected.id] : []);
  for (const link of links) {
    if (link.from === selectedId) near.add(link.to);
    if (link.to === selectedId) near.add(link.from);
  }
  const degree = (id: string): number => links.filter((link) => link.from === id || link.to === id).length;
  const agentName = (id: string): string => data?.agents.find((agent) => agent.id === id)?.name ?? 'Agent';
  const scopeLabel = (note: { scope: BrainNoteScope; scopeId?: string }): string =>
    note.scope === 'agent' && note.scopeId ? agentName(note.scopeId) : SCOPES.find(([scope]) => scope === note.scope)![1];

  const select = (id: string): void => {
    const note = notes.find((item) => item.id === id);
    if (note) setHidden((current) => current.filter((scope) => scope !== note.scope));
    setDraft(null);
    setSelectedId(id);
  };

  const run = async (action: () => Promise<{ note: BrainNoteRecord }>, done: string): Promise<void> => {
    setBusy(true);
    try {
      const { note } = await action();
      await load();
      setDraft(null);
      setSelectedId(note.id);
      onToast(done);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : 'The change was not saved.');
    } finally {
      setBusy(false);
    }
  };

  const save = (): void => {
    if (!draft || !projectId) return;
    const body = { title: draft.title.trim(), content: draft.content };
    void run(
      () =>
        draft.id
          ? api.updateBrainNote(projectId, draft.id, body)
          : api.createBrainNote(projectId, { ...body, scope: draft.scope, agentId: draft.agentId, kind: draft.kind }),
      draft.id ? 'Note saved.' : 'Note created as a draft.',
    );
  };

  const onPointerDown = (event: React.PointerEvent<SVGSVGElement>): void => {
    const node = (event.target as Element).closest<SVGGElement>('[data-note], [data-hub]');
    const id = node?.dataset.note ?? node?.dataset.hub ?? null;
    drag.current = { id, x: event.clientX, y: event.clientY, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    const state = drag.current;
    if (!state) return;
    const dx = event.clientX - state.x;
    const dy = event.clientY - state.y;
    if (!state.moved && Math.hypot(dx, dy) < 4) return;
    state.moved = true;
    state.x = event.clientX;
    state.y = event.clientY;
    const id = state.id;
    if (id) {
      setMoved((current) => {
        const from = current[id] ?? positions.get(id)!;
        return { ...current, [id]: { x: from.x + dx / view.scale, y: from.y + dy / view.scale } };
      });
    } else {
      setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
    }
  };

  const onPointerUp = (): void => {
    const state = drag.current;
    drag.current = null;
    if (state?.id && !state.moved) (hubs.find((hub) => hub.id === state.id)?.write ?? (() => select(state.id!)))();
  };

  const zoom = (factor: number): void =>
    setView((current) => {
      const scale = Math.min(2.5, Math.max(0.5, current.scale * factor));
      const ratio = scale / current.scale;
      return {
        scale,
        x: size.width / 2 - (size.width / 2 - current.x) * ratio,
        y: size.height / 2 - (size.height / 2 - current.y) * ratio,
      };
    });

  if (!project) return <div className="kp-brain-state">Create a project to give it a Brain.</div>;
  if (error) {
    return (
      <div className="kp-brain-state" role="alert">
        <p>{error}</p>
        <button type="button" className="kp-brain-btn" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }
  if (!data) return <div className="kp-brain-state" aria-busy="true">Loading the Brain…</div>;

  // The project's own shape: each point starts a note for whoever it stands for.
  const write = (scope: BrainNoteScope, agentId?: string) => (): void => {
    setSelectedId(null);
    setDraft({ scope, agentId, kind: 'context', title: '', content: '' });
  };
  const hubs = [
    { id: PROJECT_HUB, scope: 'project' as const, label: project.name, radius: 17, parent: undefined, write: write('project') },
    ...(data.teamId ? [{ id: TEAM_HUB, scope: 'team' as const, label: 'Team', radius: 13, parent: PROJECT_HUB, write: write('team') }] : []),
    ...data.agents.map((agent) => ({
      id: agentHub(agent.id),
      scope: 'agent' as const,
      label: agent.name,
      radius: 11,
      parent: data.teamId ? TEAM_HUB : PROJECT_HUB,
      write: write('agent', agent.id),
    })),
  ].filter((hub) => !hidden.includes(hub.scope));
  const hubOf = (note: BrainNoteRecord): string | undefined =>
    note.scope === 'owner' ? undefined : note.scope === 'agent' ? agentHub(note.scopeId ?? '') : note.scope === 'team' ? TEAM_HUB : PROJECT_HUB;

  const writableScopes = SCOPES.filter(([scope]) => (scope === 'owner' ? data.ownerVisible : scope === 'team' ? data.teamId : scope === 'agent' ? data.agents.length : true));

  return (
    <div className="kp-brain">
      <aside className="kp-brain-list" aria-label="Notes">
        <input className="kp-brain-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search notes" aria-label="Search notes" />
        <button
          type="button"
          className="kp-brain-btn is-primary"
          onClick={() => setDraft({ scope: 'project', kind: 'context', title: '', content: '' })}
        >
          <Plus size={14} aria-hidden="true" /> New note
        </button>
        {SCOPES.filter(([scope]) => scope !== 'owner' || data.ownerVisible).map(([scope, label, dot]) => (
          <details key={scope} open>
            <summary>
              <span className={`kp-cascade-dot is-${dot}`} aria-hidden="true" />
              {scope === 'owner' ? 'Your' : label} Brain
              <span className="kp-brain-count">{notes.filter((note) => note.scope === scope).length}</span>
            </summary>
            {data.unavailable.includes(scope) && <p className="kp-brain-warn">Could not be read.</p>}
            {visible
              .filter((note) => note.scope === scope)
              .map((note) => (
                <button key={note.id} type="button" className={note.id === selectedId ? 'is-selected' : ''} onClick={() => select(note.id)} title={note.title}>
                  {note.scope === 'agent' && <span className="kp-brain-who">{agentName(note.scopeId)}</span>}
                  {note.title}
                </button>
              ))}
          </details>
        ))}
      </aside>

      <div className="kp-brain-canvas" ref={canvasRef}>
        <div className="kp-brain-filters">
          {SCOPES.filter(([scope]) => scope !== 'owner' || data.ownerVisible).map(([scope, label, dot]) => (
            <button
              key={scope}
              type="button"
              className="kp-brain-chip"
              aria-pressed={!hidden.includes(scope)}
              onClick={() => setHidden((current) => (current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]))}
            >
              <span className={`kp-cascade-dot is-${dot}`} aria-hidden="true" />
              {label}
            </button>
          ))}
          <span className="kp-brain-zoom">
            <button type="button" className="kp-brain-chip" onClick={() => zoom(1 / 1.25)} aria-label="Zoom out">−</button>
            <button type="button" className="kp-brain-chip" onClick={() => { setView({ x: 0, y: 0, scale: 1 }); setMoved({}); }}>Fit</button>
            <button type="button" className="kp-brain-chip" onClick={() => zoom(1.25)} aria-label="Zoom in">+</button>
          </span>
        </div>
        {notes.length === 0 && <p className="kp-brain-hint">Click the project, the team or an agent to write its first note.</p>}
          <svg
            role="group"
            aria-label="Graph of notes"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onWheel={(event) => zoom(event.deltaY < 0 ? 1.1 : 1 / 1.1)}
          >
            <g transform={`translate(${view.x},${view.y}) scale(${view.scale})`}>
              {hubs.map(
                (hub) =>
                  hub.parent &&
                  hubs.some((other) => other.id === hub.parent) && (
                    <line key={`${hub.id}-up`} className="kp-brain-branch" x1={at(hub.parent).x} y1={at(hub.parent).y} x2={at(hub.id).x} y2={at(hub.id).y} />
                  ),
              )}
              {visible.map((note) => {
                const parent = hubOf(note);
                return (
                  parent &&
                  hubs.some((hub) => hub.id === parent) && (
                    <line key={`${note.id}-own`} className="kp-brain-branch" x1={at(parent).x} y1={at(parent).y} x2={at(note.id).x} y2={at(note.id).y} />
                  )
                );
              })}
              {hubs.map((hub) => (
                <g
                  key={hub.id}
                  data-hub={hub.id}
                  className={`kp-brain-node kp-brain-hub is-${hub.scope}`}
                  transform={`translate(${at(hub.id).x},${at(hub.id).y})`}
                  tabIndex={0}
                  role="button"
                  aria-label={`New note for ${hub.label}`}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      hub.write();
                    }
                  }}
                >
                  <circle r={hub.radius} style={hub.id === PROJECT_HUB ? { fill: projectColor(projects, projectId), stroke: projectColor(projects, projectId) } : undefined} />
                  <text y={hub.radius + 14}>{hub.label.length > 20 ? `${hub.label.slice(0, 19)}…` : hub.label}</text>
                </g>
              ))}
              {links
                .filter((link) => shown.has(link.from) && shown.has(link.to))
                .map((link) => (
                  <line
                    key={`${link.from}-${link.to}`}
                    className={`kp-brain-edge is-${link.kind}${link.from === selectedId || link.to === selectedId ? ' is-near' : ''}`}
                    x1={at(link.from).x}
                    y1={at(link.from).y}
                    x2={at(link.to).x}
                    y2={at(link.to).y}
                  />
                ))}
              {visible.map((note) => {
                const point = at(note.id);
                const radius = 5 + Math.min(8, degree(note.id) * 1.4);
                return (
                  <g
                    key={note.id}
                    data-note={note.id}
                    className={`kp-brain-node is-${note.scope}${note.id === selectedId ? ' is-selected' : ''}${selected && !near.has(note.id) ? ' is-far' : ''}`}
                    transform={`translate(${point.x},${point.y})`}
                    tabIndex={0}
                    role="button"
                    aria-label={`${note.title}, ${scopeLabel(note)} Brain`}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        select(note.id);
                      }
                    }}
                  >
                    <circle r={radius} />
                    <text y={radius + 13}>{note.title.length > 26 ? `${note.title.slice(0, 25)}…` : note.title}</text>
                  </g>
                );
              })}
            </g>
          </svg>
        <div className="kp-brain-legend">
          <span><i />written or copied</span>
          <span><i className="is-suggested" />suggested: same words</span>
          <span>{health.orphans.length} unlinked · {health.missing} missing · {health.duplicates.length} duplicate titles</span>
        </div>
      </div>

      <aside className="kp-brain-note" aria-live="polite">
        {draft ? (
          <form onSubmit={(event) => { event.preventDefault(); save(); }}>
            {!draft.id && (
              <>
                <label>
                  Brain
                  <select
                    className="kp-brain-input"
                    value={draft.scope === 'agent' ? `agent:${draft.agentId ?? data.agents[0]?.id}` : draft.scope}
                    onChange={(event) => {
                      const [scope, agentId] = event.target.value.split(':') as [BrainNoteScope, string?];
                      setDraft({ ...draft, scope, agentId });
                    }}
                  >
                    {writableScopes.flatMap(([scope, label]) =>
                      scope === 'agent'
                        ? data.agents.map((agent) => <option key={agent.id} value={`agent:${agent.id}`}>Agent: {agent.name}</option>)
                        : [<option key={scope} value={scope}>{label}</option>],
                    )}
                  </select>
                </label>
                <label>
                  Kind
                  <select className="kp-brain-input" value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value })}>
                    {BRAIN_NOTE_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
                  </select>
                </label>
              </>
            )}
            <label>
              Title
              <input className="kp-brain-input" required maxLength={200} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
            </label>
            <label>
              Note
              <textarea className="kp-brain-input" required rows={12} value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} placeholder="Markdown. [[Title]] links another note." />
            </label>
            <div className="kp-brain-actions">
              <button type="submit" className="kp-brain-btn is-primary" disabled={busy || !draft.title.trim() || !draft.content.trim()}>
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button type="button" className="kp-brain-btn" onClick={() => setDraft(null)}>Cancel</button>
            </div>
          </form>
        ) : selected ? (
          <>
            <p className="kp-brain-meta">
              <span className={`kp-cascade-dot is-${selected.scope}`} aria-hidden="true" />
              {scopeLabel(selected)} · {selected.kind} · {selected.status} · version {selected.version}
            </p>
            <p className="kp-brain-reads">{selected.status === 'active' ? 'Agents read this note.' : 'Agents do not read this note until it is approved.'}</p>
            <h2>{selected.title}</h2>
            <MarkdownView markdown={selected.content.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, title: string, alias?: string) => `**${alias ?? title}**`)} />
            <h3>Connected notes</h3>
            {links.filter((link) => link.from === selected.id || link.to === selected.id).length === 0 && (
              <p className="kp-brain-meta">None yet. Type [[a title]] in this note.</p>
            )}
            {links
              .filter((link) => link.from === selected.id || link.to === selected.id)
              .map((link) => {
                const other = notes.find((note) => note.id === (link.from === selected.id ? link.to : link.from))!;
                return (
                  <button key={other.id} type="button" className="kp-brain-link" onClick={() => select(other.id)}>
                    {other.title}
                    <span>{link.kind === 'written' ? (link.from === selected.id ? 'links to' : 'linked from') : link.kind}</span>
                  </button>
                );
              })}
            {missing
              .filter((item) => item.from === selected.id)
              .map((item) => (
                <button
                  key={item.title}
                  type="button"
                  className="kp-brain-link"
                  onClick={() => setDraft({ scope: selected.scope, agentId: selected.scope === 'agent' ? selected.scopeId : undefined, kind: 'context', title: item.title, content: '' })}
                >
                  {item.title}
                  <span>create this note</span>
                </button>
              ))}
            <div className="kp-brain-actions">
              <button type="button" className="kp-brain-btn" onClick={() => setDraft({ id: selected.id, scope: selected.scope, kind: selected.kind, title: selected.title, content: selected.content })}>
                Edit
              </button>
              {selected.status === 'draft' && (
                <button type="button" className="kp-brain-btn is-primary" disabled={busy} onClick={() => void run(() => api.updateBrainNote(project.id, selected.id, { status: 'active' }), 'Note approved: agents now read it.')}>
                  Approve
                </button>
              )}
              {selected.scope === 'agent' && data.teamId && (
                <button type="button" className="kp-brain-btn" disabled={busy} onClick={() => void run(() => api.promoteBrainNote(project.id, selected.id, { targetScope: 'team' }), 'Copied into the team Brain.')}>
                  Copy to team
                </button>
              )}
              {selected.scope === 'team' && (
                <button type="button" className="kp-brain-btn" disabled={busy} onClick={() => void run(() => api.promoteBrainNote(project.id, selected.id, { targetScope: 'project' }), 'Copied into the project Brain.')}>
                  Copy to project
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="kp-brain-state">
            <p>Select a note to read it and see what it connects to.</p>
          </div>
        )}
      </aside>
    </div>
  );
}
