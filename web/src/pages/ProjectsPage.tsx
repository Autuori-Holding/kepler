import type { CSSProperties } from 'react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { Project } from '../api/types';
import { navigate, projectPath } from '../router';
import { ArrowRightIcon, PlusIcon } from '../components/Icons';
import {
  EmptyState,
  ErrorNotice,
  LoadingLine,
  SkeletonCards,
  PageHeader,
  Panel,
  formatDate,
} from '../components/ui';

export function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listProjects();
      setProjects(response.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load projects');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;

    setSubmitting(true);
    setError(null);
    try {
      const project = await api.createProject(trimmed);
      setProjects((current) => [project, ...current]);
      setName('');
      setCreating(false);
      navigate(projectPath(project.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the project');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="k-page">
      <PageHeader
        eyebrow="Workspace"
        title="Projects"
        description="A project is a repository plus the runs, agents and evidence that move it forward."
        actions={
          <button
            type="button"
            className="k-button k-button--primary"
            onClick={() => setCreating((value) => !value)}
          >
            <PlusIcon size={16} />
            New project
          </button>
        }
      />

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
              <button
                type="button"
                className="k-button k-button--ghost"
                onClick={() => setCreating(false)}
              >
                Cancel
              </button>
              <button type="submit" className="k-button k-button--primary" disabled={submitting}>
                {submitting ? 'Creating…' : 'Create project'}
              </button>
            </div>
          </form>
        </Panel>
      )}

      {error && <ErrorNotice message={error} onRetry={() => void load()} />}

      {loading ? (
        <>
          <LoadingLine label="Loading projects" />
          <SkeletonCards />
        </>
      ) : projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          description="Create the first project to give your agents a place to work."
          action={
            <button type="button" className="k-button k-button--primary" onClick={() => setCreating(true)}>
              <PlusIcon size={16} />
              Create a project
            </button>
          }
        />
      ) : (
        <div className="k-card-grid">
          {projects.map((project, index) => (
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
                <span className="k-project-card__meta">Created {formatDate(project.created_at)}</span>
              </span>
              <span className="k-project-card__arrow" aria-hidden>
                <ArrowRightIcon size={16} />
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
