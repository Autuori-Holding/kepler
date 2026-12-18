import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { CuratedMcpItem, McpConnector } from '../api/types';
import { EmptyState, ErrorNotice, LoadingLine, PageHeader, Panel, formatRelative } from '../components/ui';

function connectorState(server: McpConnector): { label: string; tone: string } {
  if (!server.enabled) return { label: 'Disabled', tone: 'muted' };
  if (server.lastError) return { label: 'Needs attention', tone: 'danger' };
  if (server.secretEnvVar && !server.hasSecret) return { label: 'Needs token', tone: 'warn' };
  if (server.status === 'connected') return { label: 'Connected', tone: 'ok' };
  if (server.status === 'error') return { label: 'Error', tone: 'danger' };
  if (server.status === 'configured') return { label: 'Configured', tone: 'warn' };
  return { label: 'Not checked', tone: 'muted' };
}

export function ConnectorsPage() {
  const [servers, setServers] = useState<McpConnector[]>([]);
  const [catalog, setCatalog] = useState<CuratedMcpItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customSecret, setCustomSecret] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api.listConnectors();
      setServers(result.servers);
      setCatalog(result.curatedCatalog);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load connectors');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const installedBySlug = useMemo(
    () => new Map(servers.map((server) => [server.slug, server])),
    [servers],
  );
  const filteredServers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter((server) =>
      `${server.name} ${server.description} ${server.slug} ${server.category}`.toLowerCase().includes(q),
    );
  }, [servers, query]);
  const availableCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((item) => {
      if (installedBySlug.has(item.slug)) return false;
      if (!q) return true;
      return `${item.name} ${item.description} ${item.slug} ${item.category}`.toLowerCase().includes(q);
    });
  }, [catalog, installedBySlug, query]);

  async function connectCatalog(item: CuratedMcpItem): Promise<void> {
    setBusyId(`connect:${item.slug}`);
    setError(null);
    setNotice(null);
    try {
      const secret = (secrets[item.slug] ?? '').trim();
      if (item.secretEnvVar && !secret) {
        setError(`${item.name} needs ${item.secretEnvVar}. Paste it before connecting.`);
        return;
      }
      let server = await api.installConnector({ curatedSlug: item.slug });
      if (secret) {
        server = await api.setConnectorSecret(server.id, secret, item.secretEnvVar);
      }
      if (server.transport === 'http') {
        const probe = await api.probeConnector(server.id);
        setNotice(probe.ok ? `${server.name} connected.` : `${server.name} saved, but the check failed: ${probe.server.lastError ?? 'no response'}`);
      } else {
        setNotice(`${server.name} connected.`);
      }
      setSecrets((current) => ({ ...current, [item.slug]: '' }));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not connect ${item.name}`);
    } finally {
      setBusyId(null);
    }
  }

  async function reconnect(server: McpConnector): Promise<void> {
    setBusyId(`probe:${server.id}`);
    setError(null);
    setNotice(null);
    try {
      const probe = await api.probeConnector(server.id);
      setNotice(
        probe.ok
          ? `${server.name} is connected${probe.latencyMs != null ? ` (${probe.latencyMs} ms)` : ''}.`
          : `${server.name} check failed: ${probe.server.lastError ?? 'no response'}`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not check ${server.name}`);
    } finally {
      setBusyId(null);
    }
  }

  async function saveToken(server: McpConnector): Promise<void> {
    const secret = (secrets[server.id] ?? '').trim();
    if (!secret) {
      setError(`Paste ${server.secretEnvVar ?? 'the token'} before saving.`);
      return;
    }
    setBusyId(`secret:${server.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.setConnectorSecret(server.id, secret, server.secretEnvVar);
      setSecrets((current) => ({ ...current, [server.id]: '' }));
      setNotice(`${server.name} token saved.`);
      await reconnect(server);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not save the token for ${server.name}`);
    } finally {
      setBusyId(null);
    }
  }

  async function toggle(server: McpConnector): Promise<void> {
    setBusyId(`toggle:${server.id}`);
    setError(null);
    try {
      await api.updateConnector(server.id, { enabled: !server.enabled });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not update ${server.name}`);
    } finally {
      setBusyId(null);
    }
  }

  async function remove(server: McpConnector): Promise<void> {
    setBusyId(`delete:${server.id}`);
    setError(null);
    try {
      await api.deleteConnector(server.id);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not remove ${server.name}`);
    } finally {
      setBusyId(null);
    }
  }

  async function addCustom(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!customName.trim() || !customUrl.trim()) return;
    setBusyId('custom');
    setError(null);
    try {
      let server = await api.installConnector({
        name: customName.trim(),
        transport: 'http',
        endpointUrl: customUrl.trim(),
        category: 'ops',
      });
      if (customSecret.trim()) {
        server = await api.setConnectorSecret(server.id, customSecret.trim(), 'API_TOKEN');
      }
      const probe = await api.probeConnector(server.id);
      setNotice(probe.ok ? `${server.name} connected.` : `${server.name} saved, but the check failed: ${probe.server.lastError ?? 'no response'}`);
      setCustomName('');
      setCustomUrl('');
      setCustomSecret('');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not add the connector');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="k-page">
      <PageHeader
        eyebrow="Workspace"
        title="Connectors"
        description="Connect the workspace to the programs your team already uses. Give each connector its token, check its live status and reconnect it when needed."
      />
      {error && <ErrorNotice message={error} />}
      {notice && <Panel><p className="k-description" role="status">{notice}</p></Panel>}

      <Panel>
        <div className="k-toolbar">
          <div>
            <h2>Connected and configured</h2>
            <p className="k-description">{servers.length} connector{servers.length === 1 ? '' : 's'} on this workspace.</p>
          </div>
          <input
            className="k-input"
            type="search"
            aria-label="Search connectors"
            placeholder="Search connectors…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            style={{ maxWidth: 280 }}
          />
          <button type="button" className="k-button" onClick={() => void load()} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
        {loading && servers.length === 0 ? (
          <LoadingLine label="Loading connectors" />
        ) : filteredServers.length === 0 ? (
          <EmptyState title="No connectors yet" description="Choose one from the catalog below or add a remote HTTP connector." />
        ) : (
          <div className="k-list">
            {filteredServers.map((server) => {
              const state = connectorState(server);
              const secretValue = secrets[server.id] ?? '';
              return (
                <div key={server.id} className="k-list__row" style={{ alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 240, flex: 1 }}>
                    <strong>{server.name}</strong>{' '}
                    <span className={`k-badge k-status--${state.tone}`}>{state.label}</span>{' '}
                    <span className="k-badge">{server.transport}</span>
                    <div className="k-description">{server.description}</div>
                    <div className="k-description">
                      {server.endpointUrl ?? server.command ?? server.slug} · {server.tools.length} tool{server.tools.length === 1 ? '' : 's'}
                      {server.lastTestedAt ? ` · checked ${formatRelative(server.lastTestedAt)}` : ''}
                    </div>
                    {server.lastError && <div className="k-description" role="alert">Last error: {server.lastError}</div>}
                    {server.secretEnvVar && !server.hasSecret && (
                      <div className="k-inline-form" style={{ marginTop: 8, maxWidth: 420 }}>
                        <input
                          className="k-input"
                          type="password"
                          aria-label={`${server.secretEnvVar} for ${server.name}`}
                          placeholder={server.secretEnvVar}
                          value={secretValue}
                          onChange={(event) => setSecrets((current) => ({ ...current, [server.id]: event.target.value }))}
                        />
                        <button type="button" className="k-button k-button--primary" disabled={busyId !== null} onClick={() => void saveToken(server)}>
                          Connect
                        </button>
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="k-button k-button--primary" disabled={busyId !== null || !server.enabled} onClick={() => void reconnect(server)}>
                      {busyId === `probe:${server.id}` ? 'Checking…' : server.lastError || server.status === 'error' ? 'Reconnect' : 'Check'}
                    </button>
                    {server.secretEnvVar && server.hasSecret && (
                      <button type="button" className="k-button" disabled={busyId !== null} onClick={() => setSecrets((current) => ({ ...current, [`show:${server.id}`]: current[`show:${server.id}`] ? '' : '1' }))}>
                        Change token
                      </button>
                    )}
                    <button type="button" className="k-button k-button--ghost" disabled={busyId !== null} onClick={() => void toggle(server)}>
                      {server.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button type="button" className="k-button k-button--ghost" disabled={busyId !== null} onClick={() => void remove(server)}>
                      Remove
                    </button>
                  </div>
                  {server.secretEnvVar && server.hasSecret && secrets[`show:${server.id}`] && (
                    <div className="k-inline-form" style={{ flexBasis: '100%', maxWidth: 420 }}>
                      <input
                        className="k-input"
                        type="password"
                        aria-label={`New ${server.secretEnvVar} for ${server.name}`}
                        placeholder={`New ${server.secretEnvVar}`}
                        value={secretValue}
                        onChange={(event) => setSecrets((current) => ({ ...current, [server.id]: event.target.value }))}
                      />
                      <button type="button" className="k-button k-button--primary" disabled={busyId !== null} onClick={() => void saveToken(server)}>
                        Reconnect
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      <Panel>
        <div className="k-toolbar">
          <div>
            <h2>Catalog</h2>
            <p className="k-description">One click installs the connector; tokens stay in the encrypted vault.</p>
          </div>
        </div>
        {availableCatalog.length === 0 ? (
          <p className="k-description">Every catalog connector is already installed.</p>
        ) : (
          <div className="k-list">
            {availableCatalog.map((item) => {
              const secretValue = secrets[item.slug] ?? '';
              return (
                <div key={item.slug} className="k-list__row" style={{ alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 240, flex: 1 }}>
                    <strong>{item.name}</strong> <span className="k-badge">{item.transport}</span> <span className="k-badge">{item.category}</span>
                    <div className="k-description">{item.description}</div>
                    <div className="k-description">{item.tools.length} tool{item.tools.length === 1 ? '' : 's'}{item.secretEnvVar ? ` · requires ${item.secretEnvVar}` : ''}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    {item.secretEnvVar && (
                      <input
                        className="k-input"
                        type="password"
                        style={{ maxWidth: 230 }}
                        aria-label={`${item.secretEnvVar} for ${item.name}`}
                        placeholder={item.secretEnvVar}
                        value={secretValue}
                        onChange={(event) => setSecrets((current) => ({ ...current, [item.slug]: event.target.value }))}
                      />
                    )}
                    <button type="button" className="k-button k-button--primary" disabled={busyId !== null} onClick={() => void connectCatalog(item)}>
                      {busyId === `connect:${item.slug}` ? 'Connecting…' : 'Connect'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      <Panel>
        <h2>Add a remote connector</h2>
        <p className="k-description">An HTTPS MCP endpoint outside the catalog. A bearer token is optional and stays sealed in the vault.</p>
        <form className="k-form" onSubmit={addCustom} style={{ marginTop: 12 }}>
          <label className="k-field">
            <span className="k-field__label">Name</span>
            <input className="k-input" value={customName} onChange={(event) => setCustomName(event.target.value)} placeholder="My company MCP" />
          </label>
          <label className="k-field">
            <span className="k-field__label">HTTPS endpoint</span>
            <input className="k-input" type="url" value={customUrl} onChange={(event) => setCustomUrl(event.target.value)} placeholder="https://mcp.example.com/mcp" />
          </label>
          <label className="k-field">
            <span className="k-field__label">Bearer token (optional)</span>
            <input className="k-input" type="password" value={customSecret} onChange={(event) => setCustomSecret(event.target.value)} />
          </label>
          <button type="submit" className="k-button k-button--primary" disabled={busyId !== null || !customName.trim() || !customUrl.trim()}>
            {busyId === 'custom' ? 'Connecting…' : 'Add and check'}
          </button>
        </form>
      </Panel>
    </div>
  );
}
