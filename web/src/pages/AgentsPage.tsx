import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AgentSessionDetail, AgentSessionRecord, DiscoveryReport, HerdrAgentSession } from '../api/types';
import { PageHeader, Panel, formatRelative } from '../components/ui';

export function AgentsPage() {
  const [discovery, setDiscovery] = useState<DiscoveryReport | null>(null);
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [herdr, setHerdr] = useState<HerdrAgentSession[]>([]);
  const [selected, setSelected] = useState<AgentSessionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [report, sessionList, herdrList] = await Promise.all([
        api.discoverAgents(),
        api.listAgentSessions(),
        api.listHerdrSessions(),
      ]);
      setDiscovery(report);
      setSessions(sessionList);
      setHerdr(herdrList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load agent runtime');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function openSession(sessionId: string) {
    try {
      const detail = await api.getAgentSession(sessionId);
      setSelected(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load session detail');
    }
  }

  async function handleKillSwitch() {
    try {
      await api.killSwitchSessions();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kill switch failed');
    }
  }

  return (
    <div className="k-page">
      <PageHeader
        eyebrow="Runtime"
        title="Agents"
        description="Discovered CLI executables, verified capabilities, and active runtime sessions."
      />

      {error && (
        <Panel>
          <p role="alert" className="k-description">
            {error}
          </p>
        </Panel>
      )}

      <Panel>
        <div className="k-toolbar">
          <div>
            <h2>Discovered CLIs</h2>
            {discovery && (
              <p className="k-description">
                {discovery.summary.executables_found} executables discovered ·{' '}
                {discovery.summary.verified_integrations} verified integrations ·{' '}
                {discovery.summary.generic_adapters} generic adapters
              </p>
            )}
          </div>
          <button type="button" className="k-button" onClick={() => void load()} disabled={loading}>
            {loading ? 'Scanning…' : 'Rescan'}
          </button>
        </div>

        {discovery && discovery.agents.length === 0 && (
          <p className="k-description">No supported agent CLIs detected in PATH.</p>
        )}

        {discovery && discovery.agents.length > 0 && (
          <div className="k-list">
            {discovery.agents.map((agent) => (
              <div key={agent.id} className="k-list__row">
                <div>
                  <strong>{agent.display_name}</strong>{' '}
                  <span className="k-badge">{agent.adapter_tier}</span>{' '}
                  <span className="k-badge">{agent.status}</span>{' '}
                  <span className="k-badge">resume: {agent.capabilities.resume}</span>
                  <div className="k-description">
                    {agent.executable_path} {agent.version ? `· ${agent.version}` : ''}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel>
        <div className="k-toolbar">
          <div>
            <h2>Live Herdr agents</h2>
            <p className="k-description">Panes recorded by the Herdr session hook, with project and heartbeat.</p>
          </div>
          <span className="k-badge">{herdr.length}</span>
        </div>
        {herdr.length === 0 ? (
          <p className="k-description">No Herdr sessions recorded yet.</p>
        ) : (
          <div className="k-list">
            {herdr.map((session) => (
              <div key={session.id} className="k-list__row">
                <div>
                  <strong>{session.name}</strong> <span className="k-badge">{session.state}</span>
                  <div className="k-description">
                    {session.projectId ? `Project ${session.projectId}` : 'Unassigned'} · {session.cliId}
                    {session.model ? ` · ${session.model}` : ''} ·{' '}
                    {session.lastHeartbeatAt ? `heartbeat ${formatRelative(session.lastHeartbeatAt)}` : 'no heartbeat'}
                  </div>
                </div>
                <span className="k-description">{session.paneId}</span>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel>
        <div className="k-toolbar">
          <h2>Runtime Sessions</h2>
          <button type="button" className="k-button" onClick={() => void handleKillSwitch()}>
            Kill Switch
          </button>
        </div>
        {sessions.length === 0 ? (
          <p className="k-description">No agent sessions recorded yet.</p>
        ) : (
          <div className="k-list">
            {sessions.map((session) => (
              <div key={session.id} className="k-list__row">
                <div>
                  <strong>
                    {session.runtime} ({session.program})
                  </strong>{' '}
                  <span className="k-badge">{session.status}</span>
                  <div className="k-description">
                    PID: {session.pid ?? 'n/a'} · Exit: {session.exit_code ?? 'running'}
                  </div>
                </div>
                <button
                  type="button"
                  className="k-button"
                  onClick={() => void openSession(session.id)}
                >
                  Inspect
                </button>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {selected && (
        <Panel>
          <div className="k-toolbar">
            <h2>Session Output ({selected.session.runtime})</h2>
            {selected.session.status === 'running' && (
              <button
                type="button"
                className="k-button"
                onClick={() => void api.terminateAgentSession(selected.session.id).then(load)}
              >
                Terminate
              </button>
            )}
          </div>
          <pre className="k-code">{selected.output_history || '(no output captured)'}</pre>
        </Panel>
      )}
    </div>
  );
}
