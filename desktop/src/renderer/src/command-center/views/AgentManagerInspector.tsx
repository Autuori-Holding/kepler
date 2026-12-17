import type { BrowserReviewEvidence } from '../../../../shared/workspaceBrowser';
import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  FileText,
  FlaskConical,
  GitBranch,
  ListChecks,
  MessageSquarePlus,
  Play,
  Plus,
  Send,
  Server,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import type {
  AutonomousMandate,
  CapabilityActivationSnapshot,
  ClosedLoopWorkflow,
  DaemonRuntimeState,
  HerdrCliProfile,
  HerdrSession,
  ModelComparisonReport,
  ModelRole,
  ModelRoute,
  OrchestrationPlan,
  OrchestrationStep,
  PortfolioReadinessReport,
  PortfolioSignal,
  Repository,
} from '../../../../shared/commandCenter';
import {
  buildEvidenceLogLines,
  buildPlanArtifactSections,
  groupPlanStepsByLane,
  humanStatus,
  toneForStatus,
  type ArtifactComment,
} from '../agentManagerHelpers';
import { buildArtifactVersions, downloadTextArtifact } from '../uiPrimitives';
import { StepStateBadge } from '../components/UiStates';
import type { ClientSessionTelemetry } from '../apiClient';

export type InspectorTab = 'artifacts' | 'capabilities' | 'models' | 'mandates' | 'reliability';
type ArtifactDocTab = 'plan' | 'tasks' | 'evidence' | 'gate';

interface Props {
  widthPx: number;
  inspectorTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  onClose: () => void;
  busy: boolean;
  canManage: boolean;
  canGovern: boolean;
  canApprove: boolean;
  activeWorkflow: ClosedLoopWorkflow | null;
  activePlan: OrchestrationPlan | null;
  activeSession: HerdrSession | null;
  herdrSessions: HerdrSession[];
  herdrCatalog: HerdrCliProfile[];
  verticalCliBindings: Record<string, string>;
  readiness: PortfolioReadinessReport | null;
  signals: PortfolioSignal[];
  latestCapabilities: CapabilityActivationSnapshot | null;
  otlpConfig: { endpointUrl: string; credentialSource: 'vault' | 'env' | 'none' };
  modelRoutes: Array<ModelRoute & { hasSecret?: boolean; secretSource?: string }>;
  modelComparisons: ModelComparisonReport[];
  mandates: AutonomousMandate[];
  repositories: Repository[];
  daemonState: (DaemonRuntimeState & { processedIdempotencyKeysCount: number }) | null;
  comments: ArtifactComment[];
  browserEvidenceRevision: number;
  reviewDestination: HerdrSession | null;
  streamTelemetry?: ClientSessionTelemetry | null;
  onAddComment: (targetKey: string, targetLabel: string, body: string) => Promise<boolean>;
  onSendCommentToAgent: (comment: ArtifactComment) => Promise<void>;
  onRunStepOnHerdr: (step: OrchestrationStep) => Promise<void>;
  onRouteActivePlan: () => Promise<void>;
  onAuthorizeWorkflow: (workflowId: string, decision: 'approve' | 'reject') => Promise<void>;
  onCollectEvidence: (session: HerdrSession) => Promise<void>;
  credRouteId: string;
  setCredRouteId: (v: string) => void;
  credEndpoint: string;
  setCredEndpoint: (v: string) => void;
  credApiKey: string;
  setCredApiKey: (v: string) => void;
  otlpEndpointInput: string;
  setOtlpEndpointInput: (v: string) => void;
  otlpHeaderInput: string;
  setOtlpHeaderInput: (v: string) => void;
  compareRole: ModelRole;
  setCompareRole: (v: ModelRole) => void;
  showAddCandidate: boolean;
  setShowAddCandidate: (fn: (v: boolean) => boolean) => void;
  candName: string;
  setCandName: (v: string) => void;
  candModelId: string;
  setCandModelId: (v: string) => void;
  candEndpoint: string;
  setCandEndpoint: (v: string) => void;
  showMandateForm: boolean;
  setShowMandateForm: (fn: (v: boolean) => boolean) => void;
  mandateRepoId: string;
  setMandateRepoId: (v: string) => void;
  mandateTitle: string;
  setMandateTitle: (v: string) => void;
  mandatePrompt: string;
  setMandatePrompt: (v: string) => void;
  mandateInterval: string;
  setMandateInterval: (v: string) => void;
  mandateBudget: string;
  setMandateBudget: (v: string) => void;
  onProbeCapabilities: () => Promise<void>;
  onSaveModelCreds: (e: FormEvent) => Promise<void>;
  onSaveOtlpCreds: (e: FormEvent) => Promise<void>;
  onRunComparison: () => Promise<void>;
  onAddCandidate: (e: FormEvent) => Promise<void>;
  onCreateMandate: (e: FormEvent) => Promise<void>;
  onRunMandateNow: (mandateId: string) => Promise<void>;
  onToggleMandateStatus: (mandateId: string, nextStatus: 'active' | 'paused') => Promise<void>;
  onDaemonControl: (body: { enabled?: boolean; action?: 'tick'; forceDue?: boolean }) => Promise<void>;
  onCrashRecovery: () => Promise<void>;
}

const TABS: Array<{ id: InspectorTab; label: string }> = [
  { id: 'artifacts', label: 'Review' },
  { id: 'capabilities', label: 'Live Caps' },
  { id: 'models', label: 'Models' },
  { id: 'mandates', label: 'Mandates' },
  { id: 'reliability', label: 'Daemon' },
];

export function AgentManagerInspector(props: Props): ReactElement {
  const {
    widthPx,
    inspectorTab,
    onChangeTab,
    onClose,
    busy,
    canManage,
    canGovern,
    canApprove,
    activeWorkflow,
    activePlan,
    activeSession,
    herdrSessions,
    herdrCatalog,
    verticalCliBindings,
    readiness,
    signals,
    latestCapabilities,
    otlpConfig,
    modelRoutes,
    modelComparisons,
    mandates,
    repositories,
    daemonState,
    comments,
  } = props;

  const [artifactTab, setArtifactTab] = useState<ArtifactDocTab>('plan');
  const [commentingKey, setCommentingKey] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [selectedVersion, setSelectedVersion] = useState<number>(1);
  const [copiedNotice, setCopiedNotice] = useState(false);

  const [screenshots, setScreenshots] = useState<BrowserReviewEvidence[]>([]);
  useEffect(() => {
    const browser = window.kepler?.workspaceBrowser;
    setScreenshots([]);
    if (!browser || !activeSession?.id) return;
    let active = true;
    void browser.listEvidence(activeSession.id).then((files) => { if (active) setScreenshots(files); }).catch(() => undefined);
    return () => { active = false; };
  }, [activeSession?.id, props.browserEvidenceRevision]);

  const cliById = useMemo(() => {
    const m = new Map<string, HerdrCliProfile>();
    for (const c of herdrCatalog) m.set(c.id, c);
    return m;
  }, [herdrCatalog]);

  const planSections = useMemo(
    () => buildPlanArtifactSections(activePlan, activeWorkflow, verticalCliBindings, cliById),
    [activePlan, activeWorkflow, verticalCliBindings, cliById],
  );

  const planLanes = useMemo(
    () => (activePlan ? groupPlanStepsByLane(activePlan.steps) : []),
    [activePlan],
  );

  const evidenceEntries = useMemo(() => buildEvidenceLogLines(herdrSessions), [herdrSessions]);

  const artifactMeta = useMemo(() => {
    if (artifactTab === 'plan') {
      const lines: string[] = [];
      for (const sec of planSections) {
        lines.push(`## ${sec.heading}`);
        for (const l of sec.lines) lines.push(l);
        const secComments = comments.filter((c) => c.targetKey === sec.key);
        for (const c of secComments) {
          lines.push(`> Review (${c.author}): ${c.body}`);
        }
        lines.push('');
      }
      const rawSnapshots = activePlan
        ? [
            {
              item: { kind: 'plan', title: 'implementation_plan.md' },
              createdAt: activePlan.updatedAt || activePlan.createdAt,
            },
          ]
        : [];
      const versions = buildArtifactVersions(rawSnapshots);
      return {
        title: 'implementation_plan.md',
        filename: 'implementation_plan.md',
        mime: 'text/markdown;charset=utf-8',
        content: lines.join('\n').trim() || 'No active plan yet.',
        versions,
      };
    }
    if (artifactTab === 'tasks') {
      const lines: string[] = [];
      for (const lane of planLanes) {
        lines.push(`## Lane ${lane.lane}`);
        for (const step of lane.steps) {
          const mark = step.status === 'completed' ? 'x' : ' ';
          lines.push(`- [${mark}] [${step.verticalId}] ${step.title} (${step.status})`);
        }
        lines.push('');
      }
      const versions = buildArtifactVersions(
        activePlan
          ? [{ item: { kind: 'tasks', title: 'task.md' }, createdAt: activePlan.updatedAt || activePlan.createdAt }]
          : [],
      );
      return {
        title: 'task.md',
        filename: 'task.md',
        mime: 'text/markdown;charset=utf-8',
        content: lines.join('\n').trim() || 'No tasks yet.',
        versions,
      };
    }
    if (artifactTab === 'evidence') {
      const parts: string[] = [];
      if (activeSession?.structuredEvidence) {
        parts.push(`# Evidence (${activeSession.paneId})`);
        parts.push(activeSession.structuredEvidence.summary || '');
        if (activeSession.structuredEvidence.git) {
          parts.push(`Base: ${activeSession.baseCommitSha || 'unknown'}`);
          if (activeSession.structuredEvidence.git.status) parts.push(activeSession.structuredEvidence.git.status);
          if (activeSession.structuredEvidence.git.trackedDiff) parts.push(activeSession.structuredEvidence.git.trackedDiff);
        }
      }
      if (screenshots.length > 0) {
        parts.push('# Browser Screenshots');
        for (const s of screenshots) {
          parts.push(`- ${s.phase || 'capture'} ${s.file} (${s.outcome || 'recorded'}) ${s.page || ''}`);
        }
      }
      for (const entry of evidenceEntries) {
        parts.push(`## ${entry.cliName} (${entry.paneId})`);
        parts.push(...entry.lines);
      }
      const versions = buildArtifactVersions(
        herdrSessions
          .filter((s) => s.structuredEvidence || s.terminalBuffer.length > 0)
          .map((s) => ({
            item: { kind: 'evidence', title: s.paneId },
            createdAt: s.updatedAt || s.createdAt,
          })),
      );
      return {
        title: activeSession?.structuredEvidence?.git?.trackedDiff ? 'evidence.diff' : 'evidence.log',
        filename: activeSession?.structuredEvidence?.git?.trackedDiff ? 'evidence.diff' : 'evidence.log',
        mime: 'text/plain;charset=utf-8',
        content: parts.join('\n').trim() || 'No evidence recorded yet.',
        versions,
      };
    }
    const gateLines = [
      `# Autonomy Gate: ${humanStatus(readiness?.status || 'not_yet_proven')}`,
      readiness?.summary || '',
      ...(readiness?.criteria || []).map((c) => `- [${c.met ? 'x' : ' '}] ${c.label}: ${c.detail}`),
    ];
    return {
      title: 'autonomy_gate.md',
      filename: 'autonomy_gate.md',
      mime: 'text/markdown;charset=utf-8',
      content: gateLines.join('\n').trim(),
      versions: buildArtifactVersions([{ item: { kind: 'gate', title: 'autonomy_gate.md' } }]),
    };
  }, [artifactTab, planSections, comments, activePlan, planLanes, activeSession, screenshots, evidenceEntries, herdrSessions, readiness]);

  useEffect(() => {
    const latest = artifactMeta.versions.length > 0 ? artifactMeta.versions[artifactMeta.versions.length - 1].version : 1;
    setSelectedVersion(latest);
  }, [artifactTab, artifactMeta.versions.length]);

  const handleCopyArtifact = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(artifactMeta.content);
      setCopiedNotice(true);
      window.setTimeout(() => setCopiedNotice(false), 1800);
    } catch {
      setCopiedNotice(false);
    }
  };

  const handleDownloadArtifact = (): void => {
    downloadTextArtifact(artifactMeta.filename, artifactMeta.content, artifactMeta.mime);
  };

  const handleSubmitComment = async (e: FormEvent, targetKey: string, targetLabel: string) => {
    e.preventDefault();
    const trimmed = commentDraft.trim();
    if (!trimmed) return;
    if (!await props.onAddComment(targetKey, targetLabel, trimmed)) return;
    setCommentDraft('');
    setCommentingKey(null);
  };

  return (
    <aside
      className="ag-right"
      style={{ width: widthPx ? '100%' : undefined }}
      aria-label="Artifact Review and DevOps Inspector"
    >
      <div className="ag-right-head">
        <div className="ag-right-tabs" role="tablist" aria-label="Inspector sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={inspectorTab === t.id}
              className={`ag-right-tab ${inspectorTab === t.id ? 'active' : ''}`}
              onClick={() => onChangeTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Antigravity Split Artifact Document Sub-Tabs */}
      {inspectorTab === 'artifacts' && (
        <div className="ag-artifact-bar">
          <div className="ag-artifact-tabs" role="tablist" aria-label="Artifact documents">
            <button
              type="button"
              role="tab"
              aria-selected={artifactTab === 'plan'}
              className={`ag-artifact-tab ${artifactTab === 'plan' ? 'active' : ''}`}
              onClick={() => setArtifactTab('plan')}
            >
              <FileCode2 size={12} />
              <span>implementation_plan.md</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={artifactTab === 'tasks'}
              className={`ag-artifact-tab ${artifactTab === 'tasks' ? 'active' : ''}`}
              onClick={() => setArtifactTab('tasks')}
            >
              <ListChecks size={12} />
              <span>task.md</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={artifactTab === 'evidence'}
              className={`ag-artifact-tab ${artifactTab === 'evidence' ? 'active' : ''}`}
              onClick={() => setArtifactTab('evidence')}
            >
              <Terminal size={12} />
              <span>evidence.log</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={artifactTab === 'gate'}
              className={`ag-artifact-tab ${artifactTab === 'gate' ? 'active' : ''}`}
              onClick={() => setArtifactTab('gate')}
            >
              <ShieldCheck size={12} />
              <span>gate</span>
            </button>
          </div>

          {/* Unified Artifact Header Bar: Title, Version, Copy, Download */}
          <div className="kp-artifact-header">
            <div className="kp-artifact-title-wrap">
              {artifactTab === 'plan' && <FileCode2 size={13} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} aria-hidden="true" />}
              {artifactTab === 'tasks' && <ListChecks size={13} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} aria-hidden="true" />}
              {artifactTab === 'evidence' && <Terminal size={13} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} aria-hidden="true" />}
              {artifactTab === 'gate' && <ShieldCheck size={13} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} aria-hidden="true" />}
              <strong className="kp-artifact-title cc-mono">{artifactMeta.title}</strong>
              {artifactMeta.versions.length > 1 ? (
                <select
                  aria-label="Artifact version"
                  className="kp-artifact-version-select cc-mono"
                  value={selectedVersion}
                  onChange={(e) => setSelectedVersion(Number(e.target.value))}
                >
                  {artifactMeta.versions.map((v) => (
                    <option key={`${v.item.kind}-${v.version}`} value={v.version}>
                      v{v.version} of {v.total}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="kp-artifact-version cc-mono">
                  v{Math.max(1, selectedVersion)} of {Math.max(1, artifactMeta.versions.length)}
                </span>
              )}
            </div>
            <div className="kp-artifact-tools">
              <span className="kp-sr-only" role="status" aria-live="polite">
                {copiedNotice ? 'Copied artifact to clipboard' : ''}
              </span>
              <button
                type="button"
                className="kp-artifact-tool-btn"
                onClick={() => void handleCopyArtifact()}
                aria-label={`Copy ${artifactMeta.title}`}
                title={copiedNotice ? 'Copied' : `Copy ${artifactMeta.title}`}
              >
                {copiedNotice ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{copiedNotice ? 'Copied' : 'Copy'}</span>
              </button>
              <button
                type="button"
                className="kp-artifact-tool-btn"
                onClick={handleDownloadArtifact}
                aria-label={`Download ${artifactMeta.filename}`}
                title={`Download ${artifactMeta.filename}`}
              >
                <Download size={13} aria-hidden="true" />
                <span>Download</span>
              </button>
            </div>
          </div>

          {/* Sticky Proceed / Dispatch Action Strip */}
          {(activePlan || activeWorkflow?.currentStage === 'awaiting_authorization') && (
            <div className="ag-artifact-actions">
              {activeWorkflow?.currentStage === 'awaiting_authorization' && canApprove && (
                <>
                  <button
                    type="button"
                    className="cc-btn cc-btn-primary cc-btn-sm"
                    disabled={busy}
                    onClick={() => void props.onAuthorizeWorkflow(activeWorkflow.id, 'approve')}
                  >
                    <ShieldCheck size={12} />
                    Proceed
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    disabled={busy}
                    onClick={() => void props.onAuthorizeWorkflow(activeWorkflow.id, 'reject')}
                  >
                    Reject
                  </button>
                </>
              )}
              {activePlan && canManage && (
                <button
                  type="button"
                  className="cc-btn cc-btn-primary cc-btn-sm"
                  disabled={busy}
                  onClick={() => void props.onRouteActivePlan()}
                >
                  <Play size={11} />
                  Dispatch CLIs
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="ag-right-scroll">
        {inspectorTab === 'artifacts' && (
          <div key={`${artifactTab}-${selectedVersion}`} className="kp-artifact-content">
            {props.streamTelemetry && props.streamTelemetry.turnCount > 0 && (
              <details className="kp-telemetry-strip">
                <summary className="kp-telemetry-summary">
                  <span>Session Telemetry</span>
                  <span className="cc-mono cc-num">
                    {props.streamTelemetry.turnCount} turn{props.streamTelemetry.turnCount === 1 ? '' : 's'} ·{' '}
                    {(props.streamTelemetry.totalInputTokens + props.streamTelemetry.totalOutputTokens).toLocaleString()} tok · $
                    {props.streamTelemetry.estimatedCostUsd.toFixed(4)}
                  </span>
                </summary>
                <div className="kp-telemetry-grid cc-mono cc-num">
                  <div>
                    <span className="kp-telemetry-lbl">Tools</span>
                    <strong>{props.streamTelemetry.toolCallCount}</strong>
                  </div>
                  <div>
                    <span className="kp-telemetry-lbl">In / Out</span>
                    <strong>
                      {props.streamTelemetry.totalInputTokens.toLocaleString()} / {props.streamTelemetry.totalOutputTokens.toLocaleString()}
                    </strong>
                  </div>
                  <div>
                    <span className="kp-telemetry-lbl">Latency</span>
                    <strong>{(props.streamTelemetry.totalDurationMs / 1000).toFixed(1)}s</strong>
                  </div>
                  <div>
                    <span className="kp-telemetry-lbl">Providers</span>
                    <strong>{props.streamTelemetry.providers.join(', ') || 'gemini'}</strong>
                  </div>
                </div>
              </details>
            )}
            {/* SUB-TAB 1: implementation_plan.md DOCUMENT WITH INLINE COMMENTS */}
            {artifactTab === 'plan' && (
              <>
                {planSections.length === 0 ? (
                  <div className="ag-doc-sheet">
                    <div className="ag-doc-head">
                      <FileText size={14} style={{ color: 'var(--cc-accent)' }} />
                      <strong>implementation_plan.md</strong>
                    </div>
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--cc-text-2)', lineHeight: 1.55 }}>
                      Start a Planning mission or select a workflow from the sidebar to inspect the structured Central
                      Brain plan, review parallel vertical lanes, and post inline agent review comments.
                    </p>
                  </div>
                ) : (
                  <div className="ag-doc-sheet">
                    <div className="ag-doc-head">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                        <FileCode2 size={14} style={{ color: 'var(--cc-accent)' }} />
                        <strong>implementation_plan.md</strong>
                      </span>
                      <span className="cc-mono" style={{ fontSize: 10.5, color: 'var(--cc-text-3)' }}>
                        {comments.length} comment{comments.length === 1 ? '' : 's'}
                      </span>
                    </div>

                    {planSections.map((sec) => {
                      const secComments = comments.filter((c) => c.targetKey === sec.key);
                      const formKey = `${activePlan?.id ?? ''}:${sec.key}`;
                      const isCommenting = commentingKey === formKey;
                      return (
                        <div key={sec.key} className="ag-doc-section">
                          <div className="ag-doc-sec-head">
                            <span className="ag-doc-sec-title">{sec.heading}</span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              {sec.badge && (
                                <span className="cc-mono" style={{ fontSize: 10.5, color: 'var(--cc-text-3)' }}>
                                  {sec.badge}
                                </span>
                              )}
                              <button
                                type="button"
                                className="ag-comment-trigger"
                                aria-label={`Add review comment on ${sec.heading}`}
                                disabled={!activePlan || busy || (!canManage && !props.canApprove)}
                                onClick={() => {
                                  setCommentingKey(isCommenting ? null : formKey);
                                  setCommentDraft('');
                                }}
                              >
                                <MessageSquarePlus size={12} />
                                <span>Comment</span>
                              </button>
                            </div>
                          </div>

                          <div className="ag-doc-lines">
                            {sec.lines.map((line, i) => (
                              <div key={`${sec.key}-l-${i}`} className="ag-doc-line">
                                {line}
                              </div>
                            ))}
                          </div>

                          {/* Inline Review Comment Box */}
                          {isCommenting && (
                            <form
                              className="ag-comment-form"
                              onSubmit={(e) => void handleSubmitComment(e, sec.key, sec.heading)}
                            >
                              <textarea
                                autoFocus
                                rows={2}
                                name="body"
                                required
                                maxLength={3000}
                                disabled={busy}
                                aria-label={`Review feedback for ${sec.heading}`}
                                className="cc-textarea"
                                style={{ fontSize: 11.5 }}
                                placeholder="Leave targeted feedback (e.g. tighten RBAC check or switch V04 to OpenCode)..."
                                value={commentDraft}
                                onChange={(e) => setCommentDraft(e.target.value)}
                              />
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                <button
                                  type="button"
                                  className="cc-btn cc-btn-sm"
                                  onClick={() => setCommentingKey(null)}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="submit"
                                  className="cc-btn cc-btn-primary cc-btn-sm"
                                  disabled={busy}
                                >
                                  Add Comment
                                </button>
                              </div>
                            </form>
                          )}

                          {/* Existing Inline Review Comments */}
                          {secComments.length > 0 && (
                            <div className="ag-comment-thread">
                              {secComments.map((c) => (
                                <div key={c.id} className="ag-comment-card">
                                  <div className="ag-inspector-row" style={{ fontSize: 11 }}>
                                    <strong>{c.author}</strong>
                                    <span className={`ag-status ${c.delivery ? 'ok' : 'info'}`} style={{ fontSize: 10.5 }}>
                                      {c.delivery ? `Acknowledged by ${c.delivery.paneId}` : 'Saved feedback'}
                                    </span>
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)', lineHeight: 1.45 }}>
                                    {c.body}
                                  </div>
                                  {!c.delivery && canManage && (
                                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                                      <button
                                        type="button"
                                        className="cc-btn cc-btn-primary cc-btn-sm"
                                        disabled={busy || !props.reviewDestination}
                                        onClick={() => void props.onSendCommentToAgent(c)}
                                      >
                                        <Send size={11} />
                                        {props.reviewDestination ? `Send to ${props.reviewDestination.paneId}` : 'Select a session for this plan'}
                                      </button>
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {/* SUB-TAB 2: task.md INTERACTIVE PARALLEL LANE CHECKLIST */}
            {artifactTab === 'tasks' && (
              <>
                {!activePlan ? (
                  <div className="ag-doc-sheet">
                    <div className="ag-doc-head">
                      <ListChecks size={14} style={{ color: 'var(--cc-accent)' }} />
                      <strong>task.md</strong>
                    </div>
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--cc-text-2)' }}>
                      No active orchestration plan selected. Launch a Planning mission to generate a parallel DAG task
                      checklist with 1-click Herdr CLI execution per step.
                    </p>
                  </div>
                ) : (
                  <div className="ag-doc-sheet">
                    <div className="ag-doc-head">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                        <ListChecks size={14} style={{ color: 'var(--cc-accent)' }} />
                        <strong>task.md ({activePlan.steps.length} steps)</strong>
                      </span>
                      <span className="cc-mono" style={{ fontSize: 10.5, color: 'var(--cc-text-3)' }}>
                        {planLanes.length} DAG lane{planLanes.length === 1 ? '' : 's'}
                      </span>
                    </div>

                    {planLanes.map((lane) => (
                      <div key={lane.lane} className="ag-doc-section">
                        <div className="ag-doc-sec-head">
                          <span className="ag-doc-sec-title">Lane {lane.lane}</span>
                          <span className="cc-mono" style={{ fontSize: 10.5, color: 'var(--cc-text-3)' }}>
                            {lane.steps.length} parallel step{lane.steps.length === 1 ? '' : 's'}
                          </span>
                        </div>
                        <div className="ag-kv-list">
                          {lane.steps.map((step) => {
                            const cliId = verticalCliBindings[step.verticalId] || 'claude-code';
                            const cliName = cliById.get(cliId)?.name || cliId;
                            return (
                              <div key={step.id} className="ag-task-step-row">
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                    <span className="cc-mono" style={{ fontSize: 10.5, color: 'var(--cc-accent)' }}>
                                      {step.verticalId}
                                    </span>
                                    <StepStateBadge status={step.status} />
                                  </div>
                                  <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--cc-text)', marginTop: 2 }}>
                                    {step.title}
                                  </div>
                                  <div className="cc-row-meta cc-mono" style={{ marginTop: 1, fontSize: 10.5 }}>
                                    {cliName} · risk={step.riskLevel || 'low'}
                                  </div>
                                </div>
                                {canManage && (
                                  <button
                                    type="button"
                                    className="cc-btn cc-btn-sm"
                                    disabled={busy}
                                    title={`Spawn ${cliName} for ${step.verticalId}`}
                                    onClick={() => void props.onRunStepOnHerdr(step)}
                                  >
                                    <Play size={10} />
                                    Run
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {/* SUB-TAB 3: herdr_evidence.log */}
            {artifactTab === 'evidence' && (
              <>
                {activeSession && (
                  <button
                    type="button"
                    className="cc-btn cc-btn-primary cc-btn-sm"
                    style={{ justifyContent: 'center' }}
                    disabled={busy}
                    onClick={() => void props.onCollectEvidence(activeSession)}
                  >
                    <Terminal size={12} />
                    Collect Structured Evidence ({activeSession.paneId})
                  </button>
                )}

                {activeSession && screenshots.length > 0 && (
                  <section className="ag-inspector-block" aria-label="Browser evidence">
                    <strong>Browser evidence</strong>
                    {screenshots.map(({ file, capturedAt, page, phase, outcome, baseCommitSha }) => (
                      <button key={file} type="button" className="ag-ghost-btn"
                        onClick={() => void window.kepler?.workspaceBrowser?.revealEvidence(activeSession.id, file)}>
                        {phase === 'before' ? 'Before · ' : phase === 'after' ? 'After · ' : ''}
                        {new Date(capturedAt).toLocaleString()} · PNG
                        {outcome && <span>{outcome === 'pass' ? 'Passed' : 'Failed'}</span>}
                        {page && <span>{page}</span>}
                        {baseCommitSha && <span title={baseCommitSha}>Base {baseCommitSha.slice(0, 12)}</span>}
                      </button>
                    ))}
                  </section>
                )}

                {activeSession?.structuredEvidence && (
                  <div className="ag-inspector-block">
                    <div className="ag-inspector-row">
                      <strong style={{ fontSize: 12 }}>Latest Collected Evidence</strong>
                      <span className="ag-status muted">collected</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>
                      {activeSession.structuredEvidence.summary}
                    </div>
                    {activeSession.structuredEvidence.git && (
                      <details className="ag-mission-evidence">
                        <summary>Observed Git state</summary>
                        <code>Base {activeSession.baseCommitSha?.slice(0, 12)}</code>
                        <p>git diff --check · {activeSession.structuredEvidence.git.diffCheckExitCode ?? 'unavailable'}</p>
                        <pre>{[activeSession.structuredEvidence.git.status, activeSession.structuredEvidence.git.trackedDiff]
                          .filter(Boolean).join('\n') || 'No changes in the worktree'}</pre>
                      </details>
                    )}
                    {activeSession.structuredEvidence.attachedToPlanId && (
                      <div className="cc-row-meta" style={{ marginTop: 0 }}>
                        Plan <code className="cc-mono">{activeSession.structuredEvidence.attachedToPlanId}</code>
                      </div>
                    )}
                  </div>
                )}

                {evidenceEntries.length === 0 ? (
                  <div className="ag-doc-sheet">
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--cc-text-2)' }}>
                      No Herdr CLI sessions recorded yet. Spawn a CLI agent or dispatch a plan to inspect redacted PTY
                      evidence logs here.
                    </p>
                  </div>
                ) : (
                  evidenceEntries.map((entry) => (
                    <div key={entry.paneId} className="ag-inspector-block">
                      <div className="ag-inspector-row">
                        <strong className="cc-mono" style={{ fontSize: 11.5 }}>
                          {entry.cliName} · {entry.paneId}
                        </strong>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>{entry.summary}</div>
                      <div className="ag-evidence-code">
                        {entry.lines.map((ln, idx) => (
                          <div key={idx}>{ln}</div>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </>
            )}

            {/* SUB-TAB 4: autonomy_gate */}
            {artifactTab === 'gate' && (
              <>
                <div className="ag-inspector-block">
                  <div className="ag-inspector-row">
                    <strong style={{ fontSize: 12 }}>Portfolio Autonomy Gate</strong>
                    <span className={`ag-status ${toneForStatus(readiness?.status || 'not_yet_proven')}`}>
                      {humanStatus(readiness?.status || 'not_yet_proven')}
                    </span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>{readiness?.summary}</div>
                  {readiness?.criteria.map((c) => (
                    <div key={c.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 7, fontSize: 11.5, paddingTop: 4 }}>
                      {c.met ? (
                        <CheckCircle2 size={13} style={{ color: 'var(--cc-ok)', flexShrink: 0, marginTop: 2 }} />
                      ) : (
                        <AlertTriangle size={13} style={{ color: 'var(--cc-warn)', flexShrink: 0, marginTop: 2 }} />
                      )}
                      <div>
                        <div style={{ fontWeight: 500, color: 'var(--cc-text)' }}>{c.label}</div>
                        <div className="cc-row-meta" style={{ marginTop: 0 }}>{c.detail}</div>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="ag-inspector-block">
                  <strong style={{ fontSize: 12 }}>Recent Portfolio Signals ({signals.length})</strong>
                  {signals.length === 0 ? (
                    <span className="cc-row-meta" style={{ marginTop: 0 }}>
                      No repository signals detected yet.
                    </span>
                  ) : (
                    <div className="ag-kv-list">
                      {signals.slice(0, 6).map((s) => (
                        <div key={s.id} className="ag-kv-row">
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--cc-text)' }}>
                              {s.title.slice(0, 44)}
                            </div>
                            <div className="cc-row-meta" style={{ marginTop: 0 }}>
                              {s.source} · {s.status}
                            </div>
                          </div>
                          <span className={`ag-status ${s.severity === 'critical' || s.severity === 'high' ? 'danger' : 'warn'}`}>
                            {s.severity}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {inspectorTab === 'capabilities' && (
          <>
            <button
              type="button"
              className="cc-btn cc-btn-primary cc-btn-sm"
              style={{ justifyContent: 'center' }}
              disabled={busy || !canGovern}
              onClick={() => void props.onProbeCapabilities()}
            >
              <Activity size={13} />
              Run Live Capability Health Probe
            </button>

            {latestCapabilities ? (
              <>
                <div className="cc-row-meta" style={{ marginTop: 0 }}>
                  Checked {new Date(latestCapabilities.checkedAt).toLocaleTimeString()} ·{' '}
                  <span className="cc-num">
                    {latestCapabilities.connectedCount}/{latestCapabilities.totalCount}
                  </span>{' '}
                  connected
                </div>
                {latestCapabilities.checks.map((chk) => (
                  <div key={chk.id} className="ag-inspector-block">
                    <div className="ag-inspector-row">
                      <strong style={{ fontSize: 12 }}>{chk.name}</strong>
                      <span className={`ag-status ${toneForStatus(chk.status)}`}>{humanStatus(chk.status)}</span>
                    </div>
                    <div className="cc-row-meta cc-mono" style={{ marginTop: 0, fontSize: 11 }}>
                      {chk.endpointOrBinary} · cred={chk.credentialSource} · {chk.latencyMs}ms
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>{chk.detail}</div>
                  </div>
                ))}
              </>
            ) : (
              <div className="ag-inspector-block">
                <div style={{ fontSize: 12, color: 'var(--cc-text-2)' }}>
                  Run a live probe to verify Inkling vLLM/SGLang, OSV-Scanner, Trivy, OTLP Collector, Herdr, EROS, GitHub, and OpenHands.
                </div>
              </div>
            )}

            {canGovern && (
              <>
                <form className="ag-inspector-block" onSubmit={(e) => void props.onSaveModelCreds(e)}>
                  <strong style={{ fontSize: 12 }}>Connect Remote vLLM / SGLang Endpoint</strong>
                  <select
                    aria-label="Model route to configure"
                    className="cc-select"
                    style={{ fontSize: 11.5 }}
                    value={props.credRouteId}
                    onChange={(e) => props.setCredRouteId(e.target.value)}
                  >
                    {modelRoutes.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} ({r.secretSource || 'none'})
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label="Remote vLLM endpoint URL"
                    className="cc-input"
                    style={{ fontSize: 11.5 }}
                    placeholder="https://vllm.autcir.internal:8000"
                    value={props.credEndpoint}
                    onChange={(e) => props.setCredEndpoint(e.target.value)}
                  />
                  <input
                    aria-label="Remote inference API key"
                    type="password"
                    className="cc-input"
                    style={{ fontSize: 11.5 }}
                    placeholder="Bearer API key (sealed server-side)"
                    value={props.credApiKey}
                    onChange={(e) => props.setCredApiKey(e.target.value)}
                  />
                  <button type="submit" className="cc-btn cc-btn-sm" disabled={busy}>
                    Save Sealed Endpoint
                  </button>
                </form>

                <form className="ag-inspector-block" onSubmit={(e) => void props.onSaveOtlpCreds(e)}>
                  <strong style={{ fontSize: 12 }}>OpenTelemetry OTLP Collector</strong>
                  <div className="cc-row-meta" style={{ marginTop: 0 }}>
                    Credential source: {otlpConfig.credentialSource}
                  </div>
                  <input
                    aria-label="OTLP collector endpoint URL"
                    className="cc-input"
                    style={{ fontSize: 11.5 }}
                    placeholder="https://otel.autcir.internal/v1/traces"
                    value={props.otlpEndpointInput}
                    onChange={(e) => props.setOtlpEndpointInput(e.target.value)}
                  />
                  <input
                    aria-label="OTLP authorization header"
                    type="password"
                    className="cc-input"
                    style={{ fontSize: 11.5 }}
                    placeholder="Optional OTLP Authorization header"
                    value={props.otlpHeaderInput}
                    onChange={(e) => props.setOtlpHeaderInput(e.target.value)}
                  />
                  <button type="submit" className="cc-btn cc-btn-sm" disabled={busy}>
                    Save OTLP Config
                  </button>
                </form>
              </>
            )}
          </>
        )}

        {inspectorTab === 'models' && (
          <>
            <div className="ag-inspector-block">
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <FlaskConical size={13} />
                5-Dimension Model Comparison
              </strong>
              <div className="cc-row-meta" style={{ marginTop: 0 }}>
                Inkling-2-Mini remains candidate until a live endpoint beats peers with 100% policy compliance.
              </div>
              <select
                aria-label="Target model role for comparison"
                className="cc-select"
                style={{ fontSize: 12 }}
                value={props.compareRole}
                onChange={(e) => props.setCompareRole(e.target.value as ModelRole)}
              >
                <option value="chief_intelligence">Chief Intelligence</option>
                <option value="coding">Coding</option>
                <option value="security">Security</option>
                <option value="fast_reasoning">Fast Reasoning</option>
                <option value="evaluator">Evaluator</option>
                <option value="vision">Vision</option>
              </select>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="cc-btn cc-btn-primary cc-btn-sm"
                  style={{ flex: 1, justifyContent: 'center' }}
                  disabled={busy || !canGovern}
                  onClick={() => void props.onRunComparison()}
                >
                  Compare Role Models
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => props.setShowAddCandidate((v) => !v)}
                >
                  <Plus size={12} />
                  Add Peer
                </button>
              </div>
            </div>

            {props.showAddCandidate && (
              <form className="ag-inspector-block" onSubmit={(e) => void props.onAddCandidate(e)}>
                <strong style={{ fontSize: 12 }}>Add Competing Candidate ({props.compareRole})</strong>
                <input
                  className="cc-input"
                  style={{ fontSize: 11.5 }}
                  placeholder="Display name (e.g. Qwen3-Coder 32B)"
                  value={props.candName}
                  onChange={(e) => props.setCandName(e.target.value)}
                  required
                />
                <input
                  className="cc-input"
                  style={{ fontSize: 11.5 }}
                  placeholder="Model ID (e.g. Qwen/Qwen3-Coder-32B)"
                  value={props.candModelId}
                  onChange={(e) => props.setCandModelId(e.target.value)}
                  required
                />
                <input
                  className="cc-input"
                  style={{ fontSize: 11.5 }}
                  placeholder="Optional OpenAI-compatible endpoint URL"
                  value={props.candEndpoint}
                  onChange={(e) => props.setCandEndpoint(e.target.value)}
                />
                <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm" disabled={busy}>
                  Add Candidate
                </button>
              </form>
            )}

            {modelComparisons.length === 0 ? (
              <div className="cc-row-meta" style={{ marginTop: 0 }}>
                Run a role comparison to measure Planning, Coding, Security, Tool Calling, and Evaluation.
              </div>
            ) : (
              modelComparisons.slice(0, 4).map((rep) => (
                <div key={rep.id} className="ag-inspector-block">
                  <div className="ag-inspector-row">
                    <strong style={{ fontSize: 12 }}>{rep.targetRole}</strong>
                    <span className={`ag-status ${toneForStatus(rep.selectionDecision)}`}>
                      {humanStatus(rep.selectionDecision)}
                    </span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>{rep.rationale}</div>
                  {rep.candidates.map((c) => (
                    <div key={c.routeId} style={{ paddingTop: 7, borderTop: '1px solid var(--cc-border)', fontSize: 11.5 }}>
                      <div className="ag-inspector-row">
                        <strong className="cc-mono" style={{ fontSize: 11 }}>{c.modelId}</strong>
                        <span className="cc-num" style={{ fontSize: 11, color: 'var(--cc-text-2)' }}>
                          {c.weightedScore}/100 · Policy {c.policyComplianceRate}%
                        </span>
                      </div>
                      <div className="cc-mc-score-bar">
                        <div className="cc-mc-score-fill" style={{ width: `${c.weightedScore}%` }} />
                      </div>
                      <div className="cc-row-meta cc-num" style={{ marginTop: 3 }}>
                        Plan {c.dimensions.planning} · Code {c.dimensions.coding} · Sec {c.dimensions.security} · Tools{' '}
                        {c.dimensions.toolCalling} · Eval {c.dimensions.evaluation}
                      </div>
                      {c.disqualificationReason && (
                        <div className="cc-row-meta" style={{ color: 'var(--cc-warn)' }}>
                          Gate: {c.disqualificationReason}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ))
            )}
          </>
        )}

        {inspectorTab === 'mandates' && (
          <>
            <button
              type="button"
              className="cc-btn cc-btn-primary cc-btn-sm"
              style={{ justifyContent: 'center' }}
              disabled={!canManage}
              onClick={() => props.setShowMandateForm((v) => !v)}
            >
              <Plus size={13} />
              Assign Permanent Mandate
            </button>

            {props.showMandateForm && (
              <form className="ag-inspector-block" onSubmit={(e) => void props.onCreateMandate(e)}>
                <strong style={{ fontSize: 12 }}>Permanent Repository Mandate</strong>
                <select
                  aria-label="Repository for permanent mandate"
                  className="cc-select"
                  style={{ fontSize: 11.5 }}
                  value={props.mandateRepoId}
                  onChange={(e) => props.setMandateRepoId(e.target.value)}
                  required
                >
                  <option value="">Select attached repository...</option>
                  {repositories.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.fullName} ({r.provider})
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Mandate title"
                  className="cc-input"
                  style={{ fontSize: 11.5 }}
                  placeholder="AutCir Standard Continuous Governance"
                  value={props.mandateTitle}
                  onChange={(e) => props.setMandateTitle(e.target.value)}
                />
                <textarea
                  aria-label="Mandate instructions"
                  className="cc-textarea"
                  rows={4}
                  style={{ fontSize: 11.5 }}
                  value={props.mandatePrompt}
                  onChange={(e) => props.setMandatePrompt(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    aria-label="Polling interval seconds"
                    type="number"
                    min={60}
                    className="cc-input"
                    style={{ fontSize: 11.5 }}
                    value={props.mandateInterval}
                    onChange={(e) => props.setMandateInterval(e.target.value)}
                  />
                  <input
                    aria-label="Max cycle budget USD"
                    type="number"
                    min={1}
                    className="cc-input"
                    style={{ fontSize: 11.5 }}
                    value={props.mandateBudget}
                    onChange={(e) => props.setMandateBudget(e.target.value)}
                  />
                </div>
                <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm" disabled={busy}>
                  Activate Permanent Mandate
                </button>
              </form>
            )}

            {mandates.length === 0 ? (
              <div className="cc-row-meta" style={{ marginTop: 0 }}>
                No permanent mandates yet. Attach a repository and assign the AutCir engineering standard mandate.
              </div>
            ) : (
              mandates.map((m) => (
                <div key={m.id} className="ag-inspector-block">
                  <div className="ag-inspector-row">
                    <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <GitBranch size={12} />
                      {m.repositoryFullName}
                    </strong>
                    <span className={`ag-status ${toneForStatus(m.status)}`}>{humanStatus(m.status)}</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>{m.title}</div>
                  <div className="cc-row-meta cc-num" style={{ marginTop: 0 }}>
                    Cycles: {m.cyclesCompleted} · Signals: {m.signalsDetectedTotal} · Completed Loops:{' '}
                    {m.workflowsCompletedTotal} · Budget: ${m.spentBudgetUsd.toFixed(2)}/${m.maxCycleBudgetUsd}
                  </div>
                  {m.lastCycleSummary && (
                    <div style={{ fontSize: 11, color: 'var(--cc-text-3)' }}>{m.lastCycleSummary}</div>
                  )}
                  <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                    <button
                      type="button"
                      className="cc-btn cc-btn-primary cc-btn-sm"
                      disabled={busy || m.status === 'halted_budget'}
                      onClick={() => void props.onRunMandateNow(m.id)}
                    >
                      <Play size={11} />
                      Run Cycle Now
                    </button>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      disabled={busy}
                      onClick={() =>
                        void props.onToggleMandateStatus(m.id, m.status === 'active' ? 'paused' : 'active')
                      }
                    >
                      {m.status === 'active' ? 'Pause' : 'Resume'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {inspectorTab === 'reliability' && daemonState && (
          <div className="ag-inspector-block">
            <div className="ag-inspector-row">
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Server size={13} />
                Headless Continuity Daemon
              </strong>
              <span className={`ag-status ${daemonState.enabled ? 'ok' : 'warn'}`}>
                {daemonState.enabled ? 'Active' : 'Paused'}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--cc-text-2)' }}>
              Continues monitoring mandates even when Electron is closed via standalone worker:{' '}
              <code className="cc-mono">npm run daemon</code>
            </div>
            <div className="ag-kv-list">
              <div className="ag-kv-row">
                <span className="ag-kv-key">Mode</span>
                <span className="ag-kv-val">{daemonState.mode}</span>
              </div>
              <div className="ag-kv-row">
                <span className="ag-kv-key">Worker PID</span>
                <span className="ag-kv-val">{daemonState.workerPid}</span>
              </div>
              <div className="ag-kv-row">
                <span className="ag-kv-key">Tick Interval</span>
                <span className="ag-kv-val">{daemonState.tickIntervalSeconds}s</span>
              </div>
              <div className="ag-kv-row">
                <span className="ag-kv-key">Ticks / Recovered</span>
                <span className="ag-kv-val">
                  {daemonState.ticksCompleted} / {daemonState.recoveredWorkflowsTotal}
                </span>
              </div>
              <div className="ag-kv-row">
                <span className="ag-kv-key">Idempotency Ledger</span>
                <span className="ag-kv-val">{daemonState.processedIdempotencyKeysCount} keys</span>
              </div>
            </div>
            {daemonState.lastRecoverySummary && (
              <div className="cc-row-meta" style={{ marginTop: 0 }}>{daemonState.lastRecoverySummary}</div>
            )}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
              <button
                type="button"
                className="cc-btn cc-btn-primary cc-btn-sm"
                disabled={busy || !canGovern}
                onClick={() => void props.onDaemonControl({ enabled: !daemonState.enabled })}
              >
                {daemonState.enabled ? 'Pause Daemon' : 'Enable Daemon'}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={busy || !canGovern}
                onClick={() => void props.onDaemonControl({ action: 'tick', forceDue: true })}
              >
                <Play size={11} />
                Run Tick
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={busy || !canGovern}
                onClick={() => void props.onCrashRecovery()}
              >
                <Wrench size={11} />
                Reconcile Recovery
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
