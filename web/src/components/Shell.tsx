import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { navigate, runPath, useRoute } from '../router';
import { api } from '../api/client';
import type { EvidenceRecord, Project, ProjectTree, Run, TaskReview } from '../api/types';
import { Brand } from './Brand';
import { CommandPalette } from './CommandPalette';
import {
  BellIcon,
  BrainIcon,
  ConnectorsIcon,
  LogOutIcon,
  MoonIcon,
  ProjectsIcon,
  SearchIcon,
  SunIcon,
} from './Icons';
import { PushPanel } from './PushPanel';
import { StatusPill, formatRelative } from './ui';

type Theme = 'kepler-dark' | 'kepler-light';
type RightTab = 'evidence' | 'diff' | 'browser' | 'review';

const LEFT_KEY = 'kepler.shell.leftOpen';
const RIGHT_KEY = 'kepler.shell.rightOpen';
const LEFT_WIDTH_KEY = 'kepler.shell.leftWidth';
const RIGHT_WIDTH_KEY = 'kepler.shell.rightWidth';
const RIGHT_TAB_KEY = 'kepler.shell.rightTab';

function loadBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === 'true';
  } catch {
    return fallback;
  }
}

function loadNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const value = Number(localStorage.getItem(key));
    if (Number.isFinite(value)) return Math.min(max, Math.max(min, value));
  } catch {
    // Storage can be unavailable.
  }
  return fallback;
}

function loadTab(): RightTab {
  try {
    const raw = localStorage.getItem(RIGHT_TAB_KEY);
    if (raw === 'evidence' || raw === 'diff' || raw === 'browser' || raw === 'review') return raw;
  } catch {
    // Ignore storage errors.
  }
  return 'review';
}

function initialTheme(): Theme {
  const stored = localStorage.getItem('kepler.theme');
  if (stored === 'kepler-dark' || stored === 'kepler-light') return stored;
  return 'kepler-dark';
}

function PanelLeftIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </svg>
  );
}

function PanelRightIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 120ms ease' }} aria-hidden>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function RightPanel({
  tab,
  onTab,
  runId,
  projectId,
}: {
  tab: RightTab;
  onTab: (tab: RightTab) => void;
  runId: string | null;
  projectId: string | null;
}) {
  const [run, setRun] = useState<Run | null>(null);
  const [evidence, setEvidence] = useState<Record<string, EvidenceRecord[]>>({});
  const [reviews, setReviews] = useState<Record<string, TaskReview[]>>({});
  const [worktrees, setWorktrees] = useState<Array<{ branch: string; head: string; path: string; isKeplerManaged?: boolean; isMain?: boolean }>>([]);
  const [diff, setDiff] = useState<{ path: string; branch: string; mainBranch: string; status: string; diff: string } | null>(null);
  const [browserUrl, setBrowserUrl] = useState('https://kepler.studiocentos.com/app/');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      if (runId) {
        const current = await api.getRun(runId);
        setRun(current);
        const tree = await api.projectTree(current.project_id);
        const node = tree.runs.find((item) => item.run.id === current.id);
        const list = node?.agents.flatMap((group) => group.tasks) ?? [];
        const [evPairs, revPairs] = await Promise.all([
          Promise.all(list.map(async (task) => [task.id, await api.listEvidence(task.id).catch(() => [])] as const)),
          Promise.all(list.map(async (task) => [task.id, await api.listReviews(task.id).catch(() => [])] as const)),
        ]);
        setEvidence(Object.fromEntries(evPairs));
        setReviews(Object.fromEntries(revPairs));
      } else {
        setRun(null);
        setEvidence({});
        setReviews({});
      }
      if (projectId) {
        const listed = await api.listWorkspaceWorktrees(projectId).catch(() => ({ attached: false, worktrees: [] }));
        setWorktrees(listed.worktrees ?? []);
        const candidate = (listed.worktrees ?? []).find((wt) => !wt.isMain && wt.path.includes('/.kepler-worktrees/'));
        if (candidate) {
          const value = await api.getWorkspaceWorktreeDiff(candidate.path, projectId).catch(() => null);
          setDiff(value);
        } else {
          setDiff(null);
        }
      } else {
        setWorktrees([]);
        setDiff(null);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load the panel');
    }
  }, [runId, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const evidenceItems = Object.values(evidence).flat();
  const reviewItems = Object.values(reviews).flat();

  return (
    <div className="k-rightpanel__inner">
      <div className="k-rightpanel__tabs" role="tablist" aria-label="Right panel">
        {(['evidence', 'diff', 'browser', 'review'] as const).map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={tab === item}
            className={`k-rightpanel__tab${tab === item ? ' is-active' : ''}`}
            onClick={() => onTab(item)}
          >
            {item === 'evidence' ? 'Evidence' : item === 'diff' ? 'Diff' : item === 'browser' ? 'Browser' : 'Review'}
          </button>
        ))}
      </div>
      <div className="k-rightpanel__body">
        {error && <p className="k-rightpanel__error">{error}</p>}
        {tab === 'review' && (
          <>
            {run ? (
              <div className="k-rightpanel__context">
                <StatusPill status={run.status} />
                <span>{run.goal}</span>
              </div>
            ) : (
              <p className="k-muted">Open a run to inspect reviews.</p>
            )}
            {reviewItems.length === 0 && <p className="k-muted">No reviews yet.</p>}
            {reviewItems.map((review) => (
              <article key={review.id} className="k-rightpanel__card">
                <div className="k-rightpanel__card-head">
                  <strong>{review.reviewer}</strong>
                  <span className={`k-pill ${review.verdict === 'ok' ? 'is-ok' : 'is-danger'}`}>{review.verdict}</span>
                </div>
                {review.notes && <p>{review.notes}</p>}
                <small>{formatRelative(review.created_at)}</small>
              </article>
            ))}
          </>
        )}
        {tab === 'evidence' && (
          <>
            {evidenceItems.length === 0 && <p className="k-muted">No evidence yet for this run.</p>}
            {evidenceItems.map((item) => (
              <article key={item.id} className="k-rightpanel__card">
                <div className="k-rightpanel__card-head">
                  <strong>{item.commit_sha ? item.commit_sha.slice(0, 8) : 'Evidence'}</strong>
                  <span className={`k-pill ${item.passed ? 'is-ok' : 'is-danger'}`}>{item.passed ? 'passed' : 'failed'}</span>
                </div>
                {item.commands.length > 0 && <code>{item.commands.join(' · ')}</code>}
                {item.test_report && <pre>{item.test_report}</pre>}
                <small>{formatRelative(item.created_at)}</small>
              </article>
            ))}
          </>
        )}
        {tab === 'diff' && (
          <>
            {!projectId && <p className="k-muted">Select a project or a run to see worktree diffs.</p>}
            {projectId && worktrees.length === 0 && <p className="k-muted">No attached repository worktrees yet.</p>}
            {worktrees.length > 0 && (
              <div className="k-rightpanel__worktrees">
                {worktrees.map((wt) => (
                  <div key={wt.path} className="k-rightpanel__wt">
                    <span>{wt.isMain ? 'main' : wt.branch}</span>
                    <small>{wt.head.slice(0, 8)}</small>
                  </div>
                ))}
              </div>
            )}
            {diff && (
              <div className="k-rightpanel__diff">
                <div className="k-rightpanel__card-head">
                  <strong>{diff.branch || 'worktree'}</strong>
                  <span>{diff.mainBranch}</span>
                </div>
                <pre>{diff.diff || diff.status || 'No changes in the latest worktree.'}</pre>
              </div>
            )}
          </>
        )}
        {tab === 'browser' && (
          <>
            <form
              className="k-rightpanel__browser-form"
              onSubmit={(event) => {
                event.preventDefault();
              }}
            >
              <input
                className="k-input"
                aria-label="Browser preview URL"
                value={browserUrl}
                onChange={(event) => setBrowserUrl(event.target.value)}
              />
            </form>
            <iframe className="k-rightpanel__iframe" title="Browser preview" src={browserUrl} />
          </>
        )}
      </div>
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { session, signOut } = useAuth();
  const route = useRoute();
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [leftOpen, setLeftOpen] = useState(() => loadBool(LEFT_KEY, true));
  const [rightOpen, setRightOpen] = useState(() => loadBool(RIGHT_KEY, true));
  const [leftWidth, setLeftWidth] = useState(() => loadNumber(LEFT_WIDTH_KEY, 248, 208, 360));
  const [rightWidth, setRightWidth] = useState(() => loadNumber(RIGHT_WIDTH_KEY, 344, 260, 640));
  const [rightTab, setRightTab] = useState<RightTab>(loadTab);
  const [pushOpen, setPushOpen] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [trees, setTrees] = useState<Record<string, ProjectTree>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [archiveOpen, setArchiveOpen] = useState(false);
  const drag = useRef<{ side: 'left' | 'right'; startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('kepler.theme', theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'kepler-dark' ? '#1e1e2e' : '#eff1f5');
  }, [theme]);

  useEffect(() => localStorage.setItem(LEFT_KEY, String(leftOpen)), [leftOpen]);
  useEffect(() => localStorage.setItem(RIGHT_KEY, String(rightOpen)), [rightOpen]);
  useEffect(() => localStorage.setItem(LEFT_WIDTH_KEY, String(leftWidth)), [leftWidth]);
  useEffect(() => localStorage.setItem(RIGHT_WIDTH_KEY, String(rightWidth)), [rightWidth]);
  useEffect(() => localStorage.setItem(RIGHT_TAB_KEY, rightTab), [rightTab]);

  const loadTree = useCallback(async () => {
    try {
      const response = await api.listProjects();
      setProjects(response.items);
      const pairs = await Promise.all(
        response.items.map(async (project) => [project.id, await api.projectTree(project.id).catch(() => ({ project_id: project.id, runs: [] }))] as const),
      );
      setTrees(Object.fromEntries(pairs));
    } catch {
      setProjects([]);
      setTrees({});
    }
  }, []);

  useEffect(() => {
    void loadTree();
  }, [loadTree, route]);

  useEffect(() => {
    const refresh = () => void loadTree();
    window.addEventListener('kepler:tree-changed', refresh);
    return () => window.removeEventListener('kepler:tree-changed', refresh);
  }, [loadTree]);

  useEffect(() => {
    function onMove(event: MouseEvent) {
      const state = drag.current;
      if (!state) return;
      if (state.side === 'left') {
        setLeftWidth(Math.min(360, Math.max(208, state.startWidth + event.clientX - state.startX)));
      } else {
        setRightWidth(Math.min(640, Math.max(260, state.startWidth + state.startX - event.clientX)));
      }
    }
    function onUp() {
      drag.current = null;
      document.body.classList.remove('is-resizing');
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const activeProjects = useMemo(
    () => projects.filter((project) => project.status !== 'archived' && (trees[project.id]?.runs.length ?? 0) > 0),
    [projects, trees],
  );
  const archivedProjects = useMemo(
    () => projects.filter((project) => project.status === 'archived' || (trees[project.id]?.runs.length ?? 0) === 0),
    [projects, trees],
  );
  const archivedProjectIds = useMemo(
    () => new Set(projects.filter((project) => project.status === 'archived').map((project) => project.id)),
    [projects],
  );
  const activeRuns = useMemo(
    () => Object.values(trees).flatMap((tree) => tree.runs).filter((node) => !archivedProjectIds.has(node.run.project_id)),
    [trees, archivedProjectIds],
  );

  const runId = route.view === 'run' || route.view === 'orchestrator' ? route.runId : null;
  const projectId = route.view === 'project'
    ? route.projectId
    : runId
      ? activeRuns.find((node) => node.run.id === runId)?.run.project_id ?? null
      : activeProjects[0]?.id ?? null;

  const active = route.view === 'project' || route.view === 'run' || route.view === 'orchestrator' ? 'projects' : route.view;
  const initials = session?.user.email.slice(0, 2).toUpperCase() ?? 'KP';
  const routeTitle = route.view === 'projects'
    ? 'Projects'
    : route.view === 'project'
      ? 'Project workspace'
      : route.view === 'run'
        ? 'Run'
        : route.view === 'orchestrator'
          ? 'Orchestrator'
          : route.view === 'agents'
            ? 'Agents'
            : route.view === 'connectors'
              ? 'Connectors'
              : route.view === 'brain'
                ? 'Brain'
                : 'Workspace';

  function startResize(side: 'left' | 'right', event: React.MouseEvent) {
    event.preventDefault();
    drag.current = { side, startX: event.clientX, startWidth: side === 'left' ? leftWidth : rightWidth };
    document.body.classList.add('is-resizing');
  }

  return (
    <div className="k-shell k-app">
      {leftOpen && (
        <aside className="k-leftbar" style={{ width: leftWidth }} aria-label="Primary sidebar">
          <div className="k-leftbar__head">
            <Brand width={136} />
            <button type="button" className="k-icon-button" aria-label="Collapse left sidebar" title="Collapse left sidebar" onClick={() => setLeftOpen(false)}>
              <PanelLeftIcon />
            </button>
          </div>

          <nav className="k-nav" aria-label="Main">
            <button type="button" className={`k-nav__item${active === 'projects' ? ' is-active' : ''}`} onClick={() => navigate('/projects')}>
              <ProjectsIcon size={16} /><span>Projects</span>
            </button>
            <button type="button" className={`k-nav__item${active === 'agents' ? ' is-active' : ''}`} onClick={() => navigate('/agents')}>
              <ProjectsIcon size={16} /><span>Agents</span>
            </button>
            <button type="button" className={`k-nav__item${active === 'connectors' ? ' is-active' : ''}`} onClick={() => navigate('/connectors')}>
              <ConnectorsIcon size={16} /><span>Connectors</span>
            </button>
            <button type="button" className={`k-nav__item${active === 'brain' ? ' is-active' : ''}`} onClick={() => navigate('/brain')}>
              <BrainIcon size={16} /><span>Brain</span>
            </button>
          </nav>

          <div className="k-tree" aria-label="Project tree">
            <div className="k-tree__heading">
              <span>Projects</span>
              <button
                type="button"
                className="k-tree__add"
                title="New project"
                aria-label="New project"
                onClick={() => {
                  navigate('/projects');
                  window.setTimeout(() => window.dispatchEvent(new Event('kepler:new-project')), 30);
                }}
              >
                +
              </button>
            </div>
            {activeProjects.length === 0 && <p className="k-tree__empty">No active projects yet.</p>}
            {activeProjects.map((project) => {
              const tree = trees[project.id];
              const isOpen = expanded[project.id] ?? true;
              const agents = Array.from(new Set(tree?.runs.flatMap((node) => node.agents.map((group) => group.agent)) ?? []));
              return (
                <div key={project.id} className="k-tree__project">
                  <div className={`k-tree__row${route.view === 'project' && route.projectId === project.id ? ' is-active' : ''}`}>
                    <button type="button" className="k-tree__toggle" aria-expanded={isOpen} onClick={() => setExpanded((prev) => ({ ...prev, [project.id]: !isOpen }))}>
                      <ChevronIcon open={isOpen} />
                    </button>
                    <button type="button" className="k-tree__label" onClick={() => navigate(`/projects/${project.id}`)}>
                      {project.name}
                    </button>
                  </div>
                  {isOpen && (
                    <div className="k-tree__children">
                      <div className="k-tree__branch">Runs</div>
                      {tree?.runs.map((node) => (
                        <button
                          key={node.run.id}
                          type="button"
                          className={`k-tree__run${route.view === 'run' && route.runId === node.run.id ? ' is-active' : ''}`}
                          onClick={() => navigate(runPath(node.run.id))}
                        >
                          <span className={`k-tree__dot k-tree__dot--${node.run.status.toLowerCase()}`} />
                          <span className="k-tree__run-goal">{node.run.goal}</span>
                        </button>
                      ))}
                      <div className="k-tree__branch">Agents</div>
                      {agents.length === 0 && <span className="k-tree__muted">No workers yet</span>}
                      {agents.map((agent) => (
                        <div key={agent} className="k-tree__agent">
                          <span className="k-tree__agent-dot" />
                          <span>{agent}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {archivedProjects.length > 0 && (
              <div className="k-tree__archive">
                <button type="button" className="k-tree__archive-toggle" aria-expanded={archiveOpen} onClick={() => setArchiveOpen((value) => !value)}>
                  <ChevronIcon open={archiveOpen} />
                  Archivio / Collegati ({archivedProjects.length})
                </button>
                {archiveOpen && archivedProjects.map((project) => (
                  <button key={project.id} type="button" className="k-tree__archived-item" onClick={() => navigate(`/projects/${project.id}`)}>
                    {project.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="k-sidebar__foot">
            <div className="k-user">
              <span className="k-avatar" aria-hidden>{initials}</span>
              <span className="k-user__meta">
                <span className="k-user__email" title={session?.user.email}>{session?.user.email}</span>
                <span className="k-user__org">{session?.organization.name} · {session?.role}</span>
              </span>
            </div>
            <button type="button" className="k-icon-button" aria-label="Sign out" title="Sign out" onClick={() => void signOut()}>
              <LogOutIcon size={16} />
            </button>
          </div>
        </aside>
      )}

      {leftOpen && <div className="k-resizer" role="separator" aria-label="Resize left sidebar" aria-orientation="vertical" onMouseDown={(event) => startResize('left', event)} />}

      <div className="k-workspace k-center">
        <header className="k-topbar">
          {!leftOpen && (
            <button type="button" className="k-icon-button" aria-label="Expand left sidebar" title="Show left sidebar" onClick={() => setLeftOpen(true)}>
              <PanelLeftIcon />
            </button>
          )}
          <div className="k-topbar__title">
            <span className="k-topbar__eyebrow">{routeTitle}</span>
            <span className="k-topbar__name">{routeTitle}</span>
          </div>
          <div className="k-topbar__status">
            <span className="k-live-dot" />
            <span>Connected</span>
            <span className="k-topbar__divider">·</span>
            <span>{activeRuns.length} run{activeRuns.length === 1 ? '' : 's'}</span>
          </div>
          <div className="k-topbar__actions">
            <CommandPalette
              trigger={(open) => (
                <button type="button" className="k-palette-trigger" onClick={open} aria-label="Search (Ctrl+K)">
                  <SearchIcon size={15} />
                  <span className="k-palette-trigger__label">Search</span>
                  <kbd className="k-palette-trigger__keys">Ctrl K</kbd>
                </button>
              )}
            />
            <button
              type="button"
              className={`k-icon-button${rightOpen ? ' is-active' : ''}`}
              aria-label={rightOpen ? 'Collapse right panel' : 'Expand right panel'}
              title={rightOpen ? 'Collapse right panel' : 'Expand right panel'}
              onClick={() => setRightOpen((value) => !value)}
            >
              <PanelRightIcon />
            </button>
            <button type="button" className="k-icon-button" aria-label="Push notifications" title="Push notifications" onClick={() => setPushOpen(true)}>
              <BellIcon size={16} />
            </button>
            <button
              type="button"
              className="k-icon-button"
              aria-label={theme === 'kepler-dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'kepler-dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={() => setTheme(theme === 'kepler-dark' ? 'kepler-light' : 'kepler-dark')}
            >
              {theme === 'kepler-dark' ? <SunIcon size={16} /> : <MoonIcon size={16} />}
            </button>
          </div>
        </header>

        <main className="k-main" id="k-main" tabIndex={-1}>
          {children}
        </main>
      </div>

      {rightOpen && <div className="k-resizer" role="separator" aria-label="Resize right panel" aria-orientation="vertical" onMouseDown={(event) => startResize('right', event)} />}

      {rightOpen && (
        <aside className="k-rightbar" style={{ width: rightWidth }} aria-label="Inspector panel">
          <div className="k-rightbar__head">
            <strong>Workspace panel</strong>
            <button type="button" className="k-icon-button" aria-label="Collapse right panel" title="Collapse right panel" onClick={() => setRightOpen(false)}>
              <PanelRightIcon />
            </button>
          </div>
          <RightPanel tab={rightTab} onTab={setRightTab} runId={runId} projectId={projectId} />
        </aside>
      )}

      {pushOpen && <PushPanel onClose={() => setPushOpen(false)} />}
    </div>
  );
}
