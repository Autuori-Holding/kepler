import { useState, type FormEvent, type ReactElement } from 'react';
import { FolderPicker } from './FolderPicker';
import {
  Check,
  CheckCircle2,
  Copy,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Terminal,
  X,
} from 'lucide-react';
import type { HerdrCliProfile, Project, Repository } from '../../../../shared/commandCenter';
import { api } from '../apiClient';

export interface WorkspaceOnboardingModalProps {
  open: boolean;
  projects: Project[];
  repositories: Repository[];
  focusedProjectId: string | null;
  herdrCatalog: HerdrCliProfile[];
  onClose: () => void;
  onWorkspaceReady: (projectId: string) => Promise<void>;
  onToast: (msg: string) => void;
}

const HERDR_INSTALL_COMMANDS: Record<string, string> = {
  claude: 'npm i -g @anthropic-ai/claude-code',
  codex: 'npm i -g @openai/codex',
  opencode: 'npm i -g opencode-ai',
  gemini: 'npm i -g @google/gemini-cli',
  'cursor-agent': 'curl https://cursor.com/install -fsS | bash',
  amp: 'npm i -g @sourcegraph/amp',
  gh: 'gh extension install github/gh-copilot',
  kimi: 'uv tool install --python 3.13 kimi-cli',
  qwen: 'npm i -g @qwen-code/qwen-code',
  hermes: 'pipx install hermes-agent',
  grok: 'npm i -g @vibe-kit/grok-cli',
  droid: 'curl -fsSL https://app.factory.ai/cli | sh',
  kilocode: 'npm i -g @kilocode/cli',
};

export function WorkspaceOnboardingModal({
  open,
  projects,
  repositories,
  focusedProjectId,
  herdrCatalog,
  onClose,
  onWorkspaceReady,
  onToast,
}: WorkspaceOnboardingModalProps): ReactElement | null {
  const [tab, setTab] = useState<'attach' | 'create' | 'clis'>('attach');
  const [selectedProjectId, setSelectedProjectId] = useState(focusedProjectId || projects[0]?.id || '');
  const [localPath, setLocalPath] = useState('');
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [busy, setBusy] = useState(false);
  const [copiedCli, setCopiedCli] = useState<string | null>(null);

  if (!open) return null;

  const activeProjectId = selectedProjectId || projects[0]?.id || '';
  const attachedRepos = repositories.filter((r) => r.localPath);
  const installedCount = herdrCatalog.filter((c) => c.binaryInstalledLocally).length;

  async function ensureTargetProject(): Promise<string> {
    if (activeProjectId) return activeProjectId;
    const created = await api.createProject({ name: 'Main Workspace', environment: 'staging' });
    setSelectedProjectId(created.project.id);
    return created.project.id;
  }

  async function handleAttachLocal(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    try {
      const pid = await ensureTargetProject();
      const res = await api.attachCurrentWorkspace(pid, localPath);
      await onWorkspaceReady(pid);
      onToast(`Attached local repository "${res.repository.fullName}"`);
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to attach local directory');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateProject(e: FormEvent): Promise<void> {
    e.preventDefault();
    const trimmed = newName.trim();
    if (trimmed.length < 2) return;
    setBusy(true);
    try {
      const res = await api.createProject({
        name: trimmed,
        description: newDesc.trim() || undefined,
        environment: 'staging',
      });
      setNewName('');
      setNewDesc('');
      setSelectedProjectId(res.project.id);
      await onWorkspaceReady(res.project.id);
      onToast(`Created workspace "${res.project.name}"`);
      setTab('attach');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create workspace');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="kp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Workspace setup and CLI readiness"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="kp-modal-panel kp-modal-wide">
        <header className="kp-modal-head">
          <div>
            <h2 className="kp-modal-title">Workspace &amp; Repository Setup</h2>
            <p className="kp-modal-sub">
              Attach a folder of this computer, or verify local Herdr CLI binaries.
            </p>
          </div>
          <button type="button" className="ag-icon-btn" aria-label="Close workspace setup" onClick={onClose}>
            <X size={16} />
          </button>
        </header>

        <div className="kp-modal-tabs" role="tablist" aria-label="Workspace setup tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'attach'}
            className={`kp-modal-tab ${tab === 'attach' ? 'active' : ''}`}
            onClick={() => setTab('attach')}
          >
            <FolderGit2 size={13} />
            <span>Attach Local</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'create'}
            className={`kp-modal-tab ${tab === 'create' ? 'active' : ''}`}
            onClick={() => setTab('create')}
          >
            <FolderPlus size={13} />
            <span>New Workspace</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'clis'}
            className={`kp-modal-tab ${tab === 'clis' ? 'active' : ''}`}
            onClick={() => setTab('clis')}
          >
            <Terminal size={13} />
            <span>CLI Readiness ({installedCount}/{herdrCatalog.length})</span>
          </button>
        </div>

        {tab === 'attach' && (
          <form className="kp-modal-form" onSubmit={(e) => void handleAttachLocal(e)}>
            {projects.length > 0 && (
              <label className="kp-field">
                <span>Target Workspace</span>
                <select
                  className="cc-select"
                  value={activeProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.key})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="kp-field">
              <span>Folder on this computer</span>
              <FolderPicker value={localPath} onChange={setLocalPath} />
            </div>

            {attachedRepos.length > 0 && (
              <div className="kp-studio-roster">
                <div className="kp-studio-roster-head">
                  <span>Currently Attached Local Checkouts ({attachedRepos.length})</span>
                </div>
                <div className="kp-ag-flat-list">
                  {attachedRepos.slice(0, 4).map((r) => (
                    <div key={r.id} className="kp-ag-kv-row">
                      <span className="cc-mono" style={{ color: 'var(--cc-text)' }}>
                        <GitBranch size={11} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                        {r.fullName}
                      </span>
                      <span className="cc-mono kp-ag-truncate" style={{ maxWidth: 260, color: 'var(--cc-text-3)' }}>
                        {r.localPath}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <footer className="kp-modal-foot">
              <button type="button" className="cc-btn" onClick={onClose}>Cancel</button>
              <button type="submit" className="kp-gold-cta" disabled={busy || !localPath}>
                <FolderGit2 size={13} />
                <span>{busy ? 'Attaching…' : 'Attach folder'}</span>
              </button>
            </footer>
          </form>
        )}

        {tab === 'create' && (
          <form className="kp-modal-form" onSubmit={(e) => void handleCreateProject(e)}>
            <label className="kp-field">
              <span>Workspace Name</span>
              <input
                className="cc-input"
                required
                minLength={2}
                maxLength={80}
                placeholder="e.g. Payments Core or Web App"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                autoFocus
              />
            </label>
            <label className="kp-field">
              <span>Description (optional)</span>
              <textarea
                className="cc-textarea"
                rows={2}
                placeholder="Short scope or architecture note shared with Central Brain…"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
              />
            </label>
            <footer className="kp-modal-foot">
              <button type="button" className="cc-btn" onClick={onClose}>Cancel</button>
              <button type="submit" className="kp-gold-cta" disabled={busy || newName.trim().length < 2}>
                <FolderPlus size={13} />
                <span>{busy ? 'Creating…' : 'Create Workspace'}</span>
              </button>
            </footer>
          </form>
        )}

        {tab === 'clis' && (
          <div className="kp-modal-form">
            <p className="kp-empty-note" style={{ margin: 0 }}>
              Kepler orchestrates 13 coding CLIs through Herdr. Green indicates binaries currently detected in your host PATH.
            </p>
            <div className="kp-onboard-cli-grid">
              {herdrCatalog.map((cli) => {
                const installHint =
                  HERDR_INSTALL_COMMANDS[cli.binary] ||
                  `npm i -g ${cli.binary}`;
                return (
                  <div key={cli.id} className="kp-onboard-cli-row">
                    <div className="kp-ag-row-left" style={{ minWidth: 0, flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span className={`kp-status-dot ${cli.binaryInstalledLocally ? 'ok' : 'info'}`} />
                        <strong className="kp-ag-truncate" style={{ fontSize: 12.5 }}>{cli.name}</strong>
                        <span className="cc-mono" style={{ fontSize: 11, color: 'var(--cc-text-3)' }}>{cli.binary}</span>
                      </div>
                      {!cli.binaryInstalledLocally && (
                        <code className="kp-onboard-cli-cmd cc-mono">{installHint}</code>
                      )}
                    </div>
                    {cli.binaryInstalledLocally ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--cc-ok)', flexShrink: 0 }}>
                        <CheckCircle2 size={12} /> Ready
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="kp-ag-mini-btn"
                        title={`Copy install command: ${installHint}`}
                        aria-label={`Copy install command for ${cli.name}`}
                        onClick={() => {
                          void navigator.clipboard?.writeText(installHint);
                          setCopiedCli(cli.id);
                          setTimeout(() => setCopiedCli(null), 1600);
                        }}
                      >
                        {copiedCli === cli.id ? <Check size={10} /> : <Copy size={10} />}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <footer className="kp-modal-foot">
              <button type="button" className="kp-gold-cta" onClick={onClose}>Done</button>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
