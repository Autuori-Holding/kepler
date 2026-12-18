import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type { CloudOvhConfig, CloudOvhStatus, CloudTab } from '../../../../shared/commandCenter';
import { api } from '../apiClient';

const TABS: Array<[CloudTab, string]> = [
  ['overview', 'Overview'],
  ['ovh', 'OVH'],
  ['gcp', 'GCP'],
  ['deploys', 'Deploys'],
  ['billing', 'Billing'],
];

const SOON: Partial<Record<CloudTab, string>> = {
  gcp: 'Google Cloud projects, VMs, GPU apps and quotas arrive next.',
  deploys: 'Forge presets, packages and deploy jobs arrive next.',
  billing: 'Provider costs and budgets arrive next.',
};

function serviceList(status: CloudOvhStatus, detailed: boolean): string {
  const pairs: Array<[string, boolean]> = [
    ['Docker', status.services.docker],
    ['SSH', status.services.ssh],
    ['UFW firewall', status.services.ufw],
    ['fail2ban', status.services.fail2ban],
  ];
  return detailed
    ? pairs.map(([name, on]) => `${name}: ${on ? 'active' : 'inactive'}`).join(' · ')
    : pairs.filter(([, on]) => on).map(([name]) => name).join(', ') || 'none detected';
}

function statusRows(status: CloudOvhStatus): Array<[string, string]> {
  return [
    ['Status', status.status],
    ['OS', status.os],
    ['Host', status.hostname],
    ['Kernel', status.kernel],
    ['Uptime', status.uptime],
    ['IP', status.ip],
    ['RAM', status.ram],
    ['Disk', status.disk],
    ['CPU', status.cpu],
    ['Arch', status.arch ? 'x86_64' : 'other'],
    ['User', status.username],
    ['Services', serviceList(status, true)],
  ];
}

function configRows(config: CloudOvhConfig): Array<[string, string]> {
  return [
    ['Host', config.hostname],
    ['Timezone', config.timezone],
    ['Locale', config.locale],
    ['User', config.username],
    ['SSH key', config.ssh_key_path],
    ['Git user', config.git_username || '—'],
    ['Git email', config.git_email || '—'],
    ['Branch', config.default_branch],
    ['Editor', config.git_editor],
    ['Mirror', config.mirror_country],
  ];
}

function Rows({ rows }: { rows: Array<[string, string]> }): ReactElement {
  return (
    <dl className="cc-cloud-grid">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

interface CloudViewProps {
  activeTab: CloudTab;
  onTabChange: (tab: CloudTab) => void;
  onRefresh: () => Promise<void>;
}

export function CloudView({ activeTab, onTabChange, onRefresh }: CloudViewProps): ReactElement {
  const [status, setStatus] = useState<CloudOvhStatus | null>(null);
  const [config, setConfig] = useState<CloudOvhConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextStatus, nextConfig] = await Promise.all([
        api.getCloudOvhStatus(),
        api.getCloudOvhConfig(),
      ]);
      setStatus(nextStatus);
      setConfig(nextConfig);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach the cloud endpoints');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRefresh = useCallback(async () => {
    await onRefresh();
    void load();
  }, [onRefresh, load]);

  const soon = SOON[activeTab];

  return (
    <section className="kp-ag-section" aria-label="Cloud infrastructure">
      <div className="kp-ag-section-head">
        <span className="kp-ag-section-label">Cloud</span>
        <div className="kp-ag-segmented" role="tablist" aria-label="Cloud sections">
          {TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              className={`kp-ag-seg-btn ${activeTab === id ? 'active' : ''}`}
              onClick={() => onTabChange(id)}
              title={label}
            >
              <span className="kp-ag-nav-row-label">{label}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className="cc-btn cc-btn-sm cc-btn-ghost"
          onClick={handleRefresh}
          disabled={loading}
          aria-label="Refresh cloud data"
        >
          Refresh
        </button>
      </div>

      {error && <div className="cc-alert" role="alert">{error}</div>}

      <div className="kp-ag-tree">
        {activeTab === 'overview' && (
          <>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">Overview</span>
              </header>
              <p className="cc-content">
                Read-only OVH status and configuration of this host; GCP, Deploys and Billing arrive next.
              </p>
              {status && (
                <div className="cc-content">
                  <Rows
                    rows={[
                      ['Host', status.hostname],
                      ['OS', status.os],
                      ['Uptime', status.uptime],
                      ['Services', serviceList(status, false)],
                    ]}
                  />
                </div>
              )}
            </article>
            {TABS.filter(([id]) => SOON[id]).map(([id, label]) => (
              <article key={id} className="cc-card">
                <header className="kp-ag-section-head">
                  <span className="kp-ag-section-label">{label}</span>
                  <span className="kp-ag-sidebar-meta cc-num">Coming soon</span>
                </header>
                <p className="cc-content">{SOON[id]}</p>
              </article>
            ))}
          </>
        )}

        {activeTab === 'ovh' && (
          <>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">OVH status</span>
                <span className="kp-ag-sidebar-meta cc-num">
                  {loading ? 'Loading…' : error ? 'Error' : 'Live'}
                </span>
              </header>
              {loading && <p className="cc-content">Loading host status…</p>}
              {error && <p className="cc-content">{error}</p>}
              {status && !error && <Rows rows={statusRows(status)} />}
            </article>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">OVH configuration</span>
              </header>
              <p className="cc-content">
                Read from OVH_* environment variables. Secrets never returned.
              </p>
              {config && <Rows rows={configRows(config)} />}
            </article>
          </>
        )}

        {soon && (
          <article className="cc-card">
            <header className="kp-ag-section-head">
              <span className="kp-ag-section-label">{activeTab.toUpperCase()}</span>
              <span className="kp-ag-sidebar-meta cc-num">Planned</span>
            </header>
            <p className="cc-content">{soon}</p>
          </article>
        )}
      </div>
    </section>
  );
}
