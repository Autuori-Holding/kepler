import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { FirstRunCard } from './FirstRunCard';
import {
  ArrowRight,
  FolderGit2,
  GitBranch,
  Laptop,
  Layers,
  Plus,
  Server,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type {
  Agent,
  EngineeringVertical,
  HerdrCliProfile,
  HerdrMachine,
  HerdrSession,
  Project,
  Repository,
} from '../../../../shared/commandCenter';
import { api, type ClientGitWorktree } from '../apiClient';
import {
  formatRelativeTime,
  type WorkspaceMissionItem,
} from '../agentManagerHelpers';
import type { AgentStudioMode } from './AgentVerticalizerModal';

export interface ActiveWorkspaceCanvasProps {
  currentProject: Project | null;
  projects: Project[];
  repositories: Repository[];
  agents?: Agent[];
  verticals?: EngineeringVertical[];
  verticalCliBindings?: Record<string, string>;
  herdrMachines?: HerdrMachine[];
  selectedVertical: EngineeringVertical | null;
  activeCli: HerdrCliProfile | null;
  recentMissions: Array<WorkspaceMissionItem & { workspaceName?: string }>;
  activeSessions: HerdrSession[];
  starters: Array<{ label: string; prompt: string }>;
  dockProjectId: string;
  dockRepoId: string;
  busy: boolean;
  canManage: boolean;
  userName?: string;
  skillsCount: number;
  activeMcpCount?: number;
  activePluginCount?: number;
  bestPracticesCount?: number;
  composerElement: ReactNode;
  mcpOptionsElement?: ReactNode;
  onChangeDockProject: (projectId: string) => void;
  onChangeDockRepo: (repoId: string) => void;
  onSelectVertical?: (verticalId: string) => void;
  onQuickLaunchAgent?: (agent: Agent) => void;
  onSelectStarter: (prompt: string) => void;
  onOpenMission: (kind: 'workflow' | 'plan' | 'chat', id: string) => void;
  onFocusSession: (session: HerdrSession) => void;
  onSpawnSquad: () => void;
  onOpenAgentStudio: (mode: AgentStudioMode) => void;
  onOpenMarket: () => void;
  onOpenRepoStudy?: () => void;
  onOpenParallelGrid: () => void;
  onProjectCreated: (project: Project) => void;
  onRefreshAll: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function ActiveWorkspaceCanvas({
  currentProject,
  userName,
  projects,
  repositories,
  herdrMachines = [],
  recentMissions,
  activeSessions,
  starters,
  dockProjectId,
  dockRepoId,
  skillsCount,
  activeMcpCount = 0,
  activePluginCount = 0,
  bestPracticesCount = 0,
  composerElement,
  mcpOptionsElement,
  onChangeDockProject,
  onChangeDockRepo,
  onSelectStarter,
  onOpenMission,
  onFocusSession,
  onOpenMarket,
  onProjectCreated,
  onRefreshAll,
  onToast,
}: ActiveWorkspaceCanvasProps): ReactElement {
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [submittingProject, setSubmittingProject] = useState(false);

  const [selectedHostId, setSelectedHostId] = useState<string>('local');
  const [worktrees, setWorktrees] = useState<ClientGitWorktree[]>([]);
  const [creatingWorktree, setCreatingWorktree] = useState(false);
  const [newWorktreeBranch, setNewWorktreeBranch] = useState('');
  const [submittingWorktree, setSubmittingWorktree] = useState(false);

  const projectRepos = currentProject
    ? repositories.filter((r) => r.projectId === currentProject.id)
    : repositories;

  const activeRepo = projectRepos.find((r) => r.id === dockRepoId) ?? projectRepos[0] ?? null;

  useEffect(() => {
    let active = true;
    const pid = dockProjectId || currentProject?.id;
    void api
      .listWorkspaceWorktrees(pid)
      .then((res) => {
        if (active) setWorktrees(res.worktrees ?? []);
      })
      .catch(() => {
        if (active) setWorktrees([]);
      });
    return () => {
      active = false;
    };
  }, [dockProjectId, currentProject?.id]);

  async function handleCreateProject(e: FormEvent): Promise<void> {
    e.preventDefault();
    const name = newProjectName.trim();
    if (name.length < 2) return;
    setSubmittingProject(true);
    try {
      const res = await api.createProject({ name, environment: 'staging' });
      setNewProjectName('');
      setCreatingProject(false);
      await onRefreshAll();
      onProjectCreated(res.project);
      onToast(`Project "${res.project.name}" created.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setSubmittingProject(false);
    }
  }

  async function handleCreateWorktree(e: FormEvent): Promise<void> {
    e.preventDefault();
    const branch = newWorktreeBranch.trim();
    if (!branch) return;
    setSubmittingWorktree(true);
    try {
      const pid = dockProjectId || currentProject?.id;
      const res = await api.createWorkspaceWorktree(branch, pid);
      const listed = await api.listWorkspaceWorktrees(pid);
      setWorktrees(listed.worktrees ?? []);
      setNewWorktreeBranch('');
      setCreatingWorktree(false);
      onToast(`Created isolated worktree branch "${res.worktree.branch}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create isolated worktree');
    } finally {
      setSubmittingWorktree(false);
    }
  }

  const workspaceControls = (
    <>
        <div className="kp-ag-prebar" aria-label="Workspace execution context">
          <div className="kp-ag-prebar-group">
            <label className="kp-ag-prebtn" title="Execution host">
              {selectedHostId === 'local' ? <Laptop size={13} aria-hidden="true" /> : <Server size={13} aria-hidden="true" />}
              <select
                aria-label="Execution environment"
                className="ag-inline-select"
                style={{ border: 'none', background: 'transparent', padding: 0, minHeight: 0, fontSize: 12.5 }}
                value={selectedHostId}
                onChange={(e) => setSelectedHostId(e.target.value)}
              >
                <option value="local">This Computer</option>
                {herdrMachines.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} ({m.host})
                  </option>
                ))}
              </select>
            </label>

            {projects.length > 0 ? (
              <label className="kp-ag-prebtn" title="Target project workspace">
                <FolderGit2 size={13} aria-hidden="true" />
                <select
                  aria-label="Workspace project"
                  className="ag-inline-select"
                  style={{ border: 'none', background: 'transparent', padding: 0, minHeight: 0, fontSize: 12.5 }}
                  value={dockProjectId || currentProject?.id || ''}
                  onChange={(e) => {
                    if (e.target.value === '__new__') {
                      setCreatingProject(true);
                    } else {
                      onChangeDockProject(e.target.value);
                    }
                  }}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                  <option value="__new__">+ New project…</option>
                </select>
              </label>
            ) : (
              <button
                type="button"
                className="kp-ag-prebtn"
                onClick={() => setCreatingProject(true)}
              >
                <Plus size={13} aria-hidden="true" />
                <span>New project</span>
              </button>
            )}

            {projectRepos.length > 0 && (
              <label className="kp-ag-prebtn" title="Target repository and branch">
                <GitBranch size={13} aria-hidden="true" />
                <select
                  aria-label="Repository"
                  className="ag-inline-select"
                  style={{ border: 'none', background: 'transparent', padding: 0, minHeight: 0, fontSize: 12.5 }}
                  value={dockRepoId}
                  onChange={(e) => onChangeDockRepo(e.target.value)}
                >
                  <option value="">All repos ({projectRepos.length})</option>
                  {projectRepos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.fullName} · {r.defaultBranch}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <button
              type="button"
              className={`kp-ag-prebtn ${creatingWorktree ? 'active' : ''}`}
              onClick={() => setCreatingWorktree((v) => !v)}
              title="Create an isolated git worktree branch for parallel agent work"
            >
              <GitBranch size={13} aria-hidden="true" />
              <span>
                {worktrees.length > 1
                  ? `${worktrees.length} worktrees`
                  : activeRepo?.defaultBranch || 'New worktree'}
              </span>
            </button>
          </div>
        </div>

        {/* Inline New Project Form */}
        {creatingProject && (
          <form
            className="kp-inline-form kp-ag-new-ws-form"
            style={{ marginBottom: 12 }}
            onSubmit={(e) => void handleCreateProject(e)}
          >
            <input
              aria-label="New project name"
              className="cc-input"
              placeholder="Project workspace name…"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              required
              minLength={2}
              autoFocus
            />
            <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm" disabled={submittingProject}>
              {submittingProject ? 'Creating…' : 'Create Project'}
            </button>
            <button type="button" className="cc-btn cc-btn-sm" onClick={() => setCreatingProject(false)}>
              Cancel
            </button>
          </form>
        )}

        {/* Inline New Isolated Worktree Form */}
        {creatingWorktree && (
          <form
            className="kp-inline-form kp-ag-new-ws-form"
            style={{ marginBottom: 12 }}
            onSubmit={(e) => void handleCreateWorktree(e)}
          >
            <input
              aria-label="New worktree branch name"
              className="cc-input cc-mono"
              placeholder="feat/agent-experiment"
              value={newWorktreeBranch}
              onChange={(e) => setNewWorktreeBranch(e.target.value)}
              required
              autoFocus
            />
            <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm" disabled={submittingWorktree}>
              {submittingWorktree ? 'Creating…' : 'Create Worktree'}
            </button>
            <button type="button" className="cc-btn cc-btn-sm" onClick={() => setCreatingWorktree(false)}>
              Cancel
            </button>
          </form>
        )}

    </>
  );

  return (
    <div className="kp-ag-stage">
      <div className="kp-ag-stage-inner">
        {/* Clean Antigravity Greeting */}
        <section className="kp-ag-hero-v2" aria-label="Start new conversation">
          <h1 className="kp-ag-greeting">
            {currentProject ? currentProject.name : (userName ? `Hi, ${userName.split(' ')[0]}.` : 'Hi.')}
          </h1>
          <p className="kp-ag-hero-sub">
            Ask the Orchestrator: it reads the project, prepares the plan, and sends it to the workers.
          </p>
        </section>

        {/* Single Unified Antigravity Composer Surface */}
        <section className="kp-ag-composer-wrap" aria-label="Agent chat composer">
          {composerElement}
          {mcpOptionsElement}
          {currentProject && <FirstRunCard projectId={currentProject.id} projectName={currentProject.name} />}
        </section>

        {/* Il contesto di lavoro, i prompt suggeriti e la personalizzazione stanno sotto il composer:
            la prima schermata e' il saluto e una riga di scrittura. */}
        <details className="kp-ag-starters">
          <summary className="kp-ag-text-link">Project, repos and context</summary>
          {workspaceControls}
          <div className="kp-ag-action-strip" aria-label="Active customization context">
            <span className="kp-ag-stack-meta cc-num">
              {skillsCount} skills · {activeMcpCount} MCP · {activePluginCount} plugins · {bestPracticesCount} rules
            </span>
            <button type="button" className="kp-ag-text-link" onClick={onOpenMarket}>
              Customize
            </button>
          </div>
          {starters.length > 0 && (
            <div className="kp-ag-starter-row" aria-label="Suggested prompts">
              {starters.slice(0, 3).map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  className="kp-ag-starter-card"
                  onClick={() => onSelectStarter(starter.prompt)}
                  title={starter.prompt}
                >
                  <span className="kp-ag-starter-title">{starter.label}</span>
                  <span className="kp-ag-starter-desc">{starter.prompt}</span>
                </button>
              ))}
            </div>
          )}
        </details>


        {/* Recent Conversations & Live Panes */}
        {(recentMissions.length > 0 || activeSessions.length > 0) && (
          <section className="kp-ag-threads" aria-label="Recent conversations">
            <div className="kp-section-kicker">
              <span>Recent</span>
            </div>

            <div className="kp-ag-thread-list">
              {activeSessions.slice(0, 3).map((session) => (
                <button
                  key={`sess-${session.id}`}
                  type="button"
                  className="kp-ag-thread-row"
                  onClick={() => onFocusSession(session)}
                >
                  <div className="kp-ag-thread-main">
                    <Terminal size={14} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />
                    <span className="kp-ag-thread-title">{session.title}</span>
                  </div>
                  <div className="kp-ag-thread-right">
                    <span className="cc-mono" style={{ fontSize: 11, color: 'var(--cc-text-3)' }}>
                      {session.cliName}
                    </span>
                    <ArrowRight size={13} style={{ color: 'var(--cc-text-3)' }} />
                  </div>
                </button>
              ))}

              {recentMissions.slice(0, 4).map((m) => (
                <button
                  key={`miss-${m.kind}-${m.id}`}
                  type="button"
                  className="kp-ag-thread-row"
                  onClick={() => onOpenMission(m.kind, m.id)}
                >
                  <div className="kp-ag-thread-main">
                    {m.kind === 'chat' ? (
                      <Sparkles size={14} style={{ color: 'var(--cc-text-3)', flexShrink: 0 }} />
                    ) : m.kind === 'plan' ? (
                      <Layers size={14} style={{ color: 'var(--cc-text-3)', flexShrink: 0 }} />
                    ) : (
                      <FolderGit2 size={14} style={{ color: 'var(--cc-text-3)', flexShrink: 0 }} />
                    )}
                    <span className="kp-ag-thread-title">{m.title}</span>
                  </div>
                  <div className="kp-ag-thread-right">
                    <span style={{ fontSize: 11.5, color: 'var(--cc-text-3)' }} className="cc-num">
                      {formatRelativeTime(m.timestamp)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
