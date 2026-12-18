import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { FolderGit2, Play, Terminal, X } from 'lucide-react';
import { useModalFocus } from '../modalFocus';
import type { HerdrCliProfile, HerdrSession, Project, Repository, Task } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import { useLiveSessions } from '../useLiveSessions';
import {
  branchSlugForTask,
  initialPromptForTask,
  linkedTaskSession,
  openTaskSession,
  taskRepository,
} from '../taskWorkspace';
import { DEFAULT_CLI_STORAGE_KEY, resolveDefaultCli } from '../onboarding';

interface DialogProps {
  task: Task | null;
  projects: Project[];
  repositories?: Repository[];
  onClose: () => void;
  onOpenSession?: (session: HerdrSession) => void;
  onCreated?: () => void | Promise<void>;
  onToast?: (msg: string) => void;
}

/** Prefilled start flow: the owner sees the task, project, repository and branch before anything is created. */
export function TaskWorkspaceDialog({
  task,
  projects,
  repositories = [],
  onClose,
  onOpenSession,
  onCreated,
  onToast,
}: DialogProps): ReactElement | null {
  const dialogRef = useModalFocus<HTMLDivElement>(Boolean(task));
  const [catalog, setCatalog] = useState<HerdrCliProfile[]>([]);
  const [cliId, setCliId] = useState('claude-code');
  const [repositoryId, setRepositoryId] = useState('');
  const [branch, setBranch] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState<'spawn' | 'worktree' | null>(null);
  const [error, setError] = useState('');
  const [catalogNote, setCatalogNote] = useState('');
  const loadedTaskId = useRef('');
  const taskId = task?.id ?? '';

  const projectName = task ? (projects.find((project) => project.id === task.projectId)?.name ?? task.projectId) : '';
  const projectRepos = useMemo(
    () => (task ? repositories.filter((repo) => repo.projectId === task.projectId) : []),
    [repositories, task],
  );
  const repository = task ? projectRepos.find((repo) => repo.id === repositoryId) ?? taskRepository(task, repositories) : undefined;

  // Reset the draft only when a different task opens the dialog; a refresh of the same task must not clear typing.
  useEffect(() => {
    if (!task) {
      loadedTaskId.current = '';
      return;
    }
    if (loadedTaskId.current === task.id) return;
    loadedTaskId.current = task.id;
    const repo = taskRepository(task, repositories);
    setRepositoryId(repo?.id ?? '');
    setBranch(branchSlugForTask(task));
    setPrompt(initialPromptForTask(task, projects.find((p) => p.id === task.projectId)?.name ?? task.projectId, repo?.fullName));
    setError('');
    setBusy(null);
    setCatalogNote('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  useEffect(() => {
    if (!taskId) return;
    let live = true;
    void api
      .getHerdrStatus()
      .then((status) => {
        if (!live) return;
        const nextCatalog = status.catalog ?? [];
        let saved: string | null = null;
        try {
          saved = localStorage.getItem(DEFAULT_CLI_STORAGE_KEY);
        } catch {
          saved = null;
        }
        setCatalog(nextCatalog);
        setCliId(resolveDefaultCli(nextCatalog, saved));
      })
      .catch(() => {
        if (live) setCatalogNote('Could not read the CLI list; the default CLI will be used.');
      });
    return () => {
      live = false;
    };
  }, [taskId]);

  useEffect(() => {
    if (!taskId) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [taskId, busy, onClose]);

  if (!task) return null;

  const installedCount = catalog.filter((cli) => cli.binaryInstalledLocally).length;

  async function startSession(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!task || busy) return;
    setBusy('spawn');
    setError('');
    try {
      const res = await api.spawnHerdrSession({
        cliId,
        projectId: task.projectId,
        repositoryId: repository?.id ?? task.repositoryId,
        verticalId: task.verticalId,
        title: `${task.key} · ${task.title}`.slice(0, 64),
        initialPrompt: prompt.trim() || initialPromptForTask(task, projectName, repository?.fullName),
      });
      await onCreated?.();
      onToast?.(`Started workspace for ${task.key}`);
      openTaskSession(res.session, onOpenSession);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the workspace');
    } finally {
      setBusy(null);
    }
  }

  async function createWorktree(): Promise<void> {
    if (!task || busy || !branch.trim()) return;
    setBusy('worktree');
    setError('');
    try {
      const res = await api.createWorkspaceWorktree(branch.trim(), task.projectId);
      await onCreated?.();
      onToast?.(`Created worktree ${res.worktree.branch}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the worktree');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      ref={dialogRef}
      className="kp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Start workspace for ${task.key}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="kp-modal-panel kp-task-workspace-dialog">
        <header className="kp-modal-head">
          <div>
            <h2 className="kp-modal-title">Start workspace for {task.key}</h2>
            <p className="kp-modal-sub">
              {task.title} · {projectName}
              {repository ? ` · ${repository.fullName}` : ' · no repository attached'}
            </p>
          </div>
          <button type="button" className="ag-icon-btn" aria-label="Close start workspace" onClick={onClose} disabled={Boolean(busy)}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <form className="kp-modal-form" onSubmit={(event) => void startSession(event)}>
          {error && <p className="kp-task-feedback is-bad" role="alert">{error}</p>}
          {catalogNote && <p className="kp-empty-note" role="status">{catalogNote}</p>}

          <label className="kp-field">
            <span>Repository</span>
            <select
              className="cc-select"
              aria-label="Workspace repository"
              value={repository?.id ?? ''}
              onChange={(event) => setRepositoryId(event.target.value)}
            >
              <option value="">No repository</option>
              {projectRepos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.fullName}{repo.localPath ? '' : ' (no local checkout)'}
                </option>
              ))}
            </select>
          </label>

          <label className="kp-field">
            <span>Agent CLI {installedCount > 0 ? `(${installedCount} installed)` : ''}</span>
            <select className="cc-select" aria-label="Agent CLI" value={cliId} onChange={(event) => setCliId(event.target.value)}>
              {catalog.length === 0 && <option value="claude-code">Claude Code (default)</option>}
              {catalog.map((cli) => (
                <option key={cli.id} value={cli.id}>
                  {cli.name}{cli.binaryInstalledLocally ? '' : ' (not installed)'}
                </option>
              ))}
            </select>
          </label>

          <label className="kp-field">
            <span>Worktree branch (optional)</span>
            <input
              className="cc-input cc-mono"
              aria-label="Worktree branch"
              maxLength={80}
              placeholder="task/kep-7-fix-login"
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
            />
          </label>

          <label className="kp-field">
            <span>First prompt</span>
            <textarea
              className="cc-textarea"
              aria-label="First prompt"
              rows={4}
              maxLength={4000}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </label>

          <p className="cc-row-meta" style={{ margin: 0 }}>
            Starting an agent opens an isolated mission worktree and sends this prompt. Nothing starts until you confirm.
          </p>

          <footer className="kp-modal-foot">
            <button type="button" className="cc-btn" onClick={onClose} disabled={Boolean(busy)}>
              Cancel
            </button>
            <button
              type="button"
              className="cc-btn"
              onClick={() => void createWorktree()}
              disabled={Boolean(busy) || !branch.trim() || !repository}
              title={repository ? 'Create a named git worktree without starting an agent' : 'Attach a local repository first'}
            >
              <FolderGit2 size={13} aria-hidden="true" />
              <span>{busy === 'worktree' ? 'Creating…' : 'Create worktree only'}</span>
            </button>
            <button type="submit" className="cc-btn cc-btn-primary" disabled={Boolean(busy) || !cliId}>
              <Play size={13} aria-hidden="true" />
              <span>{busy === 'spawn' ? 'Starting…' : 'Start agent'}</span>
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}

interface ActionProps {
  task: Task;
  projects: Project[];
  repositories?: Repository[];
  onOpenSession?: (session: HerdrSession) => void;
  onCreated?: () => void | Promise<void>;
  onToast?: (msg: string) => void;
  className?: string;
}

/** One clear action: open the linked workspace session, or open the prefilled start dialog. */
export function TaskWorkspaceAction({
  task,
  projects,
  repositories = [],
  onOpenSession,
  onCreated,
  onToast,
  className = '',
}: ActionProps): ReactElement {
  const sessions = useLiveSessions();
  const [open, setOpen] = useState(false);
  const linked = linkedTaskSession(task, sessions);
  const label = linked ? 'Open workspace' : 'Start workspace';

  return (
    <>
      <button
        type="button"
        className={`cc-btn cc-btn-sm kp-task-workspace-btn ${className}`.trim()}
        aria-label={`${label} for ${task.key}`}
        title={linked ? `Open the live session for ${task.key}` : `Start a workspace for ${task.key}`}
        onClick={() => {
          if (linked) {
            onToast?.(`Opened workspace for ${task.key}`);
            openTaskSession(linked, onOpenSession);
          } else {
            setOpen(true);
          }
        }}
      >
        {linked ? <Terminal size={13} aria-hidden="true" /> : <FolderGit2 size={13} aria-hidden="true" />}
        <span>{label}</span>
      </button>
      <TaskWorkspaceDialog
        task={open ? task : null}
        projects={projects}
        repositories={repositories}
        onClose={() => setOpen(false)}
        onOpenSession={onOpenSession}
        onCreated={onCreated}
        onToast={onToast}
      />
    </>
  );
}
