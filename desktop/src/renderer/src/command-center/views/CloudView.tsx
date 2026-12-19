import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type {
  CloudCredentialSummary,
  CloudDeployJob,
  CloudGcpInstance,
  CloudGcpInstancesResponse,
  CloudOvhConfig,
  CloudOvhStatus,
  CloudResource,
  CloudTab,
  GcpProjectsResponse,
} from '../../../../shared/commandCenter';
import { api } from '../apiClient';

const TABS: Array<[CloudTab, string]> = [
  ['overview', 'Overview'],
  ['ovh', 'OVH'],
  ['gcp', 'GCP'],
  ['deploys', 'Deploys'],
  ['billing', 'Billing'],
];

const SOON: Partial<Record<CloudTab, string>> = {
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

export function statusRows(status: CloudOvhStatus): Array<[string, string]> {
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
    ['Arch Linux', status.arch ? 'yes' : 'no'],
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

function resourceRows(resources: CloudResource[]): Array<[string, string]> {
  return resources.map((resource) => [
    `${resource.provider.toUpperCase()} ${resource.resource_type} · ${resource.name}`,
    [resource.status, resource.region, resource.project_id].filter(Boolean).join(' · ') || '—',
  ]);
}

function credentialRows(credentials: CloudCredentialSummary[]): Array<[string, string]> {
  return credentials.map((credential) => [
    `${credential.provider.toUpperCase()} · ${credential.name}`,
    credential.last_checked_at
      ? `checked ${credential.last_checked_at}`
      : credential.project_id || 'never checked',
  ]);
}

function instanceRows(instances: CloudGcpInstance[]): Array<[string, string]> {
  return instances.map((instance) => [
    `${instance.name} · ${instance.zone}`,
    [
      instance.status,
      instance.machine_type,
      instance.internal_ip ? `internal ${instance.internal_ip}` : '',
      instance.external_ip ? `external ${instance.external_ip}` : '',
    ]
      .filter(Boolean)
      .join(' · ') || '—',
  ]);
}

interface CloudViewProps {
  activeTab: CloudTab;
  onTabChange: (tab: CloudTab) => void;
  onRefresh: () => Promise<void>;
}

export function CloudView({ activeTab, onTabChange, onRefresh }: CloudViewProps): ReactElement {
  const [status, setStatus] = useState<CloudOvhStatus | null>(null);
  const [config, setConfig] = useState<CloudOvhConfig | null>(null);
  const [resources, setResources] = useState<CloudResource[]>([]);
  const [credentials, setCredentials] = useState<CloudCredentialSummary[]>([]);
  const [gcp, setGcp] = useState<GcpProjectsResponse | null>(null);
  const [gcpInstances, setGcpInstances] = useState<CloudGcpInstancesResponse | null>(null);
  const [jobs, setJobs] = useState<CloudDeployJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [
        nextStatus,
        nextConfig,
        resourceView,
        credentialView,
        gcpView,
        deployView,
        instanceView,
      ] = await Promise.all([
        api.getCloudOvhStatus(),
        api.getCloudOvhConfig(),
        api.getCloudResources(),
        api.getCloudCredentials(),
        api.getCloudGcpProjects(),
        api.getCloudDeployJobs(),
        api.getCloudGcpInstances(),
      ]);
      setStatus(nextStatus);
      setConfig(nextConfig);
      setResources(resourceView.resources);
      setCredentials(credentialView);
      setGcp(gcpView);
      setGcpInstances(instanceView);
      setJobs(deployView.jobs);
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
  const gcpResources = resources.filter((resource) => resource.provider === 'gcp');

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
                Read-only host state, organization cloud resources and deploy history.
              </p>
              {status && (
                <div className="cc-content">
                  <Rows
                    rows={[
                      ['Host', status.hostname],
                      ['OS', status.os],
                      ['Uptime', status.uptime],
                      ['Services', serviceList(status, false)],
                      ['Resources', String(resources.length)],
                      ['Credentials', String(credentials.length)],
                      ['GCP projects', gcp?.configured ? String(gcp.projects.length) : 'not configured'],
                      ['Deploy jobs', String(jobs.length)],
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
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">Provider credentials</span>
                <span className="kp-ag-sidebar-meta cc-num">{credentials.length}</span>
              </header>
              <p className="cc-content">
                Sealed in the organization vault; summaries only, secrets are never returned.
              </p>
              {credentials.length > 0 ? (
                <Rows rows={credentialRows(credentials)} />
              ) : (
                <p className="cc-content">No provider credential stored for this organization.</p>
              )}
            </article>
          </>
        )}

        {activeTab === 'gcp' && (
          <>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">GCP projects</span>
                <span className="kp-ag-sidebar-meta cc-num">
                  {gcp?.configured ? gcp.projects.length : 'Not configured'}
                </span>
              </header>
              {gcp?.configured ? (
                <Rows
                  rows={gcp.projects.map((project) => [project.project_id, project.source])}
                />
              ) : (
                <p className="cc-content">
                  No GCP project configured. Set GCP_PROJECT_ID in the deployment environment.
                </p>
              )}
            </article>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">GCP resources</span>
                <span className="kp-ag-sidebar-meta cc-num">{gcpResources.length}</span>
              </header>
              {gcpResources.length > 0 ? (
                <Rows rows={resourceRows(gcpResources)} />
              ) : (
                <p className="cc-content">No GCP resource registered for this organization.</p>
              )}
            </article>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">GCP VM instances</span>
                <span className="kp-ag-sidebar-meta cc-num">
                  {gcpInstances?.configured ? gcpInstances.instances.length : 'Not configured'}
                </span>
              </header>
              {gcpInstances?.configured ? (
                gcpInstances.instances.length > 0 ? (
                  <Rows rows={instanceRows(gcpInstances.instances)} />
                ) : (
                  <p className="cc-content">
                    No VM instance visible for the configured projects.
                  </p>
                )
              ) : (
                <p className="cc-content">
                  No GCP service account stored for this organization. Add a GCP credential or
                  set GOOGLE_APPLICATION_CREDENTIALS.
                </p>
              )}
            </article>
          </>
        )}

        {activeTab === 'deploys' && (
          <>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">Deploy jobs</span>
                <span className="kp-ag-sidebar-meta cc-num">{jobs.length}</span>
              </header>
              {jobs.length > 0 ? (
                <dl className="cc-cloud-grid">
                  {jobs.map((job) => (
                    <div key={job.id}>
                      <dt>
                        {job.provider.toUpperCase()} · {job.resource_name} · {job.action}
                      </dt>
                      <dd>
                        {job.status}
                        {job.project_id ? ` · ${job.project_id}` : ''}
                        {` · ${job.created_at}`}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="cc-content">No deploy job yet for this organization.</p>
              )}
            </article>
            <article className="cc-card">
              <header className="kp-ag-section-head">
                <span className="kp-ag-section-label">Forge presets and packages</span>
                <span className="kp-ag-sidebar-meta cc-num">Planned</span>
              </header>
              <p className="cc-content">
                Deploy presets, packages and new deploy runs arrive next.
              </p>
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
