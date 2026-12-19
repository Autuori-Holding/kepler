// The agents of the Market: what is on this machine to install, and what the organisation already has.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CatalogEntry } from '../../../shared/agentCatalog';
import type { TeamAssignableAgent } from '../../../shared/commandCenter';
import { api } from './apiClient';
import { agentSlug, installedAgents, readCopy } from './loadout';

/** The 12 specialists Kepler seeds in every organisation. The server recreates them, so they can be turned off but not deleted. */
export const isBuiltInSpecialist = (agent?: { slug?: string | null }): boolean => /^v\d\d-/.test(agent?.slug ?? '');

export interface AgentListing {
  key: string;
  name: string;
  description: string;
  /** Set when installed. */
  agent?: TeamAssignableAgent;
  catalogId?: string;
}

export function useAgentStore(onToast: (message: string) => void) {
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [agents, setAgents] = useState<TeamAssignableAgent[]>([]);
  const [busy, setBusy] = useState('');

  const reload = useCallback(async (): Promise<void> => setAgents((await api.getOrganisationAgents()).agents), []);

  useEffect(() => {
    // Either list can be read without the other: a server with no control plane still shows the catalog.
    api.getAgentCatalog().then((view) => setCatalog(view.agents)).catch(() => undefined);
    reload().catch(() => undefined);
  }, [reload]);

  const rows = useMemo((): AgentListing[] => {
    const mine = installedAgents(agents).filter((agent) => agent.slug !== 'orchestrator');
    const bySlug = new Map(mine.map((agent) => [agent.slug ?? agent.id, agent]));
    const listed = new Set(catalog.map((entry) => entry.id));
    const own = mine
      .filter((agent) => !listed.has(agent.slug ?? ''))
      .map((agent): AgentListing => ({ key: agent.id, name: agent.name, description: agent.system_prompt?.split('\n')[0] || 'Built into Kepler', agent }));
    const fromCatalog = catalog.map((entry): AgentListing => ({ key: entry.id, name: entry.name, description: entry.description, agent: bySlug.get(entry.id), catalogId: entry.id }));
    return [...own, ...fromCatalog].sort((a, b) => a.name.localeCompare(b.name));
  }, [agents, catalog]);

  async function run(key: string, work: () => Promise<unknown>, done: string): Promise<boolean> {
    setBusy(key);
    try {
      await work();
      await reload();
      onToast(done);
      return true;
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'That did not work');
      return false;
    } finally {
      setBusy('');
    }
  }

  return {
    rows,
    busy,
    install: (row: AgentListing) =>
      run(
        row.key,
        async () => {
          const { agent } = await api.getCatalogAgent(row.catalogId!);
          await api.installAgent({ name: agent.name, slug: agent.id, instructions: agent.instructions });
        },
        `${row.name} installed`,
      ),
    /** The copies made for projects leave with the agent they were made from. */
    remove: (agent: TeamAssignableAgent) =>
      run(
        agent.id,
        async () => {
          for (const copy of agents.filter((a) => readCopy(a)?.base === agent.id)) await api.removeAgent(copy.id);
          await api.removeAgent(agent.id);
        },
        `${agent.name} removed`,
      ),
    /** A turned-off specialist stays listed here and leaves the team picker of every new project. */
    setEnabled: (agent: TeamAssignableAgent, enabled: boolean) =>
      run(agent.id, () => api.updateAgent(agent.id, { enabled }), `${agent.name} turned ${enabled ? 'on' : 'off'}`),
    create: (name: string, instructions: string) =>
      run('new', () => api.installAgent({ name: name.trim(), slug: agentSlug(name), instructions }), `${name.trim()} created`),
    instructions: async (row: AgentListing): Promise<string> =>
      row.catalogId ? (await api.getCatalogAgent(row.catalogId)).agent.instructions : row.agent?.system_prompt || 'Its instructions are built into Kepler.',
  };
}
