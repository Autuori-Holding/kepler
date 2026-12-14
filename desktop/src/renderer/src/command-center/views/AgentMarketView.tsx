// Pick the agents of a project from the catalog on this machine, with a proposal read from its files.
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { CatalogAgent, CatalogEntry, TeamSuggestion } from '../../../../shared/agentCatalog';
import type { Project } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import './agentMarket.css';

interface Props {
  projects: Project[];
  focusedProjectId?: string;
  onToast: (message: string) => void;
}

/** Four characters are about one token: enough to compare agents, not to bill. */
const tokens = (size: number): string => `about ${Math.max(1, Math.round(size / 400) / 10)}k tokens per order`;
const reviews = (id: string): boolean => /review/.test(id);

export function AgentMarketView({ projects, focusedProjectId, onToast }: Props): ReactElement {
  const [projectId, setProjectId] = useState(focusedProjectId || projects[0]?.id || '');
  const [agents, setAgents] = useState<CatalogEntry[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('');
  const [division, setDivision] = useState('');
  const [workers, setWorkers] = useState<string[]>([]);
  const [reviewer, setReviewer] = useState('');
  const [reasons, setReasons] = useState<TeamSuggestion[]>([]);
  const [filesRead, setFilesRead] = useState<number | null>(null);
  const [preview, setPreview] = useState<CatalogAgent | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (focusedProjectId) setProjectId(focusedProjectId);
  }, [focusedProjectId]);

  useEffect(() => {
    api
      .getAgentCatalog()
      .then((view) => setAgents(view.agents))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not read the catalog'));
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    setWorkers([]);
    setReviewer('');
    setReasons([]);
    setFilesRead(null);
    api
      .getTeamSuggestion(projectId)
      .then((view) => {
        if (!live) return;
        setWorkers(view.workers.map((item) => item.id));
        setReviewer(view.reviewer?.id ?? '');
        setReasons([...view.workers, ...(view.reviewer ? [view.reviewer] : [])]);
        setFilesRead(view.filesRead);
      })
      .catch(() => {
        // Without a proposal the person still chooses by hand.
        if (live) setFilesRead(0);
      });
    return () => {
      live = false;
    };
  }, [projectId]);

  const byId = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent])), [agents]);
  const sources = useMemo(() => [...new Set((agents ?? []).map((agent) => agent.source))], [agents]);
  const divisions = useMemo(() => [...new Set((agents ?? []).filter((agent) => !source || agent.source === source).map((agent) => agent.division))].sort(), [agents, source]);
  const needle = query.trim().toLowerCase();
  const shown = (agents ?? []).filter(
    (agent) => (!source || agent.source === source) && (!division || agent.division === division) && (!needle || `${agent.name} ${agent.description}`.toLowerCase().includes(needle)),
  );
  const project = projects.find((item) => item.id === projectId);
  const chosen = [...workers, ...(reviewer ? [reviewer] : [])];

  const toggle = (id: string) => {
    if (chosen.includes(id)) {
      setWorkers(workers.filter((item) => item !== id));
      if (reviewer === id) setReviewer('');
    } else if (reviews(id) && !reviewer) setReviewer(id);
    else setWorkers([...workers, id]);
  };

  const open = (id: string) => {
    api
      .getCatalogAgent(id)
      .then((view) => setPreview(view.agent))
      .catch((err: unknown) => onToast(err instanceof Error ? err.message : 'Could not read the agent'));
  };

  async function apply(): Promise<void> {
    dialog.current?.close();
    setBusy(true);
    try {
      await api.buildTeamFromCatalog(projectId, { workers, reviewer: reviewer || undefined });
      onToast(`${project?.name ?? 'The project'} now has a team of ${chosen.length + 1}.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save the team');
    } finally {
      setBusy(false);
    }
  }

  if (error) return <p className="kp-market-state" role="alert">{error}</p>;
  if (!agents) return <p className="kp-market-state" role="status">Reading the agent catalog…</p>;

  return (
    <div className="kp-agent-market">
      <header>
        <label>
          <span>Team for</span>
          <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <input type="search" placeholder={`Search ${agents.length} agents`} aria-label="Search agents" value={query} onChange={(event) => setQuery(event.target.value)} />
        <select aria-label="Source" value={source} onChange={(event) => { setSource(event.target.value); setDivision(''); }}>
          <option value="">All sources</option>
          {sources.map((item) => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
        <select aria-label="Area" value={division} onChange={(event) => setDivision(event.target.value)}>
          <option value="">All areas</option>
          {divisions.map((item) => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
      </header>

      <section className="kp-market-team" aria-label="Chosen team">
        <p>
          {filesRead === null
            ? 'Reading the project files…'
            : reasons.length > 0
              ? `Proposed from ${filesRead} files of the project. Change it as you like.`
              : filesRead > 0
                ? 'No proposal from these files. Choose the agents yourself.'
                : 'No repository attached to this project, so there is no proposal. Choose the agents yourself.'}
        </p>
        <ul>
          {chosen.map((id) => (
            <li key={id}>
              <button type="button" onClick={() => toggle(id)} title="Remove from the team">
                <strong>{byId.get(id)?.name ?? id}</strong>
                <span>{id === reviewer ? 'reviewer' : 'worker'}{reasons.find((item) => item.id === id) ? `, ${reasons.find((item) => item.id === id)!.reason}` : ''}</span>
                <em aria-hidden="true">×</em>
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="kp-gold-cta" disabled={busy || workers.length === 0 || !projectId} onClick={() => dialog.current?.showModal()}>
          {busy ? 'Saving…' : `Use these ${chosen.length} as the team`}
        </button>
      </section>

      <div className="kp-market-body">
        <ul className="kp-market-list">
          {shown.slice(0, 120).map((agent) => (
            <li key={agent.id} className={chosen.includes(agent.id) ? 'is-chosen' : ''}>
              <input type="checkbox" checked={chosen.includes(agent.id)} onChange={() => toggle(agent.id)} aria-label={`Add ${agent.name} to the team`} />
              <button type="button" onClick={() => open(agent.id)}>
                <strong>{agent.name}</strong>
                <span>{agent.description}</span>
                <em>{agent.source} · {agent.division} · {tokens(agent.size)}</em>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="kp-market-state">No agent matches.</li>}
          {shown.length > 120 && <li className="kp-market-state">{shown.length - 120} more: narrow the search to see them.</li>}
        </ul>
        <article className="kp-market-preview" aria-label="Agent instructions">
          {preview ? (
            <>
              <h3>{preview.name}</h3>
              <p>{preview.source} · {preview.division} · {tokens(preview.size)}</p>
              <pre>{preview.instructions}</pre>
            </>
          ) : (
            <p>Select an agent to read the instructions it would receive.</p>
          )}
        </article>
      </div>

      <dialog ref={dialog} className="kp-install" aria-labelledby="kp-team-title">
        <h2 id="kp-team-title">New team for {project?.name}?</h2>
        <p>
          The coordinator stays. {workers.length} worker{workers.length === 1 ? '' : 's'}{reviewer ? ' and one reviewer' : ''} replace the current members. The team in use now stays in the history.
        </p>
        <p>Their instructions are sent to the model with every order. Read the ones you did not write.</p>
        <footer>
          <button type="button" className="cc-btn" onClick={() => dialog.current?.close()}>Cancel</button>
          <button type="button" className="kp-gold-cta" onClick={() => void apply()}>Change the team</button>
        </footer>
      </dialog>
    </div>
  );
}
