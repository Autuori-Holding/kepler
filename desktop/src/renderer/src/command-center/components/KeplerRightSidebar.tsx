import {
  cloneElement,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { backgroundTaskStatus } from '../backgroundTasks';
import { showsWorkflowProperties } from '../rightPanelRules';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  GitBranch,
  Globe,
  Layers,
  LayoutGrid,
  Loader2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  MoreVertical,
  PanelRightClose,
  Play,
  Plus,
  Puzzle,
  Radio,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  Agent,
  AgentRun,
  AgentSkill,
  AutonomousMandate,
  CapabilityActivationSnapshot,
  CapabilityRegistryEntry,
  ClosedLoopWorkflow,
  EngineeringVertical,
  HerdrCliProfile,
  HerdrControlKey,
  HerdrMachine,
  HerdrRuntimeStatus,
  HerdrSession,
  IntegrationPublic,
  ModelRoute,
} from '../../../../shared/commandCenter';
import type { InstalledMcpServer, InstalledPlugin } from '../../../../shared/storeCatalog';
import { humanStatus } from '../agentManagerHelpers';
import { api, streamBrainTurn, type ClientGitWorktree } from '../apiClient';
import type { AdaptiveRightContext, RightSidebarTab } from '../workspaceLayout';
import type { AgentStudioMode } from './AgentVerticalizerModal';

export type RightPanelView = 'home' | 'review' | 'open_file' | 'side_question' | 'subagents' | 'tasks';

export interface KeplerRightSidebarProps {
  open: boolean;
  width: number;
  activeTab: RightSidebarTab;
  centerMode: string;
  browserOpen: boolean;
  workflowsOpened: boolean;
  context: AdaptiveRightContext;
  verticals: EngineeringVertical[];
  verticalCliBindings: Record<string, string>;
  herdrRuntime: HerdrRuntimeStatus | null;
  herdrCatalog: HerdrCliProfile[];
  herdrMachines?: HerdrMachine[];
  herdrSessions?: HerdrSession[];
  workflows?: ClosedLoopWorkflow[];
  mandates?: AutonomousMandate[];
  runs?: AgentRun[];
  integrations: IntegrationPublic[];
  latestCapabilities: CapabilityActivationSnapshot | null;
  skills: AgentSkill[];
  capabilities: CapabilityRegistryEntry[];
  modelRoutes: ModelRoute[];
  storePlugins?: InstalledPlugin[];
  storeMcpServers?: InstalledMcpServer[];
  selectedVerticalId: string;
  busy: boolean;
  canApprove: boolean;
  canManage: boolean;
  canGovern: boolean;
  fullscreen?: boolean;
  requestedPanelView?: RightPanelView;
  panelViewRevision?: number;
  sideQuestionTrigger?: { text: string; rev: number } | null;
  inspectorContent: ReactNode;
  browserContent: ReactNode;
  setWorkflowPropertiesHost: (el: HTMLDivElement | null) => void;
  onChangeTab: (tab: RightSidebarTab) => void;
  onToggleFullscreen?: () => void;
  onClose: () => void;
  onCloseBrowser?: () => void;
  onFocusSession: (session: HerdrSession) => void;
  onCaptureSession: (sessionId: string) => void;
  onCollectEvidence: (session: HerdrSession) => void;
  onStopSession: (sessionId: string) => void;
  onAuthorizeWorkflow: (workflowId: string, decision: 'approved' | 'rejected') => void;
  onOpenBrain: (projectId?: string, sessionId?: string) => void;
  onOpenEditor: (repoPath?: string) => void;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenTerminal: () => void;
  onOpenBrowser?: (url?: string) => void;
  onOpenMarket: () => void;
  onOpenWorkflowOrPlan?: (kind: 'workflow' | 'plan', id: string) => void;
  onTogglePlugin?: (plugin: InstalledPlugin) => Promise<void>;
  onToggleMcpServer?: (server: InstalledMcpServer) => Promise<void>;
  onProbeMcpServer?: (server: InstalledMcpServer) => Promise<void>;
  onOpenParallelGrid?: () => void;
  onSpawnSquad?: () => void;
  onQuickLaunchAgent?: (agent: Agent) => void;
  onOpenAgentStudio: (mode: AgentStudioMode) => void;
  onNavigateView: (view: string) => void;
  onProbeCapabilities: () => void;
  onRefreshAll: () => Promise<void>;
  onRefreshHerdrAndGovernor: () => Promise<void>;
  onToast: (msg: string) => void;
}

interface SideQuestionMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

function normalizeUrlCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/\S*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

export function KeplerRightSidebar({
  open,
  width,
  activeTab,
  centerMode,
  browserOpen,
  workflowsOpened,
  context,
  verticals,
  verticalCliBindings,
  herdrRuntime,
  herdrCatalog,
  herdrMachines = [],
  herdrSessions = [],
  workflows = [],
  mandates = [],
  runs = [],
  integrations: _integrations,
  latestCapabilities: _latestCapabilities,
  skills: _skills,
  capabilities: _capabilities,
  modelRoutes: _modelRoutes,
  storePlugins: _storePlugins = [],
  storeMcpServers: _storeMcpServers = [],
  selectedVerticalId,
  busy,
  canApprove: _canApprove,
  canManage,
  canGovern: _canGovern,
  fullscreen: controlledFullscreen,
  requestedPanelView,
  panelViewRevision,
  sideQuestionTrigger,
  inspectorContent,
  browserContent,
  setWorkflowPropertiesHost,
  onChangeTab,
  onToggleFullscreen,
  onClose,
  onCloseBrowser,
  onFocusSession,
  onCaptureSession,
  onCollectEvidence,
  onStopSession,
  onAuthorizeWorkflow: _onAuthorizeWorkflow,
  onOpenBrain: _onOpenBrain,
  onOpenEditor,
  onOpenFile,
  onOpenTerminal,
  onOpenBrowser,
  onOpenMarket,
  onOpenWorkflowOrPlan,
  onTogglePlugin: _onTogglePlugin,
  onToggleMcpServer: _onToggleMcpServer,
  onProbeMcpServer: _onProbeMcpServer,
  onOpenParallelGrid,
  onSpawnSquad,
  onQuickLaunchAgent,
  onOpenAgentStudio,
  onNavigateView,
  onProbeCapabilities: _onProbeCapabilities,
  onRefreshAll,
  onRefreshHerdrAndGovernor,
  onToast,
}: KeplerRightSidebarProps): ReactElement {
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const isFullscreen = controlledFullscreen ?? localFullscreen;
  const toggleFullscreen = () => {
    if (onToggleFullscreen) onToggleFullscreen();
    else setLocalFullscreen((v) => !v);
  };

  const [panelView, setPanelView] = useState<RightPanelView>('home');
  const [omniQuery, setOmniQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [showAllSubagents, setShowAllSubagents] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);

  const fullscreenBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const lastViewRevRef = useRef<number | undefined>(panelViewRevision);
  const wasOpenRef = useRef(open);

  useEffect(() => {
    if (panelViewRevision !== undefined && panelViewRevision !== lastViewRevRef.current) {
      lastViewRevRef.current = panelViewRevision;
      if (requestedPanelView) {
        setPanelView(requestedPanelView);
      }
    }
  }, [panelViewRevision, requestedPanelView]);

  useEffect(() => {
    if (!open && wasOpenRef.current) {
      setLocalFullscreen(false);
      setMenuOpen(false);
    } else if (open && !wasOpenRef.current && !browserOpen) {
      if (centerMode === 'workflows' || centerMode === 'automations') {
        setPanelView('review');
      } else if (requestedPanelView && panelViewRevision !== lastViewRevRef.current) {
        setPanelView(requestedPanelView);
      } else {
        setPanelView('home');
      }
    }
    wasOpenRef.current = open;
  }, [open, browserOpen, centerMode, requestedPanelView, panelViewRevision]);

  useEffect(() => {
    if ((centerMode === 'workflows' || centerMode === 'automations') && activeTab === 'inspector') {
      setPanelView('review');
    }
  }, [centerMode, activeTab]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [menuOpen]);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (onToggleFullscreen) onToggleFullscreen();
        else setLocalFullscreen(false);
        requestAnimationFrame(() => fullscreenBtnRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen, onToggleFullscreen]);

  // Workspace Files state (for Omni-Bar search & Open File view)
  const currentProjectId = context.currentProject?.id;
  const currentRepoId = context.primaryRepo?.id;
  const [workspaceFiles, setWorkspaceFiles] = useState<Array<{ path: string; size: number }>>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesAttached, setFilesAttached] = useState(true);
  const [fileFilter, setFileFilter] = useState('');

  useEffect(() => {
    const shouldFetch =
      open && (panelView === 'open_file' || (panelView === 'home' && omniQuery.trim().length >= 2));
    if (!shouldFetch) return;
    let active = true;
    setFilesLoading(true);
    void api
      .getWorkspaceFiles(currentProjectId, currentRepoId)
      .then((res) => {
        if (!active) return;
        setFilesAttached(res.attached !== false);
        setWorkspaceFiles(res.files ?? []);
      })
      .catch(() => {
        if (!active) return;
        setWorkspaceFiles([]);
      })
      .finally(() => {
        if (active) setFilesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, panelView, omniQuery, currentProjectId, currentRepoId]);

  // Ephemeral Side Question state (real Kepler Central Brain query without polluting main conversation)
  const [sideQInput, setSideQInput] = useState('');
  const [sideQMessages, setSideQMessages] = useState<SideQuestionMessage[]>([]);
  const [sideQStreaming, setSideQStreaming] = useState(false);
  const [sideQLiveDelta, setSideQLiveDelta] = useState('');
  const [sideQSessionId, setSideQSessionId] = useState<string | null>(null);
  const sideQAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      sideQAbortRef.current?.abort();
    };
  }, []);

  const lastSideQRevRef = useRef<number>(0);
  useEffect(() => {
    if (!sideQuestionTrigger || sideQuestionTrigger.rev === lastSideQRevRef.current) return;
    lastSideQRevRef.current = sideQuestionTrigger.rev;
    if (sideQuestionTrigger.text.trim()) {
      void askSideQuestion(sideQuestionTrigger.text);
    } else {
      setPanelView('side_question');
    }
  }, [sideQuestionTrigger]);

  async function askSideQuestion(questionText: string): Promise<void> {
    const trimmed = questionText.trim();
    if (!trimmed || sideQStreaming) return;
    setSideQInput('');
    setPanelView('side_question');
    setSideQMessages((prev) => [...prev, { id: `sq-u-${Date.now()}`, role: 'user', content: trimmed }]);
    setSideQStreaming(true);
    setSideQLiveDelta('');

    try {
      let sid = sideQSessionId;
      if (!sid) {
        const created = await api.createBrainSession({
          title: `Side Question · ${trimmed.slice(0, 42)}`,
          projectId: currentProjectId,
        });
        sid = created.session.id;
        setSideQSessionId(sid);
      }

      sideQAbortRef.current?.abort();
      const ctrl = new AbortController();
      sideQAbortRef.current = ctrl;

      await streamBrainTurn(
        {
          sessionId: sid,
          prompt: trimmed,
          projectId: currentProjectId,
          repositoryId: currentRepoId,
          verticalId: selectedVerticalId || undefined,
          mode: 'plan',
          includeBestPractices: true,
        },
        {
          onDelta: (delta) => setSideQLiveDelta((prev) => prev + delta),
          onDone: (turn) => {
            setSideQLiveDelta('');
            setSideQMessages((prev) => [
              ...prev,
              { id: turn.id || `sq-a-${Date.now()}`, role: 'assistant', content: turn.content },
            ]);
            setSideQStreaming(false);
          },
          onError: (errMsg) => {
            setSideQLiveDelta('');
            setSideQMessages((prev) => [
              ...prev,
              { id: `sq-e-${Date.now()}`, role: 'assistant', content: `Error: ${errMsg}` },
            ]);
            setSideQStreaming(false);
          },
        },
        ctrl.signal,
      );
      setSideQStreaming(false);
    } catch (err) {
      setSideQLiveDelta('');
      setSideQMessages((prev) => [
        ...prev,
        {
          id: `sq-e-${Date.now()}`,
          role: 'assistant',
          content: err instanceof Error ? err.message : 'Side question failed.',
        },
      ]);
      setSideQStreaming(false);
    }
  }

  // Herdr Subagent Management state
  const [showSpawnForm, setShowSpawnForm] = useState(false);
  const [showCliMatrix, setShowCliMatrix] = useState(false);
  const [spawnVerticalId, setSpawnVerticalId] = useState<string>(selectedVerticalId || verticals[0]?.id || '');
  const [spawnCliId, setSpawnCliId] = useState<string>(
    verticalCliBindings[selectedVerticalId || verticals[0]?.id || ''] || 'claude-code',
  );
  const [spawnMachineId, setSpawnMachineId] = useState<string>('');
  const [spawnAgentId, setSpawnAgentId] = useState<string>('');
  const [spawnPrompt, setSpawnPrompt] = useState('');
  const [spawning, setSpawning] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [broadcastInput, setBroadcastInput] = useState('');
  const [broadcasting, setBroadcasting] = useState(false);
  const [paneInputs, setPaneInputs] = useState<Record<string, string>>({});
  const [sendingPaneId, setSendingPaneId] = useState<string | null>(null);
  const [expandedPaneId, setExpandedPaneId] = useState<string | null>(null);

  // Isolated Git Worktrees
  const [showWorktrees, setShowWorktrees] = useState(false);
  const [worktrees, setWorktrees] = useState<ClientGitWorktree[]>([]);
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const [inspectingWtPath, setInspectingWtPath] = useState<string | null>(null);
  const [inspectedWorktreeDiff, setInspectedWorktreeDiff] = useState<{
    path: string;
    branch: string;
    mainBranch: string;
    status: string;
    diff: string;
    commitCount: number;
  } | null>(null);

  useEffect(() => {
    if (!showWorktrees || panelView !== 'subagents') return;
    let active = true;
    void api
      .listWorkspaceWorktrees(currentProjectId)
      .then((res) => {
        if (active) setWorktrees(res.worktrees ?? []);
      })
      .catch(() => {
        if (active) setWorktrees([]);
      });
    return () => {
      active = false;
    };
  }, [showWorktrees, panelView, currentProjectId]);

  useEffect(() => {
    if (selectedVerticalId) {
      setSpawnVerticalId(selectedVerticalId);
      const bound = verticalCliBindings[selectedVerticalId];
      if (bound) setSpawnCliId(bound);
    }
  }, [selectedVerticalId, verticalCliBindings]);

  async function handleCreateWorktree(e: FormEvent): Promise<void> {
    e.preventDefault();
    const branch = worktreeBranch.trim();
    if (!branch) return;
    setWorktreeBusy(true);
    try {
      const res = await api.createWorkspaceWorktree(branch, currentProjectId);
      setWorktreeBranch('');
      const listed = await api.listWorkspaceWorktrees(currentProjectId);
      setWorktrees(listed.worktrees ?? []);
      onToast(`Created isolated worktree "${res.worktree.branch}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create worktree');
    } finally {
      setWorktreeBusy(false);
    }
  }

  async function handleInspectWorktreeDiff(wtPath: string, branch: string): Promise<void> {
    if (inspectedWorktreeDiff?.path === wtPath) {
      setInspectedWorktreeDiff(null);
      return;
    }
    setInspectingWtPath(wtPath);
    try {
      const res = await api.getWorkspaceWorktreeDiff(wtPath, currentProjectId);
      setInspectedWorktreeDiff({
        path: wtPath,
        branch: res.branch || branch,
        mainBranch: res.mainBranch || 'main',
        status: res.status || '',
        diff: res.diff || '',
        commitCount: res.commitCount ?? 0,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to inspect worktree diff');
    } finally {
      setInspectingWtPath(null);
    }
  }

  async function handleMergeWorktree(wtPath: string, branch: string): Promise<void> {
    setWorktreeBusy(true);
    try {
      const res = await api.mergeWorkspaceWorktree(wtPath, undefined, currentProjectId);
      if (inspectedWorktreeDiff?.path === wtPath) setInspectedWorktreeDiff(null);
      const listed = await api.listWorkspaceWorktrees(currentProjectId);
      setWorktrees(listed.worktrees ?? []);
      await onRefreshAll();
      onToast(`Merged "${res.mergedBranch || branch}" into "${res.mainBranch}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to merge worktree branch');
    } finally {
      setWorktreeBusy(false);
    }
  }

  async function handleRemoveWorktree(wtPath: string, branch: string): Promise<void> {
    setWorktreeBusy(true);
    try {
      await api.removeWorkspaceWorktree(wtPath, currentProjectId);
      if (inspectedWorktreeDiff?.path === wtPath) setInspectedWorktreeDiff(null);
      const listed = await api.listWorkspaceWorktrees(currentProjectId);
      setWorktrees(listed.worktrees ?? []);
      onToast(`Removed worktree "${branch}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove worktree');
    } finally {
      setWorktreeBusy(false);
    }
  }

  async function handleQuickSpawnPane(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!canManage) return;
    setSpawning(true);
    try {
      const targetVertical = verticals.find((v) => v.id === spawnVerticalId);
      const targetCli = herdrCatalog.find((c) => c.id === spawnCliId);
      const targetAgent = context.projectAgents.find((a) => a.id === spawnAgentId);
      const res = await api.spawnHerdrSession({
        title: spawnPrompt.trim()
          ? spawnPrompt.trim().slice(0, 72)
          : `${targetAgent?.name || targetVertical?.code || 'Agent'} · ${targetCli?.name || spawnCliId}`,
        cliId: spawnCliId || targetAgent?.preferredCliId || 'claude-code',
        agentId: spawnAgentId || undefined,
        machineId: spawnMachineId || undefined,
        projectId: context.currentProject?.id,
        repositoryId: context.primaryRepo?.id,
        verticalId: spawnVerticalId || undefined,
        initialPrompt: spawnPrompt.trim() || undefined,
      });
      setSpawnPrompt('');
      setShowSpawnForm(false);
      await onRefreshHerdrAndGovernor();
      onFocusSession(res.session);
      onToast(`Spawned ${res.session.cliName} pane (${res.session.paneId})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to spawn Herdr pane');
    } finally {
      setSpawning(false);
    }
  }

  async function handleReconcilePanes(): Promise<void> {
    setReconciling(true);
    try {
      const res = await api.reconcileHerdrSessions({ projectId: context.currentProject?.id });
      await onRefreshHerdrAndGovernor();
      onToast(res.result.detail);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to reconcile Herdr panes');
    } finally {
      setReconciling(false);
    }
  }

  async function handleSendPaneKey(session: HerdrSession, key: HerdrControlKey): Promise<void> {
    setSendingPaneId(session.id);
    try {
      const res = await api.sendHerdrKeys(session.id, key);
      await onRefreshHerdrAndGovernor();
      onToast(res.ok ? `Sent [${key}] to ${session.paneId}` : res.detail);
    } catch (err) {
      onToast(err instanceof Error ? err.message : `Failed to send ${key}`);
    } finally {
      setSendingPaneId(null);
    }
  }

  async function handleSplitPane(session: HerdrSession): Promise<void> {
    setSendingPaneId(session.id);
    try {
      const res = await api.splitHerdrPane(session.id, 'right');
      await onRefreshHerdrAndGovernor();
      onToast(res.ok ? `Split pane created (${res.splitPaneId || 'companion'})` : res.detail);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to split pane');
    } finally {
      setSendingPaneId(null);
    }
  }

  async function handleBroadcastAll(e: FormEvent): Promise<void> {
    e.preventDefault();
    const text = broadcastInput.trim();
    const targets = context.activeSessions.filter((s) => s.state !== 'stopped');
    if (!text || targets.length === 0) return;
    setBroadcasting(true);
    try {
      await Promise.all(targets.map((s) => api.sendHerdrSessionPrompt(s.id, text)));
      setBroadcastInput('');
      await onRefreshHerdrAndGovernor();
      onToast(`Broadcasted to ${targets.length} active Herdr pane${targets.length === 1 ? '' : 's'}.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Broadcast failed');
    } finally {
      setBroadcasting(false);
    }
  }

  async function handleQuickSendPane(e: FormEvent, session: HerdrSession): Promise<void> {
    e.preventDefault();
    const text = (paneInputs[session.id] || '').trim();
    if (!text) return;
    setSendingPaneId(session.id);
    try {
      await api.sendHerdrSessionPrompt(session.id, text);
      setPaneInputs((prev) => ({ ...prev, [session.id]: '' }));
      await onRefreshHerdrAndGovernor();
      onToast(`Sent to ${session.paneId}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to send input to pane');
    } finally {
      setSendingPaneId(null);
    }
  }

  // Derive Subagents list (live/stopped Herdr sessions + custom registered agents)
  type SubagentEntry = {
    id: string;
    label: string;
    status: 'running' | 'failed' | 'done' | 'ready';
    kind: 'session' | 'agent';
    session?: HerdrSession;
    agent?: Agent;
  };

  const subagentEntries = useMemo<SubagentEntry[]>(() => {
    const entries: SubagentEntry[] = [];
    const seenSessionIds = new Set<string>();
    const allSessions = [...context.activeSessions, ...herdrSessions];
    for (const s of allSessions) {
      if (seenSessionIds.has(s.id)) continue;
      seenSessionIds.add(s.id);
      if (currentProjectId && s.projectId && s.projectId !== currentProjectId) continue;
      entries.push({
        id: `sess-${s.id}`,
        label: s.title || `${s.cliName} · ${s.paneId}`,
        status: s.state === 'running' || s.state === 'awaiting_input' ? 'running' : s.state === 'failed' ? 'failed' : 'done',
        kind: 'session',
        session: s,
      });
    }
    for (const ag of context.projectAgents) {
      entries.push({
        id: `agent-${ag.id}`,
        label: ag.name,
        status: ag.status === 'running' ? 'running' : ag.status === 'error' ? 'failed' : 'ready',
        kind: 'agent',
        agent: ag,
      });
    }
    return entries;
  }, [context.activeSessions, herdrSessions, context.projectAgents, currentProjectId]);

  // Derive Background Tasks list (real workflows, runs, mandates, tasks)
  type BackgroundTaskEntry = {
    id: string;
    label: string;
    status: 'running' | 'failed' | 'done';
    actionKind: 'workflow' | 'session' | 'automations';
    targetId?: string;
    session?: HerdrSession;
  };

  const backgroundTasks = useMemo<BackgroundTaskEntry[]>(() => {
    const list: BackgroundTaskEntry[] = [];
    const seen = new Set<string>();

    const allRuns = runs.length > 0 ? runs : context.projectRuns;
    for (const r of allRuns) {
      if (currentProjectId && r.projectId && r.projectId !== currentProjectId) continue;
      const key = `run-${r.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: key,
        label: r.summary || `Agent Run ${r.id}`,
        status: r.status === 'running' || r.status === 'queued' ? 'running' : r.status === 'failed' ? 'failed' : 'done',
        actionKind: 'automations',
      });
    }

    for (const wf of workflows) {
      if (currentProjectId && wf.projectId && wf.projectId !== currentProjectId) continue;
      const key = `wf-${wf.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: key,
        label: wf.title,
        status:
          wf.currentStage === 'failed'
            ? 'failed'
            : wf.currentStage === 'completed' || wf.currentStage === 'memory_updated'
              ? 'done'
              : 'running',
        actionKind: 'workflow',
        targetId: wf.id,
      });
    }

    for (const m of mandates) {
      const key = `mandate-${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: key,
        label: m.title || m.repositoryFullName,
        status: m.status === 'halted_budget' ? 'failed' : m.status === 'active' ? 'running' : 'done',
        actionKind: 'automations',
      });
    }

    for (const t of context.projectTasks) {
      const key = `task-${t.id}`;
      const status = backgroundTaskStatus(t.status);
      if (!status || seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: key,
        label: t.title,
        status,
        actionKind: 'automations',
      });
    }

    return list;
  }, [runs, context.projectRuns, workflows, mandates, context.projectTasks, currentProjectId]);

  const queryNorm = omniQuery.trim().toLowerCase();

  const launcherActions = useMemo(
    () => [
      {
        id: 'review',
        label: 'Review',
        icon: FileText,
        onSelect: () => {
          onChangeTab('inspector');
          setPanelView('review');
        },
      },
      {
        id: 'open_file',
        label: 'Open File',
        icon: FileCode2,
        onSelect: () => {
          setFileFilter(omniQuery);
          setPanelView('open_file');
        },
      },
      {
        id: 'terminal',
        label: 'Terminal',
        icon: Terminal,
        onSelect: () => onOpenTerminal(),
      },
      {
        id: 'browser',
        label: 'Browser',
        icon: Globe,
        onSelect: () => {
          if (onOpenBrowser) onOpenBrowser();
          else onToast('Browser surface unavailable.');
        },
      },
      {
        id: 'side_question',
        label: 'Side Question',
        icon: MessageSquarePlus,
        onSelect: () => setPanelView('side_question'),
      },
      {
        id: 'plugins',
        label: 'Plugins',
        icon: Puzzle,
        hasChevron: true,
        onSelect: () => onOpenMarket(),
      },
    ],
    [onChangeTab, onOpenTerminal, onOpenBrowser, onOpenMarket, onToast, omniQuery],
  );

  const filteredActions = useMemo(
    () => (queryNorm ? launcherActions.filter((a) => a.label.toLowerCase().includes(queryNorm)) : launcherActions),
    [launcherActions, queryNorm],
  );

  const filteredSubagents = useMemo(
    () => (queryNorm ? subagentEntries.filter((s) => s.label.toLowerCase().includes(queryNorm)) : subagentEntries),
    [subagentEntries, queryNorm],
  );

  const filteredTasks = useMemo(
    () => (queryNorm ? backgroundTasks.filter((t) => t.label.toLowerCase().includes(queryNorm)) : backgroundTasks),
    [backgroundTasks, queryNorm],
  );

  const matchedFiles = useMemo(() => {
    const q = (panelView === 'open_file' ? fileFilter : omniQuery).trim().toLowerCase();
    const source = workspaceFiles;
    if (!q) return source.slice(0, 60);
    return source.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 60);
  }, [workspaceFiles, panelView, fileFilter, omniQuery]);

  const handleOmniSubmit = (e: FormEvent) => {
    e.preventDefault();
    const raw = omniQuery.trim();
    if (!raw) return;

    const urlCandidate = normalizeUrlCandidate(raw);
    if (urlCandidate) {
      setOmniQuery('');
      if (onOpenBrowser) {
        onOpenBrowser(urlCandidate);
      }
      return;
    }

    if (filteredActions.length === 1) {
      filteredActions[0].onSelect();
      return;
    }

    if (matchedFiles.length > 0 && raw.includes('.')) {
      const firstFile = matchedFiles[0];
      if (onOpenFile) onOpenFile(firstFile.path);
      else onOpenEditor(context.primaryRepo?.localPath);
      return;
    }

    if (filteredSubagents.length === 1 && filteredSubagents[0].session) {
      setExpandedPaneId(filteredSubagents[0].session.id);
      setPanelView('subagents');
      return;
    }

    setOmniQuery('');
    void askSideQuestion(raw);
  };

  if (browserOpen && open) {
    const enhancedBrowser = isValidElement(browserContent)
      ? cloneElement(
          browserContent as ReactElement<{
            isFullscreen?: boolean;
            onToggleFullscreen?: () => void;
            onBackToLauncher?: () => void;
          }>,
          {
            isFullscreen,
            onToggleFullscreen: toggleFullscreen,
            onBackToLauncher: () => {
              if (onCloseBrowser) onCloseBrowser();
              setPanelView('home');
            },
          },
        )
      : browserContent;

    return (
      <aside
        className={`kp-right kp-ag-right open kp-ag-right-browser${isFullscreen ? ' is-fullscreen' : ''}`}
        style={{ width: isFullscreen ? '100%' : width }}
        aria-label="Kepler Embedded Browser"
      >
        {enhancedBrowser}
      </aside>
    );
  }

  const activeVertical = verticals.find((v) => v.id === selectedVerticalId) ?? verticals[0];
  const activeCliId = (activeVertical ? verticalCliBindings[activeVertical.id] : undefined) || 'claude-code';
  const activeCliProfile = herdrCatalog.find((c) => c.id === activeCliId);
  const showWorkflowProperties = showsWorkflowProperties({ workflowsOpened, centerMode, panelView });

  const visibleSubagents = showAllSubagents || queryNorm ? filteredSubagents : filteredSubagents.slice(0, 4);
  const visibleTasks = showAllTasks || queryNorm ? filteredTasks : filteredTasks.slice(0, 4);

  const subviewTitle =
    panelView === 'review'
      ? 'Review'
      : panelView === 'open_file'
        ? 'Open File'
        : panelView === 'side_question'
          ? 'Side Question'
          : panelView === 'subagents'
            ? `Subagents (${subagentEntries.length})`
            : panelView === 'tasks'
              ? `Background Tasks (${backgroundTasks.length})`
              : '';

  return (
    <aside
      className={`kp-right kp-ag-right ${open ? 'open' : 'collapsed'}${isFullscreen ? ' is-fullscreen' : ''}`}
      style={{ width: open ? (isFullscreen ? '100%' : width) : 0 }}
      aria-hidden={!open}
      aria-label="Kepler Right Panel"
    >
      {/* Top Micro-Chrome: Hidden clutter on Home, crisp < Back on Subviews */}
      <div className={`kp-ag-right-top ${panelView === 'home' ? 'is-home' : ''}`}>
        {panelView !== 'home' ? (
          <div className="kp-ag-right-top-left">
            <button
              type="button"
              className="kp-ag-right-back"
              onClick={() => setPanelView('home')}
              aria-label={`${subviewTitle}, back to the panel launcher`}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{subviewTitle}</span>
            </button>
          </div>
        ) : (
          <span />
        )}

        <div className="kp-ag-right-top-actions">
          <button
            ref={fullscreenBtnRef}
            type="button"
            className="ag-icon-btn"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? 'Exit fullscreen panel' : 'Maximize panel'}
            aria-pressed={isFullscreen}
            title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Maximize panel'}
          >
            {isFullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="ag-icon-btn"
            onClick={() => {
              setLocalFullscreen(false);
              onClose();
            }}
            aria-label="Close right panel"
            title="Close panel (Cmd+.)"
          >
            <PanelRightClose size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Workflow Properties Portal Host (Automations Workflow Studio) */}
      {workflowsOpened && (
        <div
          className="kp-right-scroll kepler-properties-dock"
          hidden={!showWorkflowProperties}
          ref={setWorkflowPropertiesHost}
        />
      )}

      {/* VIEW 1: ANTIGRAVITY LAUNCHER HOME */}
      {panelView === 'home' && !showWorkflowProperties && (
        <div className="kp-ag-launcher-scroll">
          <div className="kp-ag-launcher">
            {/* Pill Search / URL Omni-Bar + More Menu */}
            <div className="kp-ag-omni-row" ref={menuRef}>
              <form className="kp-ag-omni-pill cc-ring-host" onSubmit={handleOmniSubmit}>
                <Search size={15} className="kp-ag-omni-ico" aria-hidden="true" />
                <input
                  type="text"
                  aria-label="Search or enter a URL"
                  placeholder="Search or enter a URL"
                  value={omniQuery}
                  onChange={(e) => setOmniQuery(e.target.value)}
                />
                {omniQuery && (
                  <button
                    type="button"
                    className="kp-ag-omni-clear"
                    aria-label="Clear search"
                    onClick={() => setOmniQuery('')}
                  >
                    <X size={13} />
                  </button>
                )}
              </form>

              <button
                type="button"
                className={`kp-ag-omni-more ${menuOpen ? 'active' : ''}`}
                aria-label="More workspace panel actions"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <MoreVertical size={15} aria-hidden="true" />
              </button>

              {menuOpen && (
                <div
                  className="ag-menu-popover"
                  style={{ right: 0, left: 'auto', top: 'calc(100% + 6px)', minWidth: 224 }}
                  role="menu"
                >
                  <div className="ag-menu-head">Right Panel Actions</div>
                  <button
                    type="button"
                    className="ag-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onChangeTab('inspector');
                      setPanelView('review');
                    }}
                  >
                    <span>Review &amp; Artifacts</span>
                    <FileText size={13} />
                  </button>
                  <button
                    type="button"
                    className="ag-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      setPanelView('subagents');
                    }}
                  >
                    <span>Manage Subagents &amp; Worktrees</span>
                    <Bot size={13} />
                  </button>
                  {canManage && onSpawnSquad && (
                    <button
                      type="button"
                      className="ag-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        onSpawnSquad();
                      }}
                    >
                      <span>Spawn 3-Agent Squad</span>
                      <Zap size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="ag-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenAgentStudio('agent');
                    }}
                  >
                    <span>New Custom Agent</span>
                    <Sparkles size={13} />
                  </button>
                  <div className="ag-menu-divider" />
                  <button
                    type="button"
                    className="ag-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onNavigateView('approvals');
                    }}
                  >
                    <span>
                      Approvals
                      {context.totalPendingApprovals > 0 ? ` (${context.totalPendingApprovals})` : ''}
                    </span>
                    <ShieldCheck size={13} />
                  </button>
                </div>
              )}
            </div>

            {/* 6 Clean Borderless Antigravity Actions */}
            {filteredActions.length > 0 && (
              <nav className="kp-ag-launcher-actions" aria-label="Workspace quick actions">
                {filteredActions.map((act) => {
                  const Icon = act.icon;
                  return (
                    <button
                      key={act.id}
                      type="button"
                      className="kp-ag-launcher-row"
                      onClick={act.onSelect}
                    >
                      <span className="kp-ag-launcher-row-left">
                        <Icon size={15} aria-hidden="true" />
                        <span>{act.label}</span>
                      </span>
                      {act.hasChevron && (
                        <ChevronRight size={14} className="kp-ag-launcher-chev" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </nav>
            )}

            {/* Instant Workspace File Matches when typing in Omni-Bar */}
            {queryNorm.length >= 2 && matchedFiles.length > 0 && (
              <section className="kp-ag-launcher-group" aria-label="Matching workspace files">
                <div className="kp-ag-launcher-head">
                  <span className="kp-ag-launcher-title">Files</span>
                  <span className="kp-ag-count-chip">{matchedFiles.length}</span>
                </div>
                <div className="kp-ag-launcher-list">
                  {matchedFiles.slice(0, 4).map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      className="kp-ag-launcher-subrow"
                      onClick={() => {
                        if (onOpenFile) onOpenFile(file.path);
                        else onOpenEditor(context.primaryRepo?.localPath);
                      }}
                    >
                      <FileCode2 size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                      <span className="kp-ag-truncate">{file.path}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Subagents Group (4 clean rows + See all) */}
            <section className="kp-ag-launcher-group" aria-label="Subagents">
              <div className="kp-ag-launcher-head">
                <div className="kp-ag-launcher-title-row">
                  <span className="kp-ag-launcher-title">Subagents</span>
                  <span className="kp-ag-count-chip">{filteredSubagents.length}</span>
                </div>
                <div className="kp-ag-launcher-head-hover">
                  {canManage && (
                    <button
                      type="button"
                      className="kp-ag-text-micro"
                      onClick={() => {
                        setShowSpawnForm(true);
                        setPanelView('subagents');
                      }}
                    >
                      + Spawn
                    </button>
                  )}
                  <button
                    type="button"
                    className="kp-ag-text-micro"
                    onClick={() => setPanelView('subagents')}
                  >
                    Manage
                  </button>
                </div>
              </div>

              {visibleSubagents.length === 0 ? (
                <button
                  type="button"
                  className="kp-ag-launcher-subrow muted"
                  onClick={() => {
                    setShowSpawnForm(true);
                    setPanelView('subagents');
                  }}
                >
                  <Plus size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                  <span>No active subagents — click to spawn on Herdr</span>
                </button>
              ) : (
                <div className="kp-ag-launcher-list">
                  {visibleSubagents.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="kp-ag-launcher-subrow"
                      onClick={() => {
                        if (item.session) {
                          setExpandedPaneId(item.session.id);
                          setPanelView('subagents');
                        } else if (item.agent && canManage && onQuickLaunchAgent) {
                          onQuickLaunchAgent(item.agent);
                        } else {
                          setPanelView('subagents');
                        }
                      }}
                    >
                      {item.status === 'running' ? (
                        <Loader2 size={14} className="kp-ag-subrow-ico kp-spin live" aria-hidden="true" />
                      ) : item.status === 'failed' ? (
                        <AlertCircle size={14} className="kp-ag-subrow-ico danger" aria-hidden="true" />
                      ) : (
                        <CheckCircle2 size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                      )}
                      <span className="kp-ag-truncate">{item.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {(filteredSubagents.length > 4 || showAllSubagents) && (
                <div className="kp-ag-launcher-more-row">
                  <button
                    type="button"
                    className="kp-ag-see-all"
                    onClick={() => setShowAllSubagents((v) => !v)}
                  >
                    {showAllSubagents ? 'Show less' : 'See all'}
                  </button>
                  {showAllSubagents && (
                    <button
                      type="button"
                      className="kp-ag-see-all"
                      onClick={() => setPanelView('subagents')}
                    >
                      Open Herdr console
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* Background Tasks Group (4 clean rows + See all) */}
            <section className="kp-ag-launcher-group" aria-label="Background Tasks">
              <div className="kp-ag-launcher-head">
                <div className="kp-ag-launcher-title-row">
                  <span className="kp-ag-launcher-title">Background Tasks</span>
                  <span className="kp-ag-count-chip">{filteredTasks.length}</span>
                </div>
                <div className="kp-ag-launcher-head-hover">
                  <button
                    type="button"
                    className="kp-ag-text-micro"
                    onClick={() => setPanelView('tasks')}
                  >
                    Inspect
                  </button>
                </div>
              </div>

              {visibleTasks.length === 0 ? (
                <button
                  type="button"
                  className="kp-ag-launcher-subrow muted"
                  onClick={() => onNavigateView('automations')}
                >
                  <Terminal size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                  <span>No background tasks yet — view Automations</span>
                </button>
              ) : (
                <div className="kp-ag-launcher-list">
                  {visibleTasks.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      className="kp-ag-launcher-subrow"
                      onClick={() => {
                        if (task.actionKind === 'workflow' && task.targetId && onOpenWorkflowOrPlan) {
                          onOpenWorkflowOrPlan('workflow', task.targetId);
                        } else if (task.session) {
                          onFocusSession(task.session);
                        } else {
                          onNavigateView('automations');
                        }
                      }}
                    >
                      {task.status === 'failed' ? (
                        <XCircle size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                      ) : (
                        <Terminal size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                      )}
                      <span className="kp-ag-truncate">{task.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {(filteredTasks.length > 4 || showAllTasks) && (
                <div className="kp-ag-launcher-more-row">
                  <button
                    type="button"
                    className="kp-ag-see-all"
                    onClick={() => setShowAllTasks((v) => !v)}
                  >
                    {showAllTasks ? 'Show less' : 'See all'}
                  </button>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* VIEW 2: REVIEW & ARTIFACTS INSPECTOR */}
      {panelView === 'review' && !showWorkflowProperties && (
        <div className="kp-right-inspector-host">{inspectorContent}</div>
      )}

      {/* VIEW 3: OPEN WORKSPACE FILE FINDER */}
      {panelView === 'open_file' && (
        <div className="kp-ag-subview">
          <div className="kp-ag-subview-search">
            <Search size={14} className="kp-ag-omni-ico" aria-hidden="true" />
            <input
              type="text"
              placeholder="Filter workspace files by path…"
              aria-label="Filter workspace files"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              autoFocus
            />
            {fileFilter && (
              <button type="button" className="kp-ag-omni-clear" onClick={() => setFileFilter('')}>
                <X size={12} />
              </button>
            )}
          </div>

          <div className="kp-ag-subview-scroll">
            {filesLoading ? (
              <div className="kp-ag-subview-empty">
                <Loader2 size={15} className="kp-spin" />
                <span>Indexing workspace files…</span>
              </div>
            ) : !filesAttached ? (
              <div className="kp-ag-subview-empty">
                <span>No local repository attached yet.</span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => onOpenEditor(context.primaryRepo?.localPath)}
                >
                  Open Code Editor
                </button>
              </div>
            ) : matchedFiles.length === 0 ? (
              <div className="kp-ag-subview-empty">No matching files found.</div>
            ) : (
              <div className="kp-ag-launcher-list">
                {matchedFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="kp-ag-launcher-subrow"
                    onClick={() => {
                      if (onOpenFile) onOpenFile(file.path);
                      else onOpenEditor(context.primaryRepo?.localPath);
                    }}
                  >
                    <FileCode2 size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                    <span className="kp-ag-truncate" style={{ flex: 1, textAlign: 'left' }}>
                      {file.path}
                    </span>
                    <span className="kp-ag-subrow-meta cc-mono">
                      {file.size >= 1024 ? `${(file.size / 1024).toFixed(1)}K` : `${file.size}B`}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 4: EPHEMERAL SIDE QUESTION (CENTRAL BRAIN QA) */}
      {panelView === 'side_question' && (
        <div className="kp-ag-subview">
          <div className="kp-ag-sideq-head">
            <span className="kp-ag-sideq-hint">
              Ask quick workspace questions without interrupting the main thread.
            </span>
            {sideQMessages.length > 0 && (
              <button
                type="button"
                className="kp-ag-see-all"
                onClick={() => {
                  sideQAbortRef.current?.abort();
                  setSideQMessages([]);
                  setSideQLiveDelta('');
                  setSideQSessionId(null);
                  setSideQStreaming(false);
                }}
              >
                Clear
              </button>
            )}
          </div>

          <div className="kp-ag-sideq-scroll">
            {sideQMessages.length === 0 && !sideQStreaming ? (
              <div className="kp-ag-subview-empty">
                <MessageSquarePlus size={18} style={{ color: 'var(--cc-text-3)' }} />
                <span>Ask about any file, symbol, git status, or error in this project.</span>
              </div>
            ) : (
              <>
                {sideQMessages.map((msg) => (
                  <div key={msg.id} className={`kp-ag-sideq-msg ${msg.role}`}>
                    <div className="kp-ag-sideq-role">{msg.role === 'user' ? 'You' : 'Kepler'}</div>
                    <div className="kp-ag-sideq-body">{msg.content}</div>
                  </div>
                ))}
                {sideQStreaming && (
                  <div className="kp-ag-sideq-msg assistant">
                    <div className="kp-ag-sideq-role">
                      <Loader2 size={12} className="kp-spin" />
                      <span>Thinking…</span>
                    </div>
                    {sideQLiveDelta && <div className="kp-ag-sideq-body">{sideQLiveDelta}</div>}
                  </div>
                )}
              </>
            )}
          </div>

          <form
            className="kp-ag-sideq-form"
            onSubmit={(e) => {
              e.preventDefault();
              void askSideQuestion(sideQInput);
            }}
          >
            <input
              type="text"
              className="cc-input"
              placeholder="Ask a side question…"
              value={sideQInput}
              onChange={(e) => setSideQInput(e.target.value)}
              autoFocus
            />
            <button
              type="submit"
              className="kp-ag-send-round"
              disabled={sideQStreaming || !sideQInput.trim()}
              aria-label="Send side question"
            >
              <ArrowUp size={15} />
            </button>
          </form>
        </div>
      )}

      {/* VIEW 5: SUBAGENTS, HERDR PANE CONSOLE & GIT WORKTREES */}
      {panelView === 'subagents' && (
        <div className="kp-ag-right-scroll">
          <section className="kp-ag-panel-sec">
            <div className="kp-ag-sec-head">
              <div className="kp-ag-sec-title">
                <Bot size={13} style={{ color: 'var(--cc-accent)' }} />
                <span>Active Agents &amp; Panes</span>
                <span className="kp-ag-sec-pill">
                  {context.activeSessions.length + context.projectAgents.length}
                </span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  className="kp-ag-head-icon"
                  disabled={reconciling || busy}
                  title="Reconcile live Herdr panes"
                  aria-label="Reconcile live Herdr panes"
                  onClick={() => void handleReconcilePanes()}
                >
                  <RefreshCw size={12} />
                </button>
                {canManage && onSpawnSquad && (
                  <button
                    type="button"
                    className="kp-ag-micro-pill"
                    disabled={busy}
                    title="Spawn 3-Agent Parallel Squad"
                    onClick={onSpawnSquad}
                  >
                    <Zap size={10} />
                    <span>Squad</span>
                  </button>
                )}
                {canManage && (
                  <button
                    type="button"
                    className={`kp-ag-head-icon ${showSpawnForm ? 'active' : ''}`}
                    title="Spawn Herdr Agent Pane"
                    aria-label="Spawn Herdr Agent Pane"
                    onClick={() => setShowSpawnForm((v) => !v)}
                  >
                    <Plus size={14} />
                  </button>
                )}
              </div>
            </div>

            {showSpawnForm && canManage && (
              <form className="kp-ag-inline-drawer" onSubmit={(e) => void handleQuickSpawnPane(e)}>
                <div className="kp-form-grid-2" style={{ gap: 6 }}>
                  <select
                    aria-label="Vertical specialist to spawn"
                    className="cc-select"
                    style={{ fontSize: 11.5 }}
                    value={spawnVerticalId}
                    onChange={(e) => {
                      const nextV = e.target.value;
                      setSpawnVerticalId(nextV);
                      if (verticalCliBindings[nextV]) setSpawnCliId(verticalCliBindings[nextV]);
                    }}
                  >
                    {verticals.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.code} · {v.name}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Herdr CLI engine to spawn"
                    className="cc-select cc-mono"
                    style={{ fontSize: 11 }}
                    value={spawnCliId}
                    onChange={(e) => setSpawnCliId(e.target.value)}
                  >
                    {herdrCatalog.map((cli) => (
                      <option key={cli.id} value={cli.id}>
                        {cli.name}
                      </option>
                    ))}
                  </select>
                </div>
                {(herdrMachines.length > 0 || context.projectAgents.length > 0) && (
                  <div className="kp-form-grid-2" style={{ gap: 6 }}>
                    <select
                      aria-label="Target execution machine"
                      className="cc-select cc-mono"
                      style={{ fontSize: 11 }}
                      value={spawnMachineId}
                      onChange={(e) => setSpawnMachineId(e.target.value)}
                    >
                      <option value="">Local Host</option>
                      {herdrMachines.map((m) => (
                        <option key={m.id} value={m.id}>
                          @{m.label} ({m.sshHost})
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Custom agent persona"
                      className="cc-select"
                      style={{ fontSize: 11 }}
                      value={spawnAgentId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setSpawnAgentId(nextId);
                        const ag = context.projectAgents.find((a) => a.id === nextId);
                        if (ag?.preferredCliId) setSpawnCliId(ag.preferredCliId);
                      }}
                    >
                      <option value="">Vertical Default</option>
                      {context.projectAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="kp-inline-form">
                  <input
                    aria-label="Initial prompt for Herdr agent pane"
                    className="cc-input"
                    style={{ fontSize: 12 }}
                    placeholder="Initial task instruction…"
                    value={spawnPrompt}
                    onChange={(e) => setSpawnPrompt(e.target.value)}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="kp-gold-cta"
                    style={{ padding: '0 10px', fontSize: 11.5 }}
                    disabled={spawning || busy}
                  >
                    <Play size={11} />
                    <span>{spawning ? '…' : 'Spawn'}</span>
                  </button>
                </div>
              </form>
            )}

            {canManage && context.activeSessions.length > 0 && (
              <form className="kp-ag-broadcast" onSubmit={(e) => void handleBroadcastAll(e)}>
                <Radio size={12} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />
                <input
                  aria-label="Broadcast instruction to all live Herdr panes"
                  className="kp-ag-broadcast-input"
                  placeholder={`Broadcast to all ${context.activeSessions.length} live pane${context.activeSessions.length === 1 ? '' : 's'}…`}
                  value={broadcastInput}
                  onChange={(e) => setBroadcastInput(e.target.value)}
                />
                <button
                  type="submit"
                  className="kp-ag-mini-btn accent"
                  disabled={broadcasting || !broadcastInput.trim()}
                  title="Send to all running Herdr panes"
                >
                  <Send size={10} />
                </button>
              </form>
            )}

            <div className="kp-ag-item-stack">
              {context.activeSessions.map((session) => {
                const tailLines = session.terminalBuffer.slice(-4).map((l) => l.text).join('\n');
                const isExpanded = expandedPaneId === session.id;
                return (
                  <div
                    key={session.id}
                    className={`kp-ag-agent-tile ${session.state === 'running' ? 'live' : ''}`}
                  >
                    <div
                      className="kp-ag-agent-tile-head"
                      role="button"
                      tabIndex={0}
                      onClick={() => setExpandedPaneId(isExpanded ? null : session.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setExpandedPaneId(isExpanded ? null : session.id);
                        }
                      }}
                    >
                      <span className="kp-ag-tile-icon">
                        <Terminal size={13} />
                      </span>
                      <div className="kp-ag-tile-body">
                        <div className="kp-ag-tile-top">
                          <span
                            className={`kp-status-dot ${
                              session.state === 'running'
                                ? 'ok kp-ag-pulse'
                                : session.state === 'awaiting_input'
                                  ? 'danger kp-ag-pulse'
                                  : 'warn'
                            }`}
                          />
                          <strong className="kp-ag-truncate">{session.cliName}</strong>
                          <span className="kp-ag-tile-model cc-mono">
                            {session.paneId}
                            {session.machineLabel ? ` @${session.machineLabel}` : ''}
                          </span>
                        </div>
                        <div className="kp-ag-tile-sub kp-ag-truncate">
                          {session.title}
                          {session.branchName ? ` · ${session.branchName}` : ''}
                        </div>
                      </div>
                      <div className="kp-ag-tile-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="kp-ag-mini-btn"
                          title="Message subagent"
                          onClick={() => setExpandedPaneId(isExpanded ? null : session.id)}
                        >
                          <MessageSquare size={11} />
                        </button>
                        <button
                          type="button"
                          className="kp-ag-mini-btn"
                          title="Open PTY Terminal"
                          onClick={() => onFocusSession(session)}
                        >
                          <Terminal size={11} />
                        </button>
                        {canManage && session.state !== 'stopped' && (
                          <button
                            type="button"
                            className="kp-ag-mini-btn"
                            title="Stop pane"
                            disabled={busy}
                            onClick={() => onStopSession(session.id)}
                          >
                            <Square size={10} />
                          </button>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="kp-ag-tile-expand">
                        {tailLines && <pre className="kp-terminal-snippet">{tailLines}</pre>}
                        {canManage && session.state !== 'stopped' && (
                          <>
                            <form className="kp-inline-form" onSubmit={(e) => void handleQuickSendPane(e, session)}>
                              <input
                                aria-label={`Send follow-up to ${session.paneId}`}
                                className="cc-input"
                                style={{ fontSize: 11.5 }}
                                placeholder={`Message ${session.cliName}…`}
                                value={paneInputs[session.id] || ''}
                                onChange={(e) =>
                                  setPaneInputs((prev) => ({ ...prev, [session.id]: e.target.value }))
                                }
                              />
                              <button
                                type="submit"
                                className="cc-btn cc-btn-sm"
                                disabled={sendingPaneId === session.id || !(paneInputs[session.id] || '').trim()}
                              >
                                <Send size={11} />
                              </button>
                            </form>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                              {(['enter', 'y', 'n', 'esc', 'ctrl+c'] as const).map((k) => (
                                <button
                                  key={k}
                                  type="button"
                                  className="cc-btn cc-btn-sm cc-mono"
                                  style={{ padding: '2px 6px', fontSize: 10 }}
                                  disabled={sendingPaneId === session.id}
                                  onClick={() => void handleSendPaneKey(session, k)}
                                >
                                  {k}
                                </button>
                              ))}
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm"
                                style={{ padding: '2px 6px', fontSize: 10 }}
                                disabled={sendingPaneId === session.id}
                                onClick={() => void handleSplitPane(session)}
                              >
                                Split
                              </button>
                            </div>
                          </>
                        )}
                        <div className="kp-inline-actions">
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            disabled={busy}
                            onClick={() => onCaptureSession(session.id)}
                          >
                            <RefreshCw size={11} />
                            <span>Capture</span>
                          </button>
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            disabled={busy}
                            onClick={() => onCollectEvidence(session)}
                          >
                            <CheckCircle2 size={11} />
                            <span>Evidence</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {context.projectAgents.slice(0, 6).map((agent) => (
                <div key={agent.id} className="kp-ag-agent-tile">
                  <div className="kp-ag-agent-tile-head">
                    <span className="kp-ag-tile-icon accent">
                      <Bot size={13} />
                    </span>
                    <div className="kp-ag-tile-body">
                      <div className="kp-ag-tile-top">
                        <span className="kp-status-dot ok" />
                        <strong className="kp-ag-truncate">{agent.name}</strong>
                        <span className="kp-ag-tile-model cc-mono">{agent.model || agent.provider}</span>
                      </div>
                      <div className="kp-ag-tile-sub kp-ag-truncate">
                        {agent.type} · {agent.provider}
                        {agent.assignedVerticalIds[0] ? ` · ${agent.assignedVerticalIds[0]}` : ''}
                      </div>
                    </div>
                    {canManage && onQuickLaunchAgent && (
                      <button
                        type="button"
                        className="kp-ag-mini-btn accent"
                        title={`Launch ${agent.name} on Herdr`}
                        disabled={busy}
                        onClick={() => onQuickLaunchAgent(agent)}
                      >
                        <Play size={10} />
                      </button>
                    )}
                  </div>
                </div>
              ))}

              {context.activeSessions.length === 0 && activeVertical && (
                <div className="kp-ag-agent-tile live">
                  <div className="kp-ag-agent-tile-head">
                    <span className="kp-ag-tile-icon accent">
                      <Layers size={13} />
                    </span>
                    <div className="kp-ag-tile-body">
                      <div className="kp-ag-tile-top">
                        <span className="kp-status-dot ok" />
                        <strong className="kp-ag-truncate">{activeVertical.name}</strong>
                        <span className="kp-ag-tile-model cc-mono">
                          {activeCliProfile?.name.replace(/\s+CLI$/i, '') || activeCliId}
                        </span>
                      </div>
                      <div className="kp-ag-tile-sub kp-ag-truncate">
                        {activeVertical.code} · Ready on centralized Herdr
                      </div>
                    </div>
                    {canManage && (
                      <button
                        type="button"
                        className="kp-ag-mini-btn accent"
                        title="Spawn pane for active vertical"
                        onClick={() => setShowSpawnForm(true)}
                      >
                        <Play size={10} />
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="kp-ag-panel-sec">
            <div className="kp-ag-sec-head">
              <button
                type="button"
                className="kp-ag-sec-toggle"
                onClick={() => setShowCliMatrix((v) => !v)}
              >
                <Terminal size={13} style={{ color: 'var(--kp-blue-bright)' }} />
                <span>Centralized Herdr ({herdrCatalog.length})</span>
                {showCliMatrix ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
              <button type="button" className="kp-ag-text-link" onClick={onOpenTerminal}>
                Terminal
              </button>
            </div>

            <div className="kp-ag-kv-list">
              <div className="kp-ag-kv-row">
                <span>Runtime</span>
                <span className="cc-mono" style={{ color: 'var(--cc-ok)' }}>
                  {herdrRuntime?.socketReachable ? 'Daemon live' : 'Managed fabric'}
                </span>
              </div>
              <div className="kp-ag-kv-row">
                <span>Branch</span>
                <span className="cc-mono" style={{ color: 'var(--kp-blue-bright)' }}>{context.branchName}</span>
              </div>
            </div>

            {showCliMatrix && (
              <div className="kp-ag-cli-matrix">
                {herdrCatalog.map((cli) => (
                  <button
                    key={cli.id}
                    type="button"
                    className={`kp-ag-cli-chip ${spawnCliId === cli.id ? 'active' : ''}`}
                    title={`Click to spawn ${cli.name} (${cli.binary})`}
                    onClick={() => {
                      setSpawnCliId(cli.id);
                      setShowSpawnForm(true);
                    }}
                  >
                    <span className={`kp-status-dot ${cli.binaryInstalledLocally ? 'ok' : 'info'}`} />
                    <span className="kp-ag-truncate">{cli.name.replace(/\s+CLI$/i, '')}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="kp-ag-quick-links">
              <button type="button" className="kp-ag-subtle-btn" onClick={() => onOpenAgentStudio('agent')}>
                <Plus size={12} />
                <span>New Agent</span>
              </button>
              <button type="button" className="kp-ag-subtle-btn" onClick={() => onOpenAgentStudio('vertical')}>
                <Layers size={12} />
                <span>Verticalize</span>
              </button>
            </div>

            {onOpenParallelGrid && (
              <button type="button" className="kp-ag-subtle-btn" onClick={onOpenParallelGrid}>
                <LayoutGrid size={12} />
                <span>Open Parallel Multi-Pane Grid</span>
              </button>
            )}
          </section>

          <section className="kp-ag-panel-sec">
            <div className="kp-ag-sec-head">
              <button
                type="button"
                className="kp-ag-sec-toggle"
                onClick={() => setShowWorktrees((v) => !v)}
              >
                <GitBranch size={13} style={{ color: 'var(--kp-blue-bright)' }} />
                <span>Git Worktrees</span>
                {worktrees.length > 0 && <span className="kp-ag-sec-pill">{worktrees.length}</span>}
                {showWorktrees ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
            </div>

            {showWorktrees && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {canManage && (
                  <form className="kp-inline-form" onSubmit={(e) => void handleCreateWorktree(e)}>
                    <input
                      aria-label="New isolated worktree branch name"
                      className="cc-input cc-mono"
                      style={{ fontSize: 11.5 }}
                      placeholder="feat/agent-task"
                      value={worktreeBranch}
                      onChange={(e) => setWorktreeBranch(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="cc-btn cc-btn-sm"
                      disabled={worktreeBusy || !worktreeBranch.trim()}
                      title="Create isolated git worktree"
                    >
                      <Plus size={11} />
                    </button>
                  </form>
                )}

                {worktrees.length === 0 ? (
                  <p className="kp-empty-note">
                    Attach a git repository to isolate parallel agents in dedicated worktrees.
                  </p>
                ) : (
                  <div className="kp-ag-flat-list">
                    {worktrees.map((wt) => (
                      <div key={wt.path} className="kp-ag-kv-row" style={{ gap: 6 }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="cc-mono kp-ag-truncate" style={{ fontSize: 11.5, color: 'var(--cc-text)' }}>
                            {wt.branch}
                            {wt.isMain ? ' (main)' : ''}
                          </div>
                          <div className="cc-mono kp-ag-truncate" style={{ fontSize: 10, color: 'var(--cc-text-3)' }}>
                            {wt.head.slice(0, 7)}
                          </div>
                        </div>
                        {!wt.isMain && (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <button
                              type="button"
                              className="kp-ag-mini-btn"
                              disabled={worktreeBusy || inspectingWtPath === wt.path}
                              onClick={() => void handleInspectWorktreeDiff(wt.path, wt.branch)}
                            >
                              {inspectingWtPath === wt.path ? '…' : inspectedWorktreeDiff?.path === wt.path ? 'Hide' : 'Diff'}
                            </button>
                            {canManage && (
                              <>
                                <button
                                  type="button"
                                  className="kp-ag-mini-btn"
                                  disabled={worktreeBusy}
                                  onClick={() => void handleMergeWorktree(wt.path, wt.branch)}
                                >
                                  Merge
                                </button>
                                <button
                                  type="button"
                                  className="kp-ag-mini-btn"
                                  disabled={worktreeBusy}
                                  onClick={() => void handleRemoveWorktree(wt.path, wt.branch)}
                                >
                                  <Trash2 size={10} />
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {inspectedWorktreeDiff && (
                  <div className="kp-wt-diff-box">
                    <div className="kp-ag-kv-row">
                      <strong className="cc-mono kp-ag-truncate" style={{ fontSize: 11 }}>
                        {inspectedWorktreeDiff.branch} → {inspectedWorktreeDiff.mainBranch}
                      </strong>
                      <span className="cc-mono" style={{ fontSize: 10.5, color: 'var(--cc-text-3)' }}>
                        {inspectedWorktreeDiff.commitCount} commit{inspectedWorktreeDiff.commitCount === 1 ? '' : 's'}
                      </span>
                    </div>
                    <pre className="kp-terminal-snippet kp-wt-diff-pre">
                      {inspectedWorktreeDiff.diff || inspectedWorktreeDiff.status || 'Working tree clean.'}
                    </pre>
                    <div className="kp-inline-actions" style={{ justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="kp-ag-mini-btn"
                        onClick={() => setInspectedWorktreeDiff(null)}
                      >
                        Close
                      </button>
                      {canManage && (
                        <button
                          type="button"
                          className="cc-btn cc-btn-primary cc-btn-sm"
                          disabled={worktreeBusy}
                          onClick={() =>
                            void handleMergeWorktree(inspectedWorktreeDiff.path, inspectedWorktreeDiff.branch)
                          }
                        >
                          Merge into {inspectedWorktreeDiff.mainBranch}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* VIEW 6: ALL BACKGROUND TASKS */}
      {panelView === 'tasks' && (
        <div className="kp-ag-subview">
          <div className="kp-ag-subview-scroll">
            {backgroundTasks.length === 0 ? (
              <div className="kp-ag-subview-empty">No background tasks recorded yet.</div>
            ) : (
              <div className="kp-ag-launcher-list">
                {backgroundTasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    className="kp-ag-launcher-subrow"
                    onClick={() => {
                      if (task.actionKind === 'workflow' && task.targetId && onOpenWorkflowOrPlan) {
                        onOpenWorkflowOrPlan('workflow', task.targetId);
                      } else if (task.session) {
                        onFocusSession(task.session);
                      } else {
                        onNavigateView('automations');
                      }
                    }}
                  >
                    {task.status === 'failed' ? (
                      <XCircle size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                    ) : (
                      <Terminal size={14} className="kp-ag-subrow-ico" aria-hidden="true" />
                    )}
                    <span className="kp-ag-truncate" style={{ flex: 1, textAlign: 'left' }}>
                      {task.label}
                    </span>
                    <span className="kp-ag-subrow-meta">{humanStatus(task.status)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
