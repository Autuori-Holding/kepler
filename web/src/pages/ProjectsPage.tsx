import type { CSSProperties } from 'react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { Project } from '../api/types';
import { navigate, projectPath } from '../router';
import { ArrowRightIcon, PlusIcon } from '../components/Icons';
import {
  ErrorNotice,
  LoadingLine,
  SkeletonCards,
  PageHeader,
  Panel,
  formatDate,
} from '../components/ui';

export function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [runCounts, setRunCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [attachProject, setAttachProject] = useState('');
  const [attachPath, setAttachPath] = useState('');
  const [attachBusy, setAttachBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listProjects();
      setProjects(response.items);
      const pairs = await Promise.all(
        response.items.map(async (project) => {
          const tree = await api.projectTree(project.id).catch(() => null);
          return [project.id, tree?.runs.length ?? 0] as const;
        }),
      );
      setRunCounts(Object.fromEntries(pairs));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load projects');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const openCreate = () => setCreating(true);
    window.addEventListener('kepler:new-project', openCreate);
    return () => window.removeEventListener('kepler:new-project', openCreate);
  }, []);

  const activeProjects = useMemo(
    () => projects.filter((project) => project.status !== 'archived' && (runCounts[project.id] ?? 0) > 0),
    [projects, runCounts],
  );
  const archivedProjects = useMemo(
    () => projects.filter((project) => project.status === 'archived' || (runCounts[project.id] ?? 0) === 0),
    [projects, runCounts],
  );

  function announceChange() {
    window.dispatchEvent(new Event('kepler:tree-changed'));
  }

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;

    setSubmitting(true);
    setError(null);
    try {
      const project = await api.createProject(trimmed);
      setProjects((current) => [project, ...current]);
      setRunCounts((current) => ({ ...current, [project.id]: 0 }));
      setName('');
      setCreating(false);
      announceChange();
      navigate(projectPath(project.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the project');
    } finally {
      setSubmitting(false);
    }
  }

  async function onAttach(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const projectId = attachProject || projects[0]?.id;
    const localPath = attachPath.trim();
    if (!projectId || !localPath) return;
    setAttachBusy(true);
    setError(null);
    try {
      const attached = await api.attachLocalRepository(projectId, localPath);
      await api.indexRepository(attached.repository.id).catch(() => undefined);
      setAttachPath('');
      setAttaching(false);
      announceChange();
      navigate(projectPath(projectId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not attach the repository');
    } finally {
      setAttachBusy(false);
    }
  }

  function openCreate() {
    setAttaching(false);
    setCreating(true);
  }

  function openAttach() {
    setCreating(false);
    setAttachProject(activeProjects[0]?.id ?? projects[0]?.id ?? '');
    setAttaching(true);
  }

  return (
    <div className="k-page">
      <PageHeader
        eyebrow="Workspace"
        title="Projects"
        description="A project is a repository plus the runs, agents and evidence that move it forward."
        actions={
          <>
            <button type="button" className="k-button k-button--ghost" onClick={openAttach} disabled={projects.length === 0}>
              Collega repository
            </button>
            <button type="button" className="k-button k-button--primary" onClick={openCreate}>
              <PlusIcon size={16} />
              Nuovo progetto
            </button>
          </>
        }
      />

      {error && <ErrorNotice message={error} onRetry={() => void load()} />}

      {attaching && (
        <Panel className="k-create-panel">
          <form className="k-form" onSubmit={onAttach}>
            <div className="k-form__row">
              <label className="k-field">
                <span className="k-field__label">Project</span>
                <select className="k-input" value={attachProject} onChange={(event) => setAttachProject(event.target.value)}>
                  {activeProjects.map((project) => (
                    <option key={project.id} value={project.id}>{project.name}</option>
                  ))}
                  {archivedProjects.map((project) => (
                    <option key={project.id} value={project.id}>{project.name} (archivio)</option>
                  ))}
                </select>
              </label>
              <label className="k-field k-field--grow">
                <span className="k-field__label">Local repository path on the control-plane host</span>
                <input
                  className="k-input"
                  autoFocus
                  required
                  value={attachPath}
                  onChange={(event) => setAttachPath(event.target.value)}
                  placeholder="/home/autcir/Work/my-project"
                />
              </label>
              <div className="k-inline-form__actions">
                <button type="button" className="k-button k-button--ghost" onClick={() => setAttaching(false)}>Cancel</button>
                <button type="submit" className="k-button k-button--primary" disabled={attachBusy || !attachPath.trim()}>
                  {attachBusy ? 'Collegando…' : 'Collega e indicizza'}
                </button>
              </div>
            </div>
          </form>
        </Panel>
      )}

      {creating && (
        <Panel className="k-create-panel">
          <form className="k-inline-form" onSubmit={onCreate}>
            <label className="k-field k-field--grow">
              <span className="k-field__label">Project name</span>
              <input
                className="k-input"
                autoFocus
                required
                maxLength={120}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Control plane"
              />
            </label>
            <div className="k-inline-form__actions">
              <button type="button" className="k-button k-button--ghost" onClick={() => setCreating(false)}>Cancel</button>
              <button type="submit" className="k-button k-button--primary" disabled={submitting}>
                {submitting ? 'Creating…' : 'Create project'}
              </button>
            </div>
          </form>
        </Panel>
      )}

      {loading ? (
        <>
          <LoadingLine label="Loading projects" />
          <SkeletonCards />
        </>
      ) : activeProjects.length === 0 ? (
        <div className="k-panel k-project-onboarding">
          <h2 className="k-section-title">Start from a project</h2>
          <p className="k-description">
            No active project has a run yet. Create a project or connect a repository; archived projects and projects without runs stay collapsed in the archive.
          </p>
          <div className="k-project-onboarding__actions">
            <button type="button" className="k-button k-button--primary" onClick={openCreate}>
              <PlusIcon size={16} />
              Nuovo progetto
            </button>
            <button type="button" className="k-button k-button--ghost" onClick={openAttach} disabled={projects.length === 0}>
              Collega repository
            </button>
          </div>
        </div>
      ) : (
        <div className="k-card-grid">
          {activeProjects.map((project, index) => (
            <button
              key={project.id}
              type="button"
              className="k-project-card"
              style={{ '--i': Math.min(index, 12) } as CSSProperties}
              onClick={() => navigate(projectPath(project.id))}
            >
              <span className="k-project-card__mark" aria-hidden>
                {project.name.slice(0, 2).toUpperCase()}
              </span>
              <span className="k-project-card__body">
                <span className="k-project-card__name">{project.name}</span>
                <span className="k-project-card__meta">
                  {runCounts[project.id]} run{runCounts[project.id] === 1 ? '' : 's'} · created {formatDate(project.created_at)}
                </span>
              </span>
              <span className="k-project-card__arrow" aria-hidden>
                <ArrowRightIcon size={16} />
              </span>
            </button>
          ))}
        </div>
      )}

      {archivedProjects.length > 0 && (
        <details className="k-archive-box">
          <summary>Archivio / Collegati ({archivedProjects.length})</summary>
          <div className="k-archive-box__list">
            {archivedProjects.map((project) => (
              <div key={project.id} className="k-archive-box__item">
                <span>{project.name}</span>
                <span>{project.status === 'archived' ? 'archived' : 'no runs'} · {formatDate(project.created_at)}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
