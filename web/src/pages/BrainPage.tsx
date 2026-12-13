import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api } from '../api/client';
import type {
  BrainEntryKind,
  BrainEntryStatus,
  BrainScope,
  ControlPlaneAgent,
  Project,
  ProjectTeamView,
  ScopedBrainEntry,
  ScopedBrainEntryVersion,
} from '../api/types';
import {
  EmptyState,
  ErrorNotice,
  LoadingLine,
  PageHeader,
  Panel,
  StatusPill,
  formatDate,
} from '../components/ui';
import './brainPage.css';

const SCOPE_OPTIONS: Array<{ value: BrainScope; label: string; description: string }> = [
  { value: 'owner', label: 'Owner', description: 'Private to your user account' },
  { value: 'team', label: 'Team', description: 'Shared with the project team' },
  { value: 'project', label: 'Project', description: 'Shared within one project' },
  { value: 'agent', label: 'Agent', description: 'Context assigned to one registered agent' },
];

const KIND_OPTIONS: Array<{ value: BrainEntryKind; label: string }> = [
  { value: 'context', label: 'Context' },
  { value: 'policy', label: 'Policy' },
  { value: 'standard', label: 'Standard' },
  { value: 'decision', label: 'Decision' },
  { value: 'lesson', label: 'Lesson' },
  { value: 'runbook', label: 'Runbook' },
  { value: 'memory', label: 'Memory' },
  { value: 'preference', label: 'Preference' },
  { value: 'pattern', label: 'Pattern' },
];

const STATUS_OPTIONS: Array<{ value: BrainEntryStatus | 'all'; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'draft', label: 'Draft' },
  { value: 'active', label: 'Active' },
  { value: 'archived', label: 'Archived' },
];

function scopeName(scope: BrainScope): string {
  return SCOPE_OPTIONS.find((item) => item.value === scope)?.label ?? scope;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function BrainPage() {
  const { session } = useAuth();
  const canContribute = Boolean(session && session.role !== 'viewer');
  const canManage = session?.role === 'owner' || session?.role === 'admin';
  const [scope, setScope] = useState<BrainScope>(session?.role === 'owner' ? 'owner' : 'team');
  const canContributeScope = canContribute && (scope !== 'owner' || session?.role === 'owner');
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [team, setTeam] = useState<ProjectTeamView | null>(null);
  const [agents, setAgents] = useState<ControlPlaneAgent[]>([]);
  const [agentId, setAgentId] = useState('');
  const [contextLoading, setContextLoading] = useState(false);
  const [entries, setEntries] = useState<ScopedBrainEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<BrainEntryStatus | 'all'>('all');
  const [reloadKey, setReloadKey] = useState(0);
  const [creating, setCreating] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editTagsText, setEditTagsText] = useState('');
  const [kind, setKind] = useState<BrainEntryKind>('context');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [saving, setSaving] = useState(false);
  const [versions, setVersions] = useState<Record<string, ScopedBrainEntryVersion[]>>({});
  const [expandedVersions, setExpandedVersions] = useState<Record<string, boolean>>({});

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === projectId) ?? null,
    [projects, projectId],
  );
  const targetScopeId = scope === 'owner'
    ? undefined
    : scope === 'team'
      ? team?.team.id
      : scope === 'project'
        ? projectId || undefined
        : agentId || undefined;

  useEffect(() => {
    let active = true;
    api.listProjects()
      .then((result) => {
        if (!active) return;
        setProjects(result.items);
        setProjectId((current) => current && result.items.some((item) => item.id === current)
          ? current
          : result.items[0]?.id ?? '');
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause, 'Could not load projects'));
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!projectId) {
      setTeam(null);
      setAgents([]);
      setAgentId('');
      setContextLoading(false);
      return;
    }
    let active = true;
    setContextLoading(true);
    Promise.all([api.getProjectTeam(projectId), api.listAgents(projectId)])
      .then(([nextTeam, nextAgents]) => {
        if (!active) return;
        setTeam(nextTeam);
        // Agent Brain entries are project-private. Organization-wide agents can be reused
        // by several projects and must never receive a promoted project-specific memory.
        const enabledAgents = nextAgents.filter(
          (agent) => agent.enabled && agent.project_id === projectId,
        );
        setAgents(enabledAgents);
        setAgentId((current) => current && enabledAgents.some((agent) => agent.id === current)
          ? current
          : enabledAgents[0]?.id ?? '');
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setTeam(null);
        setAgents([]);
        setAgentId('');
        if (scope === 'team' || scope === 'agent') {
          setError(errorMessage(cause, 'Could not load the project team and agents'));
        }
      })
      .finally(() => {
        if (active) setContextLoading(false);
      });
    return () => { active = false; };
  }, [projectId, scope]);

  useEffect(() => {
    if (scope !== 'owner' && !targetScopeId) {
      setEntries([]);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    api.listScopedBrainEntries(scope, {
      scopeId: targetScopeId,
      q: query,
      status,
    })
      .then((result) => {
        if (active) setEntries(result);
      })
      .catch((cause: unknown) => {
        if (active) {
          setEntries([]);
          setError(errorMessage(cause, 'Could not load Brain entries'));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [scope, targetScopeId, query, status, reloadKey]);

  function changeScope(next: BrainScope): void {
    setScope(next);
    setNotice(null);
    setError(null);
    setQuery('');
    setStatus('all');
    setCreating(false);
    setEditingEntryId(null);
    setEditTitle('');
    setEditContent('');
    setEditTagsText('');
    setVersions({});
    setExpandedVersions({});
  }

  async function createEntry(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canContributeScope) {
      setError('Your role cannot create entries in this Brain scope.');
      return;
    }
    if (scope !== 'owner' && !targetScopeId) {
      setError('Select a valid project, team or agent before creating an entry.');
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api.createScopedBrainEntry({
        scope,
        ...(targetScopeId ? { scope_id: targetScopeId } : {}),
        kind,
        title: title.trim(),
        content: content.trim(),
        tags: tagsText.split(',').map((tag) => tag.trim()).filter(Boolean),
      });
      setTitle('');
      setContent('');
      setTagsText('');
      setCreating(false);
      setNotice('Draft saved in the selected Brain scope.');
      setReloadKey((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not save the Brain entry'));
    } finally {
      setSaving(false);
    }
  }

  function beginEdit(entry: ScopedBrainEntry): void {
    setEditingEntryId(entry.id);
    setEditTitle(entry.title);
    setEditContent(entry.content);
    setEditTagsText(entry.tags.join(', '));
    setCreating(false);
    setError(null);
    setNotice(null);
  }

  function cancelEdit(): void {
    setEditingEntryId(null);
    setEditTitle('');
    setEditContent('');
    setEditTagsText('');
  }

  async function saveEntryEdit(event: FormEvent<HTMLFormElement>, entryId: string): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateScopedBrainEntry(entryId, {
        title: editTitle.trim(),
        content: editContent.trim(),
        tags: editTagsText.split(',').map((tag) => tag.trim()).filter(Boolean),
      });
      cancelEdit();
      setNotice('Brain entry updated. A new immutable version was recorded.');
      setReloadKey((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not update the Brain entry'));
    } finally {
      setSaving(false);
    }
  }

  async function activateEntry(entry: ScopedBrainEntry): Promise<void> {
    setError(null);
    try {
      await api.updateScopedBrainEntry(entry.id, { status: 'active' });
      setNotice(`“${entry.title}” is now active in the ${scopeName(entry.scope)} scope.`);
      setReloadKey((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not activate this entry'));
    }
  }

  async function archiveEntry(entry: ScopedBrainEntry): Promise<void> {
    setError(null);
    try {
      await api.archiveScopedBrainEntry(entry.id);
      setNotice(`“${entry.title}” was archived. Its version history remains available.`);
      setReloadKey((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not archive this entry'));
    }
  }

  async function promoteEntry(entry: ScopedBrainEntry): Promise<void> {
    const nextScope: BrainScope | null = scope === 'owner'
      ? 'team'
      : scope === 'team'
        ? 'project'
        : scope === 'project'
          ? 'agent'
          : null;
    if (!nextScope) return;
    const targetId = nextScope === 'team'
      ? team?.team.id
      : nextScope === 'project'
        ? projectId
        : agentId;
    if (!targetId) {
      setError(`Choose a destination for the ${scopeName(nextScope)} scope first.`);
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const promoted = await api.promoteScopedBrainEntry(entry.id, nextScope, targetId);
      setNotice(`Created draft v${promoted.version} in ${scopeName(nextScope)}. Source provenance is preserved.`);
      setReloadKey((value) => value + 1);
    } catch (cause) {
      setError(errorMessage(cause, 'Could not promote the Brain entry'));
    }
  }

  async function toggleVersions(entry: ScopedBrainEntry): Promise<void> {
    const expanded = !expandedVersions[entry.id];
    setExpandedVersions((current) => ({ ...current, [entry.id]: expanded }));
    if (!expanded || versions[entry.id]) return;
    try {
      const result = await api.listScopedBrainVersions(entry.id);
      setVersions((current) => ({ ...current, [entry.id]: result }));
    } catch (cause) {
      setError(errorMessage(cause, 'Could not load Brain entry history'));
    }
  }

  const contextReady = scope === 'owner'
    || (scope === 'team' && Boolean(team))
    || (scope === 'project' && Boolean(projectId))
    || (scope === 'agent' && Boolean(agentId));
  const nextScope: BrainScope | null = scope === 'owner'
    ? 'team'
    : scope === 'team'
      ? 'project'
      : scope === 'project'
        ? 'agent'
        : null;

  return (
    <div className="k-page">
      <PageHeader
        eyebrow="Knowledge governance"
        title="Brain"
        description="Versioned knowledge with explicit ownership. Private Owner entries can be promoted one level at a time into Team, Project and Agent context."
        actions={
          canContributeScope ? (
            <button type="button" className="k-button k-button--primary" onClick={() => setCreating((value) => !value)}>
              {creating ? 'Close editor' : 'New entry'}
            </button>
          ) : undefined
        }
      />

      <section className="k-brain-scopes" aria-label="Brain scope">
        {SCOPE_OPTIONS.map((item) => (
          <button
            key={item.value}
            type="button"
            className={`k-brain-scope${scope === item.value ? ' is-active' : ''}`}
            aria-pressed={scope === item.value}
            disabled={item.value === 'owner' && session?.role !== 'owner'}
            onClick={() => changeScope(item.value)}
          >
            <strong>{item.label}</strong>
            <span>{item.description}</span>
          </button>
        ))}
      </section>

      {scope !== 'owner' && (
        <Panel className="k-brain-context">
          <div className="k-brain-context__selectors">
            <label className="k-field">
              <span className="k-field__label">Project</span>
              <select className="k-input" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                <option value="">Select project</option>
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>
            {scope === 'team' && (
              <div className="k-brain-context__meta">
                <span>Team roster</span>
                <strong>{team ? `Version ${team.team.current_version}` : contextLoading ? 'Loading…' : 'Not available'}</strong>
              </div>
            )}
            {scope === 'agent' && (
              <label className="k-field">
                <span className="k-field__label">Registered agent</span>
                <select className="k-input" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
                  <option value="">Select agent</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name} · {agent.runtime}{agent.model ? ` · ${agent.model}` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {scope === 'project' && selectedProject && (
              <div className="k-brain-context__meta">
                <span>Current project</span>
                <strong>{selectedProject.name}</strong>
              </div>
            )}
          </div>
        </Panel>
      )}

      <div className="k-brain-toolbar">
        <label className="k-field k-brain-search">
          <span className="k-field__label">Search</span>
          <input className="k-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search title, content or tags" />
        </label>
        <label className="k-field k-brain-status">
          <span className="k-field__label">Status</span>
          <select className="k-input" value={status} onChange={(event) => setStatus(event.target.value as BrainEntryStatus | 'all')}>
            {STATUS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <div className="k-brain-count">{entries.length} entries</div>
      </div>

      {error && <ErrorNotice message={error} />}
      {notice && <p className="k-note" role="status">{notice}</p>}

      {creating && (
        <Panel className="k-brain-editor">
          <form className="k-form" onSubmit={(event) => void createEntry(event)}>
            <div className="k-brain-editor__top">
              <h2 className="k-section-title">New {scopeName(scope)} entry</h2>
              <span className="k-badge">{scope === 'owner' ? 'Private' : 'Shared at this scope'}</span>
            </div>
            <label className="k-field">
              <span className="k-field__label">Kind</span>
              <select className="k-input" value={kind} onChange={(event) => setKind(event.target.value as BrainEntryKind)}>
                {KIND_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="k-field">
              <span className="k-field__label">Title</span>
              <input className="k-input" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} required />
            </label>
            <label className="k-field">
              <span className="k-field__label">Content</span>
              <textarea className="k-textarea" value={content} onChange={(event) => setContent(event.target.value)} rows={6} maxLength={100000} required />
            </label>
            <label className="k-field">
              <span className="k-field__label">Tags</span>
              <input className="k-input" value={tagsText} onChange={(event) => setTagsText(event.target.value)} placeholder="architecture, security, release" />
              <span className="k-field__hint">Separate tags with commas. New entries start as drafts.</span>
            </label>
            <div className="k-inline-form__actions">
              <button type="button" className="k-button k-button--ghost" onClick={() => setCreating(false)}>Cancel</button>
              <button type="submit" className="k-button k-button--primary" disabled={saving || !contextReady}>
                {saving ? 'Saving…' : 'Save draft'}
              </button>
            </div>
          </form>
        </Panel>
      )}

      {loading || contextLoading ? (
        <LoadingLine label={contextLoading ? 'Loading scope context' : 'Loading Brain entries'} />
      ) : !contextReady ? (
        <EmptyState title="Scope unavailable" description="Select a project and, where required, a team or registered agent." />
      ) : entries.length === 0 ? (
        <EmptyState
          title="No entries in this scope"
          description={scope === 'owner' ? 'Your private Brain starts empty. Create a draft and keep it personal, or promote it to a team when approved.' : 'No knowledge entries have been saved at this level yet.'}
          action={canContributeScope ? <button type="button" className="k-button k-button--primary" onClick={() => setCreating(true)}>Create first entry</button> : undefined}
        />
      ) : (
        <div className="k-brain-list">
          {entries.map((entry) => (
            <Panel key={entry.id} className="k-brain-entry">
              <div className="k-brain-entry__head">
                <div>
                  <div className="k-brain-entry__meta">
                    <span className="k-badge">{entry.kind}</span>
                    <StatusPill status={entry.status} />
                    <span className="k-brain-version">v{entry.version}</span>
                  </div>
                  <h2>{entry.title}</h2>
                </div>
                <time dateTime={entry.updated_at}>{formatDate(entry.updated_at)}</time>
              </div>
              <p className="k-brain-entry__content">{entry.content}</p>
              {entry.tags.length > 0 && (
                <div className="k-brain-tags">{entry.tags.map((tag) => <span className="k-brain-tag" key={tag}>{tag}</span>)}</div>
              )}
              {entry.source_entry_id && <p className="k-brain-source">Promoted from entry <code>{entry.source_entry_id}</code></p>}
              <div className="k-brain-entry__actions">
                {canManage && entry.status === 'draft' && (
                  <button type="button" className="k-button k-button--ghost" onClick={() => void activateEntry(entry)}>Activate</button>
                )}
                {(canManage || (canContribute && entry.status === 'draft' && entry.created_by === session?.user.id))
                  && entry.status !== 'archived' && (
                  <>
                    <button
                      type="button"
                      className="k-button k-button--ghost"
                      onClick={() => editingEntryId === entry.id ? cancelEdit() : beginEdit(entry)}
                    >
                      {editingEntryId === entry.id ? 'Close editor' : 'Edit'}
                    </button>
                    <button type="button" className="k-button k-button--ghost" onClick={() => void archiveEntry(entry)}>Archive</button>
                  </>
                )}
                {canManage && nextScope && entry.status === 'active' && (
                  <button type="button" className="k-button k-button--primary" disabled={!contextReady} onClick={() => void promoteEntry(entry)}>
                    Promote to {scopeName(nextScope)}
                  </button>
                )}
                <button type="button" className="k-button k-button--ghost" onClick={() => void toggleVersions(entry)}>
                  {expandedVersions[entry.id] ? 'Hide history' : 'Version history'}
                </button>
              </div>
              {editingEntryId === entry.id && (
                <Panel className="k-brain-entry__editor">
                  <form className="k-form" onSubmit={(event) => void saveEntryEdit(event, entry.id)}>
                    <h3 className="k-section-title">Edit Brain entry</h3>
                    <label className="k-field">
                      <span className="k-field__label">Title</span>
                      <input className="k-input" value={editTitle} onChange={(event) => setEditTitle(event.target.value)} maxLength={200} required />
                    </label>
                    <label className="k-field">
                      <span className="k-field__label">Content</span>
                      <textarea className="k-textarea" value={editContent} onChange={(event) => setEditContent(event.target.value)} rows={6} maxLength={100000} required />
                    </label>
                    <label className="k-field">
                      <span className="k-field__label">Tags</span>
                      <input className="k-input" value={editTagsText} onChange={(event) => setEditTagsText(event.target.value)} placeholder="architecture, security, release" />
                    </label>
                    <div className="k-inline-form__actions">
                      <button type="button" className="k-button k-button--ghost" disabled={saving} onClick={cancelEdit}>Cancel</button>
                      <button type="submit" className="k-button k-button--primary" disabled={saving}>
                        {saving ? 'Saving…' : 'Save new version'}
                      </button>
                    </div>
                  </form>
                </Panel>
              )}
              {expandedVersions[entry.id] && (
                <div className="k-brain-history">
                  {(versions[entry.id] ?? []).length === 0 ? (
                    <span>Loading history or no recorded versions.</span>
                  ) : (
                    versions[entry.id].map((version) => (
                      <article key={version.version} className="k-brain-history__item">
                        <div><strong>v{version.version}</strong><StatusPill status={version.status} /></div>
                        <strong>{version.title}</strong>
                        <p>{version.content}</p>
                        <time dateTime={version.created_at}>{formatDate(version.created_at)}</time>
                      </article>
                    ))
                  )}
                </div>
              )}
            </Panel>
          ))}
        </div>
      )}
    </div>
  );
}
