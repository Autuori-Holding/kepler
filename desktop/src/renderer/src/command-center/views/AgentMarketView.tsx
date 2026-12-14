// The agents part of the Market: install, remove, or write your own. Teams are picked from what is installed.
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react';
import type { CatalogAgent, CatalogEntry } from '../../../../shared/agentCatalog';
import type { TeamAssignableAgent } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import { agentSlug, installedAgents, readCopy } from '../loadout';
import './agentMarket.css';

interface Props {
  focusedProjectId?: string;
  onToast: (message: string) => void;
}

const SHOWN = 120;

interface Row {
  key: string;
  name: string;
  description: string;
  meta: string;
  /** Set when installed. */
  agent?: TeamAssignableAgent;
  catalogId?: string;
}

export function AgentMarketView({ focusedProjectId, onToast }: Props): ReactElement {
  const [catalog, setCatalog] = useState<CatalogEntry[] | null>(null);
  const [agents, setAgents] = useState<TeamAssignableAgent[]>([]);
  const [suggested, setSuggested] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [division, setDivision] = useState('');
  const [onlyInstalled, setOnlyInstalled] = useState(false);
  const [preview, setPreview] = useState<CatalogAgent | null>(null);
  const [busy, setBusy] = useState('');
  const [draft, setDraft] = useState<{ name: string; instructions: string } | null>(null);
  const [removing, setRemoving] = useState<TeamAssignableAgent | null>(null);

  const reload = useCallback(async (): Promise<void> => setAgents((await api.getOrganisationAgents()).agents), []);

  useEffect(() => {
    Promise.all([api.getAgentCatalog().then((view) => setCatalog(view.agents)), reload()]).catch((err: unknown) =>
      setError(err instanceof Error ? err.message : 'Could not read the Market'),
    );
  }, [reload]);

  useEffect(() => {
    setSuggested([]);
    if (!focusedProjectId) return;
    let live = true;
    // Only a hint: a project without files has none.
    api
      .getTeamSuggestion(focusedProjectId)
      .then((view) => live && setSuggested([...view.workers, ...(view.reviewer ? [view.reviewer] : [])].map((item) => item.id)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [focusedProjectId]);

  const rows = useMemo((): Row[] => {
    const installed = installedAgents(agents).filter((agent) => agent.slug !== 'orchestrator');
    const bySlug = new Map(installed.map((agent) => [agent.slug ?? agent.id, agent]));
    const listed = new Set((catalog ?? []).map((entry) => entry.id));
    const own = installed
      .filter((agent) => !listed.has(agent.slug ?? ''))
      .map((agent): Row => ({ key: agent.id, name: agent.name, description: agent.system_prompt?.split('\n')[0] || 'Built in', meta: agent.slug?.startsWith('catalog-my-') ? 'Yours' : 'Built in', agent }));
    const fromCatalog = (catalog ?? []).map((entry): Row => ({
      key: entry.id,
      name: entry.name,
      description: entry.description,
      meta: `${suggested.includes(entry.id) ? 'Suggested for this project · ' : ''}${entry.source} · ${entry.division}`,
      agent: bySlug.get(entry.id),
      catalogId: entry.id,
    }));
    // Installed first, then what fits the project, then the rest by name.
    const weight = (row: Row): number => (row.agent ? 0 : row.catalogId && suggested.includes(row.catalogId) ? 1 : 2);
    return [...own, ...fromCatalog].sort((a, b) => weight(a) - weight(b) || a.name.localeCompare(b.name));
  }, [agents, catalog, suggested]);

  const divisions = useMemo(() => [...new Set((catalog ?? []).map((entry) => entry.division))].sort(), [catalog]);
  const needle = query.trim().toLowerCase();
  const shown = rows.filter(
    (row) => (!onlyInstalled || row.agent) && (!division || row.meta.endsWith(`· ${division}`)) && (!needle || `${row.name} ${row.description}`.toLowerCase().includes(needle)),
  );
  const count = rows.filter((row) => row.agent).length;

  async function run(key: string, work: () => Promise<unknown>, done: string): Promise<void> {
    setBusy(key);
    try {
      await work();
      await reload();
      onToast(done);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'That did not work');
    } finally {
      setBusy('');
    }
  }

  const install = (row: Row): Promise<void> =>
    run(
      row.key,
      async () => {
        const { agent } = await api.getCatalogAgent(row.catalogId!);
        await api.installAgent({ name: agent.name, slug: agent.id, instructions: agent.instructions });
      },
      `${row.name} installed. You can add it to a project team.`,
    );

  const remove = (agent: TeamAssignableAgent): Promise<void> => {
    setRemoving(null);
    return run(
      agent.id,
      async () => {
        for (const copy of agents.filter((a) => readCopy(a)?.base === agent.id)) await api.removeAgent(copy.id);
        await api.removeAgent(agent.id);
      },
      `${agent.name} removed.`,
    );
  };

  function create(event: FormEvent): void {
    event.preventDefault();
    if (!draft || draft.name.trim().length < 2 || !draft.instructions.trim()) return;
    const { name, instructions } = draft;
    void run('new', () => api.installAgent({ name: name.trim(), slug: agentSlug(name), instructions }), `${name.trim()} created.`).then(() => setDraft(null));
  }

  const open = (row: Row): void => {
    if (!row.catalogId) {
      setPreview({ id: row.key, name: row.name, description: '', source: row.meta, division: '', size: 0, instructions: row.agent?.system_prompt || 'Its instructions are built into Kepler.' } as CatalogAgent);
      return;
    }
    api
      .getCatalogAgent(row.catalogId)
      .then((view) => setPreview(view.agent))
      .catch((err: unknown) => onToast(err instanceof Error ? err.message : 'Could not read the agent'));
  };

  if (error) return <p className="kp-market-state" role="alert">{error}</p>;
  if (!catalog) return <p className="kp-market-state" role="status">Reading the Market…</p>;

  return (
    <div className="kp-agent-market">
      <header>
        <input type="search" placeholder={`Search ${rows.length} agents`} aria-label="Search agents" value={query} onChange={(event) => setQuery(event.target.value)} />
        <select aria-label="Area" value={division} onChange={(event) => setDivision(event.target.value)}>
          <option value="">All areas</option>
          {divisions.map((item) => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
        <button type="button" className="cc-btn" aria-pressed={onlyInstalled} onClick={() => setOnlyInstalled((v) => !v)}>
          Installed ({count})
        </button>
        <button type="button" className="kp-gold-cta" onClick={() => setDraft(draft ? null : { name: '', instructions: '' })}>
          Create agent
        </button>
      </header>

      {draft && (
        <form className="kp-market-create" onSubmit={create} aria-label="Create agent">
          <label>
            Name
            <input autoFocus value={draft.name} maxLength={80} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </label>
          <label>
            Instructions
            <textarea rows={5} value={draft.instructions} maxLength={30000} placeholder="What this agent does and how it works." onChange={(event) => setDraft({ ...draft, instructions: event.target.value })} />
          </label>
          <div>
            <button type="button" className="cc-btn" onClick={() => setDraft(null)}>Cancel</button>
            <button type="submit" className="kp-gold-cta" disabled={busy === 'new' || draft.name.trim().length < 2 || !draft.instructions.trim()}>Create</button>
          </div>
        </form>
      )}

      {removing && (
        <div className="kp-market-create" role="alertdialog" aria-label={`Remove ${removing.name}`}>
          <p>Remove {removing.name}? It leaves every team it is on.</p>
          <div>
            <button type="button" className="cc-btn" onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="kp-gold-cta" onClick={() => void remove(removing)}>Remove</button>
          </div>
        </div>
      )}

      <div className="kp-market-body">
        <ul className="kp-market-list">
          {shown.slice(0, SHOWN).map((row) => (
            <li key={row.key} className={row.agent ? 'is-chosen' : ''}>
              <button type="button" onClick={() => open(row)}>
                <strong>{row.name}</strong>
                <span>{row.description}</span>
                <em>{row.meta}</em>
              </button>
              {row.agent ? (
                <button type="button" className="cc-btn cc-btn-sm kp-market-action" disabled={busy !== ''} onClick={() => setRemoving(row.agent!)} aria-label={`Remove ${row.name}`}>
                  Installed ✓
                </button>
              ) : (
                <button type="button" className="kp-ws-primary kp-market-action" disabled={busy !== ''} onClick={() => void install(row)} aria-label={`Install ${row.name}`}>
                  {busy === row.key ? 'Installing…' : 'Install'}
                </button>
              )}
            </li>
          ))}
          {shown.length === 0 && <li className="kp-market-state">No agent matches.</li>}
          {shown.length > SHOWN && <li className="kp-market-state">{shown.length - SHOWN} more: narrow the search to see them.</li>}
        </ul>
        <article className="kp-market-preview" aria-label="Agent instructions">
          {preview ? (
            <>
              <h3>{preview.name}</h3>
              <p>{preview.source} {preview.division}</p>
              <pre>{preview.instructions}</pre>
            </>
          ) : (
            <p>Select an agent to read the instructions it would receive.</p>
          )}
        </article>
      </div>
    </div>
  );
}
