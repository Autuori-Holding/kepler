import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Check, X } from 'lucide-react';
import type { EngineeringVertical, Project, TeamAssignableAgent, TeamView } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import { teamMembers, type TeamChoice } from '../teamChoice';
import { AgentFace } from './AgentFace';

interface TeamDialogProps {
  /** Null to create a project together with its team. */
  project: Project | null;
  verticals: EngineeringVertical[];
  onClose: () => void;
  onSaved: (projectId: string) => void;
}

const LEAD = 'Orchestrator';

/** Name the project, tick the agents, done. The same screen changes a team later. */
export function TeamDialog({ project, verticals, onClose, onSaved }: TeamDialogProps): ReactElement {
  const [agents, setAgents] = useState<TeamAssignableAgent[] | null>(null);
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [choice, setChoice] = useState<TeamChoice>({ leadId: '', workerIds: [], reviewerId: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Project | null>(null);

  useEffect(() => {
    let current = true;
    const load = async (): Promise<void> => {
      const team: TeamView | null = project ? await api.getProjectTeam(project.id) : null;
      const all = (await api.getOrganisationAgents()).agents.filter((a) => a.enabled);
      if (!current) return;
      setAgents(all);
      const of = (role: string): string[] => team?.members.filter((m) => m.role === role).map((m) => m.agent_id) ?? [];
      setChoice({
        leadId: of('coordinator')[0] ?? all.find((a) => a.name === LEAD)?.id ?? all[0]?.id ?? '',
        workerIds: of('worker'),
        reviewerId: of('reviewer')[0] ?? '',
      });
    };
    load().catch((err: unknown) => current && setError(err instanceof Error ? err.message : 'Could not read the agents'));
    return () => {
      current = false;
    };
  }, [project]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggle = (id: string): void =>
    setChoice((c) => ({
      ...c,
      workerIds: c.workerIds.includes(id) ? c.workerIds.filter((w) => w !== id) : [...c.workerIds, id],
      reviewerId: c.reviewerId === id ? '' : c.reviewerId,
    }));

  const target = project ?? created;
  const workers = choice.workerIds.filter((id) => id !== choice.leadId && id !== choice.reviewerId);
  const ready = Boolean(agents && choice.leadId && workers.length > 0 && (project || name.trim().length >= 2));

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!ready || busy || !agents) return;
    setBusy(true);
    setError('');
    try {
      let saved = target;
      if (!saved) {
        saved = (await api.createProject({ name: name.trim(), environment: 'development' })).project;
        setCreated(saved);
      }
      // Reading the team once is what creates the project on the control plane.
      await api.getProjectTeam(saved.id);
      await api.updateProjectTeam(saved.id, { members: teamMembers(choice, agents, verticals), note: 'Chosen in Kepler' });
      const source = folder.trim();
      if (/^(https:\/\/|git@)/.test(source)) await api.cloneGitHubWorkspace(source, saved.id);
      else if (source) await api.attachLocalRepository({ projectId: saved.id, localPath: source });
      onSaved(saved.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the team');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="kp-team-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <form className="kp-team-dialog" role="dialog" aria-modal="true" aria-labelledby="kp-team-title" onSubmit={(event) => void save(event)}>
        <header>
          <h2 id="kp-team-title">{project ? `Team of ${project.name}` : 'New project team'}</h2>
          <button type="button" aria-label="Close" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        {!project && (
          <div className="kp-team-fields">
            <label>
              Project name
              <input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="storefront" />
            </label>
            <label>
              Folder or GitHub address (optional)
              <input value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="/home/you/Projects/storefront" />
            </label>
          </div>
        )}

        <p className="kp-team-hint">Tick who works on it. {agents?.find((a) => a.id === choice.leadId)?.name ?? LEAD} leads.</p>

        <div className="kp-team-agents">
          {agents?.filter((a) => a.id !== choice.leadId).map((agent) => {
            const vertical = verticals.find((v) => v.name === agent.name);
            const on = choice.workerIds.includes(agent.id);
            return (
              <button key={agent.id} type="button" aria-pressed={on} onClick={() => toggle(agent.id)}>
                <AgentFace id={vertical?.id ?? agent.id} name={agent.name} size={34} />
                <span>
                  <strong>{agent.name}</strong>
                  <small>{vertical?.mission ?? agent.runtime}</small>
                </span>
                {on && <Check size={16} aria-hidden="true" />}
              </button>
            );
          })}
          {!agents && !error && <p role="status">Reading the agents…</p>}
        </div>

        {error && <p className="kp-team-error" role="alert">{error}</p>}

        <footer>
          <label>
            Reviewer
            <select value={choice.reviewerId} onChange={(event) => setChoice((c) => ({ ...c, reviewerId: event.target.value }))}>
              <option value="">None</option>
              {agents?.filter((a) => choice.workerIds.includes(a.id)).map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
          </label>
          <span>{workers.length} {workers.length === 1 ? 'worker' : 'workers'}</span>
          <button type="submit" className="kp-ws-primary" disabled={!ready || busy}>
            {busy ? 'Saving…' : project ? 'Save team' : 'Create team'}
          </button>
        </footer>
      </form>
    </div>
  );
}
