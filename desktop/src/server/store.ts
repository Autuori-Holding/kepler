import type { N8nDraft, WorkflowDefinition, WorkflowRun } from '../shared/workflows';
import type { Routine } from '../shared/routines';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { KeplerSqliteAdapter } from './sqliteStore';
import { realtimeBus } from './realtimeBus';
import type {
  Agent,
  AgentRun,
  AgentSkill,
  Approval,
  AuditEvent,
  AuditVerifyResult,
  AutonomousMandate,
  BrainSession,
  BudgetLimit,
  CapabilityActivationSnapshot,
  CapabilityRegistryEntry,
  ClosedLoopWorkflow,
  ContinuousEngineeringReport,
  DaemonRuntimeState,
  EngineeringVertical,
  ExecutionWorkspace,
  GovernanceDecision,
  GovernancePolicy,
  HerdrMachine,
  HerdrSession,
  HerdrTerminalLine,
  Incident,
  IntegrationId,
  IntegrationPublic,
  IntegrationStatus,
  KnowledgeDocument,
  MemoryEntry,
  ModelBenchmarkRun,
  ModelComparisonReport,
  ModelRoute,
  OrchestrationPlan,
  Organization,
  PortfolioSignal,
  Project,
  ProjectIntelligenceIndex,
  Repository,
  ReviewReport,
  Role,
  SchedulerConfig,
  Task,
  Team,
  TeamInvite,
  TeamNotification,
  TelemetrySpan,
  UserPublic,
} from '../shared/commandCenter';
import {
  ANTIGRAVITY_DEFAULT_INSTALLED_SLUGS,
  CURATED_PLUGIN_CATALOG,
  type InstalledMcpServer,
  type InstalledPlugin,
  type KeplerJsonHook,
  type RepoStudyReportRecord,
} from '../shared/storeCatalog';
import { createDefaultVerticals } from './brain/verticals';
import { createSpecialistSkills } from './brain/specialistSkills';
import { DEFAULT_SCHEDULER_CONFIG } from './execution/scheduler';
import { createDefaultModelRoleRoutes } from './governor/benchmarkHarness';
import { createDefaultAgentSkills, createDefaultCapabilities } from './governor/skillsCatalog';
import { computeAuditHash, hashPassword, redactSecrets, sealSecret, unsealSecret } from './security';

export interface StoredUser extends UserPublic {
  passwordHash: string;
}

export interface StoredTeamInvite extends TeamInvite {
  tokenHash: string;
}

export interface StoredIntegration {
  id: IntegrationId;
  name: string;
  tier: 'P0' | 'P1' | 'P2';
  description: string;
  status: IntegrationStatus;
  endpointUrl?: string;
  sealedSecret?: string;
  lastCheckedAt?: string;
  lastLatencyMs?: number;
  lastError?: string;
  capabilities: string[];
  discoveredTools?: string[];
  rateLimitRemaining?: number;
}

export interface PersistedState {
  schemaVersion: 1;
  workflows: WorkflowDefinition[];
  n8nDrafts: N8nDraft[];
  workflowRuns: WorkflowRun[];
  routines: Routine[];
  organization: Organization;
  teams: Team[];
  users: StoredUser[];
  projects: Project[];
  repositories: Repository[];
  tasks: Task[];
  taskCounter: number;
  agents: Agent[];
  runs: AgentRun[];
  approvals: Approval[];
  incidents: Incident[];
  documents: KnowledgeDocument[];
  notifications: TeamNotification[];
  policies: GovernancePolicy[];
  budgets: BudgetLimit[];
  integrations: StoredIntegration[];
  auditLogs: AuditEvent[];
  verticals: EngineeringVertical[];
  brainSessions: BrainSession[];
  orchestrationPlans: OrchestrationPlan[];
  memoryEntries: MemoryEntry[];
  modelRoutes: ModelRoute[];
  projectIndexes: ProjectIntelligenceIndex[];
  workspaces: ExecutionWorkspace[];
  reviewReports: ReviewReport[];
  schedulerConfig: SchedulerConfig;
  governanceDecisions: GovernanceDecision[];
  agentSkills: AgentSkill[];
  capabilities: CapabilityRegistryEntry[];
  telemetrySpans: TelemetrySpan[];
  continuousReports: ContinuousEngineeringReport[];
  benchmarkRuns: ModelBenchmarkRun[];
  // Phase 11 — Live Autonomous Engineering & Herdr Multi-CLI Execution Fabric
  capabilitySnapshots: CapabilityActivationSnapshot[];
  modelComparisonReports: ModelComparisonReport[];
  autonomousMandates: AutonomousMandate[];
  portfolioSignals: PortfolioSignal[];
  closedLoopWorkflows: ClosedLoopWorkflow[];
  daemonState: DaemonRuntimeState;
  herdrSessions: HerdrSession[];
  herdrMachines: HerdrMachine[];
  verticalCliBindings: Record<string, string>;
  sealedModelSecrets: Record<string, string>;
  sealedMcpSecrets: Record<string, string>;
  sealedPluginSecrets: Record<string, string>;
  otlpConfig: {
    endpointUrl?: string;
    sealedAuthHeader?: string;
  };
  installedMcpServers: InstalledMcpServer[];
  installedPlugins: InstalledPlugin[];
  jsonHooks: KeplerJsonHook[];
  repoStudyReports: RepoStudyReportRecord[];
  teamInvites: StoredTeamInvite[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function defaultIntegrations(): StoredIntegration[] {
  const erosUrl = process.env.EROS_API_URL?.trim() || undefined;
  const ohUrl = process.env.OPENHANDS_API_URL?.trim() || undefined;
  return [
    {
      id: 'eros',
      name: 'EROS Control Plane',
      tier: 'P0',
      description: 'Versioned PostgreSQL control plane for canonical projects, tasks, runs, policies, budgets, and approvals.',
      status: erosUrl ? 'unverified' : 'unconfigured',
      endpointUrl: erosUrl,
      capabilities: ['projects', 'tasks', 'runs', 'approvals', 'policies', 'budgets', 'audit'],
    },
    {
      id: 'github',
      name: 'GitHub REST API',
      tier: 'P0',
      description: 'Live repository metadata, branches, commits, pull requests, issues, Actions CI/CD workflows, and releases.',
      status: 'unverified',
      endpointUrl: 'https://api.github.com',
      capabilities: ['repositories', 'pull_requests', 'commits', 'issues', 'actions_ci', 'releases'],
    },
    {
      id: 'openhands',
      name: 'OpenHands Agent Server',
      tier: 'P0',
      description: 'External coding & DevOps agent execution server. Kepler supervises and approves without running code locally.',
      status: ohUrl ? 'unverified' : 'unconfigured',
      endpointUrl: ohUrl,
      capabilities: ['dispatch_run', 'stop_run', 'event_stream', 'health_check'],
    },
    {
      id: 'herdr',
      name: 'Herdr Multi-CLI Execution Fabric',
      tier: 'P0',
      description: 'Replaceable multi-CLI agent runtime & persistent terminal multiplexer (Claude Code, Codex CLI, OpenCode, Gemini CLI, etc.).',
      status: 'unconfigured',
      endpointUrl: process.env.HERDR_SOCKET_PATH?.trim() || undefined,
      capabilities: ['multi_cli_panes', 'session_resume', 'prompt_dispatch', 'terminal_capture', 'evidence_extraction'],
    },
    {
      id: 'mcp',
      name: 'MCP Server (Streamable HTTP)',
      tier: 'P1',
      description: 'Model Context Protocol JSON-RPC 2.0 server discovery and tool catalog.',
      status: 'unconfigured',
      capabilities: ['initialize', 'tools_list', 'health_check'],
    },
    {
      id: 'claude_code',
      name: 'Claude Code Adapter',
      tier: 'P1',
      description: 'External Claude Code CLI/runner supervision adapter. Contract prepared; runtime execution bridge not yet implemented.',
      status: 'not_implemented',
      capabilities: ['adapter_contract_only'],
    },
    {
      id: 'codex',
      name: 'Codex Adapter',
      tier: 'P1',
      description: 'External Codex agent runner adapter. Contract prepared; runtime execution bridge not yet implemented.',
      status: 'not_implemented',
      capabilities: ['adapter_contract_only'],
    },
    {
      id: 'slack',
      name: 'Slack Operations Alerts',
      tier: 'P2',
      description: 'Slack alert delivery is not available in the Kepler desktop workspace.',
      status: 'not_implemented',
      capabilities: ['incident_alerts', 'approval_notifications'],
    },
    {
      id: 'monitoring',
      name: 'Monitoring & Cloud Telemetry',
      tier: 'P2',
      description: 'Prometheus/Grafana/Cloud telemetry ingestion via EROS Control Plane. Not yet implemented.',
      status: 'not_implemented',
      capabilities: ['adapter_contract_only'],
    },
  ];
}

function buildDefaultAntigravityPlugins(ts: string): InstalledPlugin[] {
  const result: InstalledPlugin[] = [];
  for (const slug of ANTIGRAVITY_DEFAULT_INSTALLED_SLUGS) {
    const item = CURATED_PLUGIN_CATALOG.find((p) => p.slug === slug);
    if (!item) continue;
    const isDisabled = Boolean(item.defaultDisabled);
    const hasEnvSecret = Boolean(item.secretEnvVar && process.env[item.secretEnvVar]?.trim());
    result.push({
      id: `plg-${item.slug}`,
      slug: item.slug,
      name: item.name,
      publisher: item.publisher,
      version: item.version,
      description: item.description,
      category: item.category,
      ecosystem: item.ecosystem,
      builtIn: item.builtIn,
      setupRequired: item.setupRequired,
      companionMcpSlug: item.companionMcpSlug,
      secretEnvVar: item.secretEnvVar,
      setupHint: item.setupHint,
      docsUrl: item.docsUrl,
      configured: item.setupRequired ? hasEnvSecret : true,
      hasSecret: hasEnvSecret,
      capabilities: [...item.capabilities],
      enabled: !isDisabled,
      source: item.ecosystem === 'google_cloud' ? 'google' : 'antigravity',
      installedAt: ts,
      updatedAt: ts,
    });
  }
  return result;
}

function buildDefaultJsonHooks(ts: string): KeplerJsonHook[] {
  return [
    {
      id: 'hook-swarm-audit',
      name: 'Swarm Completion Audit',
      description: 'Appends an immutable audit entry whenever a /swarm coordinator completes a parallel verification run.',
      event: 'on_swarm_complete',
      matcher: '*',
      actionType: 'append_audit',
      note: 'Record swarm specialist consensus verdict in hash-chained workspace audit log.',
      enabled: true,
      triggerCount: 0,
      createdAt: ts,
      updatedAt: ts,
    },
    {
      id: 'hook-browser-verify-guard',
      name: 'Browser Verification Guard',
      description: 'Logs live /browser production audit runs and surfaces SEO/image hygiene alerts into the mission trace.',
      event: 'on_browser_verify',
      matcher: 'https://*',
      actionType: 'inject_note',
      note: 'Verify HTTP 200, non-empty meta description, robots.txt policy, and zero placeholder images.',
      enabled: true,
      triggerCount: 0,
      createdAt: ts,
      updatedAt: ts,
    },
  ];
}

function createEmptyState(): PersistedState {
  const ts = nowIso();
  const orgId = 'org-autcir';
  return {
    schemaVersion: 1,
    workflows: [],
    n8nDrafts: [],
    workflowRuns: [],
    routines: [],
    organization: {
      id: orgId,
      name: 'Kepler Workspace',
      slug: 'kepler',
      createdAt: ts,
      updatedAt: ts,
    },
    teams: [
      {
        id: 'team-platform',
        organizationId: orgId,
        name: 'Core Platform & DevOps',
        slug: 'core-platform',
        description: 'Primary engineering, release, and infrastructure operations team.',
        memberIds: [],
        createdAt: ts,
      },
    ],
    users: [],
    projects: [],
    repositories: [],
    tasks: [],
    taskCounter: 100,
    agents: [],
    runs: [],
    approvals: [],
    incidents: [],
    documents: [],
    notifications: [],
    policies: [
      {
        id: 'pol-prod-approval',
        name: 'Production Deployment Human Approval',
        category: 'deployment',
        enforcement: 'enforce',
        description: 'Requires explicit approval from Owner, Admin, Tech Lead, DevOps, or Reviewer before production rollout.',
        requireApprovalFor: ['deployment', 'critical_file_edit'],
        updatedBy: 'system',
        updatedAt: ts,
      },
      {
        id: 'pol-access-governance',
        name: 'RBAC & Policy Change Review',
        category: 'security',
        enforcement: 'enforce',
        description: 'All access escalations and policy modifications are logged immutably and require governance review.',
        requireApprovalFor: ['access_change', 'policy_change'],
        updatedBy: 'system',
        updatedAt: ts,
      },
    ],
    budgets: [],
    integrations: defaultIntegrations(),
    auditLogs: [],
    verticals: createDefaultVerticals(ts),
    brainSessions: [],
    orchestrationPlans: [],
    memoryEntries: [],
    modelRoutes: createDefaultModelRoleRoutes(),
    projectIndexes: [],
    workspaces: [],
    reviewReports: [],
    schedulerConfig: { ...DEFAULT_SCHEDULER_CONFIG },
    governanceDecisions: [],
    agentSkills: [...createDefaultAgentSkills(), ...createSpecialistSkills(ts)],
    capabilities: createDefaultCapabilities(),
    telemetrySpans: [],
    continuousReports: [],
    benchmarkRuns: [],
    capabilitySnapshots: [],
    modelComparisonReports: [],
    autonomousMandates: [],
    portfolioSignals: [],
    closedLoopWorkflows: [],
    daemonState: {
      enabled: process.env.AUTCIR_AUTONOMOUS_DAEMON_ENABLED === 'true',
      mode: 'embedded_bff',
      workerPid: process.pid,
      startedAt: ts,
      tickIntervalSeconds: Math.max(15, Number(process.env.AUTCIR_DAEMON_TICK_SECONDS || 60) || 60),
      ticksCompleted: 0,
      recoveredWorkflowsTotal: 0,
      failedCyclesTotal: 0,
      consecutiveErrors: 0,
      processedIdempotencyKeys: [],
    },
    herdrSessions: [],
    herdrMachines: [],
    verticalCliBindings: {
      'v01-architecture': 'gemini-cli',
      'v02-backend': 'claude-code',
      'v03-frontend': 'codex-cli',
      'v04-security': 'opencode',
      'v05-devops': 'github-copilot-cli',
      'v06-database': 'claude-code',
      'v07-qa': 'codex-cli',
      'v08-ai-agents': 'gemini-cli',
      'v09-code-review': 'opencode',
      'v10-product-ux': 'cursor-agent',
      'v11-documentation': 'gemini-cli',
      'v12-release': 'github-copilot-cli',
    },
    sealedModelSecrets: {},
    sealedMcpSecrets: {},
    sealedPluginSecrets: {},
    otlpConfig: {},
    installedMcpServers: [
      {
        id: 'mcp-chrome-devtools-mcp',
        slug: 'chrome-devtools-mcp',
        name: 'Chrome DevTools MCP',
        description: 'Official Chrome DevTools MCP server driving local Chrome (v144+) for /browser DOM inspection, console/network traces, and screenshots.',
        transport: 'stdio',
        command: 'npx -y chrome-devtools-mcp@latest',
        category: 'browser',
        tools: ['navigate_page', 'take_snapshot', 'take_screenshot', 'list_console_messages', 'list_network_requests'],
        enabled: true,
        status: 'installed',
        source: 'curated',
        mcpAppSpec: 'SEP-1865',
        installedAt: ts,
        updatedAt: ts,
      },
      {
        id: 'mcp-filesystem-workspace',
        slug: 'filesystem-workspace',
        name: 'Workspace Filesystem MCP',
        description: 'Sandboxed file tree traversal, multi-file AST grep, and atomic patch application inside attached repositories.',
        transport: 'stdio',
        command: 'npx -y @modelcontextprotocol/server-filesystem .',
        category: 'code',
        tools: ['read_file', 'write_file', 'search_files', 'directory_tree'],
        enabled: true,
        status: 'connected',
        source: 'curated',
        installedAt: ts,
        updatedAt: ts,
      },
      {
        id: 'mcp-memory-knowledge-graph',
        slug: 'memory-knowledge-graph',
        name: 'Persistent Memory Graph',
        description: 'Entity-relation memory store for cross-session architectural invariants, team conventions, and lessons.',
        transport: 'stdio',
        command: 'npx -y @modelcontextprotocol/server-memory',
        category: 'memory',
        tools: ['create_entities', 'create_relations', 'search_nodes', 'open_nodes'],
        enabled: true,
        status: 'connected',
        source: 'curated',
        installedAt: ts,
        updatedAt: ts,
      },
      {
        id: 'mcp-context7-docs-mcp',
        slug: 'context7-docs-mcp',
        name: 'Context7 Library Docs MCP',
        description: 'Up-to-date framework and SDK reference docs injected directly into agent prompts.',
        transport: 'http',
        endpointUrl: 'https://mcp.context7.com/mcp',
        category: 'docs',
        tools: ['resolve_library_id', 'get_library_docs'],
        enabled: true,
        status: 'installed',
        source: 'curated',
        installedAt: ts,
        updatedAt: ts,
      },
    ],
    installedPlugins: buildDefaultAntigravityPlugins(ts),
    jsonHooks: buildDefaultJsonHooks(ts),
    repoStudyReports: [],
    teamInvites: [],
  };
}

function normalizeAgent(raw: Agent): Agent {
  const isNotImpl = raw.provider === 'claude_code' || raw.provider === 'codex' || raw.adapterStatus === 'not_implemented';
  return {
    ...raw,
    supportedTools: Array.isArray(raw.supportedTools) ? raw.supportedTools : [],
    assignedVerticalIds: Array.isArray(raw.assignedVerticalIds) ? raw.assignedVerticalIds : [],
    projectPermissions: Array.isArray(raw.projectPermissions) ? raw.projectPermissions : [],
    repositoryPermissions: Array.isArray(raw.repositoryPermissions) ? raw.repositoryPermissions : [],
    availability:
      raw.availability ??
      (isNotImpl ? 'not_implemented' : raw.adapterStatus === 'connected' ? 'available' : 'offline'),
    usage: raw.usage ?? { totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 },
  };
}

export class WorkspaceWriteConflict extends Error {}

export class CommandCenterStore {
  private readonly filePath: string;
  readonly sqlite: KeplerSqliteAdapter;
  private state: PersistedState;

  constructor(customPath?: string) {
    this.filePath =
      customPath ??
      process.env.KEPLER_STATE_PATH?.trim() ??
      resolve(process.cwd(), 'data', 'autcir-state.json');
    const sqlitePath = customPath
      ? this.filePath.replace(/\.json$/i, '.sqlite')
      : process.env.KEPLER_DB_PATH?.trim() || resolve(process.cwd(), 'data', 'kepler.sqlite');
    this.sqlite = new KeplerSqliteAdapter(sqlitePath);
    this.state = this.load();
  }

  private diskSnapshot: string | null = null;

  private readSnapshot(): string | null {
    try {
      return readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('Cannot read the workspace state. Its file was left intact.', { cause: error });
    }
  }

  private load(): PersistedState {
    const fileSnapshot = this.readSnapshot();
    const snapshot = fileSnapshot ?? this.sqlite.readStateSnapshot();
    if (snapshot === null) {
      const fresh = createEmptyState();
      this.persist(fresh);
      return fresh;
    }
    try {
      const parsed = JSON.parse(snapshot) as Partial<PersistedState>;
      if (parsed?.schemaVersion === 1 && parsed.organization) {
        this.diskSnapshot = snapshot;
        const base = createEmptyState();
        const mergedIntegrations = base.integrations.map((def) => {
          const existing = parsed.integrations?.find((i) => i.id === def.id);
          if (!existing) return def;
          const merged = { ...def, ...existing };
          if (def.id === 'slack') return { ...merged, status: def.status, description: def.description };
          if (merged.status === 'connected' && !merged.lastCheckedAt) merged.status = 'unverified';
          return merged;
        });
        const mergedVerticals =
          Array.isArray(parsed.verticals) && parsed.verticals.length > 0
            ? parsed.verticals
            : base.verticals;
        const normalizedAgents = Array.isArray(parsed.agents) ? parsed.agents.map(normalizeAgent) : [];
        return {
          ...base,
          ...parsed,
          agents: normalizedAgents,
          integrations: mergedIntegrations,
          verticals: mergedVerticals,
          brainSessions: Array.isArray(parsed.brainSessions) ? parsed.brainSessions : [],
          orchestrationPlans: Array.isArray(parsed.orchestrationPlans) ? parsed.orchestrationPlans : [],
          memoryEntries: Array.isArray(parsed.memoryEntries) ? parsed.memoryEntries : [],
          modelRoutes:
            Array.isArray(parsed.modelRoutes) && parsed.modelRoutes.length > 0
              ? parsed.modelRoutes
              : base.modelRoutes,
          projectIndexes: Array.isArray(parsed.projectIndexes) ? parsed.projectIndexes : [],
          workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
          reviewReports: Array.isArray(parsed.reviewReports) ? parsed.reviewReports : [],
          schedulerConfig: parsed.schedulerConfig
            ? { ...DEFAULT_SCHEDULER_CONFIG, ...parsed.schedulerConfig }
            : { ...DEFAULT_SCHEDULER_CONFIG },
          governanceDecisions: Array.isArray(parsed.governanceDecisions) ? parsed.governanceDecisions : [],
          agentSkills:
            Array.isArray(parsed.agentSkills) && parsed.agentSkills.length > 0
              ? // An older saved state gets the specialist skills it lacks; a skill the owner already changed or quarantined stays as it is.
                [...parsed.agentSkills, ...createSpecialistSkills().filter((sk) => !parsed.agentSkills!.some((have) => have.slug === sk.slug))]
              : base.agentSkills,
          capabilities:
            Array.isArray(parsed.capabilities) && parsed.capabilities.length > 0
              ? parsed.capabilities.map((cap) => {
                  const fabricatedGitHubCheck = cap.id === 'cap-github-mcp' && cap.lastVerifiedAt === cap.updatedAt && !parsed.capabilitySnapshots?.length;
                  if (cap.status === 'connected' && (!cap.lastVerifiedAt || fabricatedGitHubCheck)) {
                    const { lastVerifiedAt: _lastVerifiedAt, ...unchecked } = cap;
                    return { ...unchecked, status: 'unverified' as const };
                  }
                  return cap;
                })
              : base.capabilities,
          telemetrySpans: Array.isArray(parsed.telemetrySpans) ? parsed.telemetrySpans : [],
          continuousReports: Array.isArray(parsed.continuousReports) ? parsed.continuousReports : [],
          benchmarkRuns: Array.isArray(parsed.benchmarkRuns) ? parsed.benchmarkRuns : [],
          capabilitySnapshots: Array.isArray(parsed.capabilitySnapshots) ? parsed.capabilitySnapshots : [],
          modelComparisonReports: Array.isArray(parsed.modelComparisonReports) ? parsed.modelComparisonReports : [],
          autonomousMandates: Array.isArray(parsed.autonomousMandates) ? parsed.autonomousMandates : [],
          portfolioSignals: Array.isArray(parsed.portfolioSignals) ? parsed.portfolioSignals : [],
          workflows: Array.isArray(parsed.workflows) ? parsed.workflows : [],
          n8nDrafts: Array.isArray(parsed.n8nDrafts) ? parsed.n8nDrafts : [],
          routines: Array.isArray(parsed.routines) ? parsed.routines : [],
          workflowRuns: Array.isArray(parsed.workflowRuns) ? parsed.workflowRuns.map((run) =>
            run.status === 'running' ? { ...run, status: 'interrupted' } : run) : [],
          closedLoopWorkflows: Array.isArray(parsed.closedLoopWorkflows) ? parsed.closedLoopWorkflows : [],
          daemonState: parsed.daemonState
            ? {
                ...base.daemonState,
                ...parsed.daemonState,
                processedIdempotencyKeys: Array.isArray(parsed.daemonState.processedIdempotencyKeys)
                  ? parsed.daemonState.processedIdempotencyKeys
                  : [],
              }
            : base.daemonState,
          herdrSessions: Array.isArray(parsed.herdrSessions) ? parsed.herdrSessions : [],
          herdrMachines: Array.isArray(parsed.herdrMachines)
            ? parsed.herdrMachines
            : this.sqlite.listHerdrMachinesWal<HerdrMachine>(),
          verticalCliBindings:
            parsed.verticalCliBindings && typeof parsed.verticalCliBindings === 'object'
              ? { ...base.verticalCliBindings, ...parsed.verticalCliBindings }
              : base.verticalCliBindings,
          sealedModelSecrets:
            parsed.sealedModelSecrets && typeof parsed.sealedModelSecrets === 'object'
              ? parsed.sealedModelSecrets
              : {},
          sealedMcpSecrets:
            parsed.sealedMcpSecrets && typeof parsed.sealedMcpSecrets === 'object'
              ? parsed.sealedMcpSecrets
              : {},
          sealedPluginSecrets:
            parsed.sealedPluginSecrets && typeof parsed.sealedPluginSecrets === 'object'
              ? parsed.sealedPluginSecrets
              : {},
          otlpConfig:
            parsed.otlpConfig && typeof parsed.otlpConfig === 'object' ? parsed.otlpConfig : {},
          installedMcpServers: (() => {
            const existing = Array.isArray(parsed.installedMcpServers) ? parsed.installedMcpServers : [];
            if (existing.length === 0) return base.installedMcpServers;
            const missingChrome = base.installedMcpServers.filter(
              (def) => def.slug === 'chrome-devtools-mcp' && !existing.some((e) => e.slug === def.slug),
            );
            return [...missingChrome, ...existing];
          })(),
          installedPlugins: (() => {
            const existing = Array.isArray(parsed.installedPlugins) ? parsed.installedPlugins : [];
            if (existing.length === 0) return base.installedPlugins;
            const existingSlugs = new Set(existing.map((p) => p.slug));
            const missingDefaults = base.installedPlugins.filter((def) => !existingSlugs.has(def.slug));
            return [...existing, ...missingDefaults];
          })(),
          jsonHooks: Array.isArray(parsed.jsonHooks) && parsed.jsonHooks.length > 0
            ? parsed.jsonHooks
            : base.jsonHooks,
          repoStudyReports: (() => {
            const fromWal = this.sqlite.listRepoStudyReportsWal<RepoStudyReportRecord>(30);
            if (fromWal.length > 0) return fromWal;
            return Array.isArray(parsed.repoStudyReports) ? parsed.repoStudyReports : [];
          })(),
          teamInvites: Array.isArray(parsed.teamInvites) ? parsed.teamInvites : [],
        };
      }
    } catch (error) {
      throw new Error('Workspace state is unreadable. Restore a backup or repair the original file before reopening.', { cause: error });
    }
    throw new Error('Unsupported workspace state format. The original file was left intact.');
  }

  private persist(next: PersistedState = this.state): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lockPath = `${this.filePath}.lock`;
    let lock: number;
    try {
      lock = openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new WorkspaceWriteConflict('The workspace state is locked. Close other Kepler processes and verify the lock before retrying.', { cause: error });
      }
      throw error;
    }
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      if (this.readSnapshot() !== this.diskSnapshot) {
        throw new WorkspaceWriteConflict('The workspace changed on disk. Reopen Kepler before saving again.');
      }
      // Keep JSON state snapshots lean when SQLite WAL is active by trimming oversized terminal buffers
      const leanNext: PersistedState = this.sqlite.active
        ? {
            ...next,
            herdrSessions: next.herdrSessions.map((s) =>
              Array.isArray(s.terminalBuffer) && s.terminalBuffer.length > 60
                ? { ...s, terminalBuffer: s.terminalBuffer.slice(-60) }
                : s,
            ),
            repoStudyReports: next.repoStudyReports.slice(0, 10),
          }
        : next;
      const snapshot = JSON.stringify(leanNext, null, 2);
      const sqliteOnly = process.env.KEPLER_SQLITE_ONLY === 'true' && this.sqlite.active;
      if (!sqliteOnly) {
        writeFileSync(tmp, snapshot, { mode: 0o600, flag: 'wx' });
        renameSync(tmp, this.filePath);
      }
      this.diskSnapshot = snapshot;
      this.sqlite.writeStateSnapshot(snapshot);
      if (this.sqlite.active) {
        this.sqlite.syncNormalizedEntities({
          projects: leanNext.projects,
          repositories: leanNext.repositories,
          tasks: leanNext.tasks,
          agents: leanNext.agents,
          brainSessions: leanNext.brainSessions,
        });
      }
    } finally {
      closeSync(lock);
      rmSync(tmp, { force: true });
      rmSync(lockPath, { force: true });
    }
  }

  save(): void {
    this.persist(this.state);
    realtimeBus.publish('workspace:updated', 'state');
  }

  exportBackupSnapshot(): {
    timestamp: string;
    exportedAt: string;
    schemaVersion: number;
    redactedSecrets: true;
    engine: 'sqlite-wal' | 'json-fallback';
    bytes: number;
    snapshot: Record<string, unknown>;
  } {
    const exportedAt = nowIso();
    const redacted: Record<string, unknown> = {
      ...this.state,
      // Never include raw password hashes or sealed secrets in downloadable operator backups
      users: this.state.users.map((u) => this.toPublicUser(u)),
      integrations: this.state.integrations.map(({ sealedSecret: _sealed, ...integration }) => integration),
      sealedModelSecrets: {},
      sealedMcpSecrets: {},
      sealedPluginSecrets: {},
      otlpConfig: { endpointUrl: this.state.otlpConfig.endpointUrl },
      teamInvites: this.state.teamInvites.map(({ tokenHash: _th, ...pub }) => pub),
    };
    const serialized = JSON.stringify(redacted, null, 2);
    return {
      timestamp: exportedAt,
      exportedAt,
      schemaVersion: this.state.schemaVersion,
      redactedSecrets: true,
      engine: this.sqlite.active ? 'sqlite-wal' : 'json-fallback',
      bytes: Buffer.byteLength(serialized, 'utf8'),
      snapshot: redacted,
    };
  }

  getStorageStats(): { engine: 'sqlite-wal' | 'json-fallback'; dbPath: string; auditRows: number; streamTurns: number } {
    return this.sqlite.getStats();
  }

  saveWorkflowState(change: Partial<Pick<PersistedState, 'workflows' | 'workflowRuns'>>): void {
    const next = { ...this.state, ...change };
    this.persist(next);
    Object.assign(this.state, change);
  }

  getState(): PersistedState {
    return this.state;
  }

  toPublicUser(u: StoredUser): UserPublic {
    return {
      id: u.id,
      organizationId: u.organizationId,
      email: u.email,
      name: u.name,
      role: u.role,
      teamIds: u.teamIds,
      status: u.status,
      createdAt: u.createdAt,
      lastLoginAt: u.lastLoginAt,
    };
  }

  getEnvSecretForIntegration(id: IntegrationId): string | null {
    if (id === 'eros') return process.env.EROS_API_TOKEN?.trim() || null;
    if (id === 'github') return process.env.GITHUB_TOKEN?.trim() || null;
    if (id === 'openhands') return process.env.OPENHANDS_API_KEY?.trim() || null;
    if (id === 'slack') return process.env.SLACK_BOT_TOKEN?.trim() || process.env.SLACK_WEBHOOK_URL?.trim() || null;
    return null;
  }

  getIntegrationSecret(id: IntegrationId): string | null {
    const entry = this.state.integrations.find((i) => i.id === id);
    if (entry?.sealedSecret) {
      const unsealed = unsealSecret(entry.sealedSecret, `integration:${id}`);
      if (unsealed) return unsealed;
    }
    return this.getEnvSecretForIntegration(id);
  }

  setIntegrationSecret(id: IntegrationId, secret: string | null): void {
    const entry = this.state.integrations.find((i) => i.id === id);
    if (!entry) return;
    if (secret && secret.trim()) {
      entry.sealedSecret = sealSecret(secret.trim(), `integration:${id}`);
    } else {
      delete entry.sealedSecret;
    }
    this.save();
  }

  // Phase 11 — Sealed server-side credentials for Model Routes & OTLP Collector
  getModelRouteSecret(routeId: string): string | null {
    const sealed = this.state.sealedModelSecrets[routeId];
    if (sealed) {
      const unsealed = unsealSecret(sealed, `model_route:${routeId}`);
      if (unsealed) return unsealed;
    }
    if (routeId === 'mrt-chief-inkling-2-mini') {
      return process.env.INKLING_VLLM_API_KEY?.trim() || null;
    }
    return null;
  }

  getModelRouteSecretSource(routeId: string): 'vault' | 'env' | 'none' {
    const sealed = this.state.sealedModelSecrets[routeId];
    if (sealed && unsealSecret(sealed, `model_route:${routeId}`)) return 'vault';
    if (routeId === 'mrt-chief-inkling-2-mini' && process.env.INKLING_VLLM_API_KEY?.trim()) return 'env';
    return 'none';
  }

  setModelRouteSecret(routeId: string, secret: string | null): void {
    if (secret && secret.trim()) {
      this.state.sealedModelSecrets[routeId] = sealSecret(secret.trim(), `model_route:${routeId}`);
    } else {
      delete this.state.sealedModelSecrets[routeId];
    }
    this.save();
  }

  // Encrypted Secret Vault for IDE Store MCP Servers
  getMcpServerSecret(serverId: string): string | null {
    const sealed = this.state.sealedMcpSecrets[serverId];
    if (!sealed) return null;
    return unsealSecret(sealed, `mcp_server:${serverId}`);
  }

  hasMcpServerSecret(serverId: string): boolean {
    const sealed = this.state.sealedMcpSecrets[serverId];
    return Boolean(sealed && unsealSecret(sealed, `mcp_server:${serverId}`));
  }

  setMcpServerSecret(serverId: string, secret: string | null): void {
    if (secret && secret.trim()) {
      this.state.sealedMcpSecrets[serverId] = sealSecret(secret.trim(), `mcp_server:${serverId}`);
    } else {
      delete this.state.sealedMcpSecrets[serverId];
    }
    const srv = this.state.installedMcpServers.find((s) => s.id === serverId);
    if (srv) {
      srv.hasSecret = this.hasMcpServerSecret(serverId);
      srv.updatedAt = nowIso();
    }
    this.save();
  }

  // Encrypted Secret Vault for Installed Plugins (AES-256-GCM)
  getPluginSecret(pluginId: string): string | null {
    const sealed = this.state.sealedPluginSecrets[pluginId];
    if (sealed) {
      const unsealed = unsealSecret(sealed, `plugin:${pluginId}`);
      if (unsealed) return unsealed;
    }
    const plg = this.state.installedPlugins.find((p) => p.id === pluginId);
    if (plg?.secretEnvVar) {
      const fromEnv = process.env[plg.secretEnvVar]?.trim();
      if (fromEnv) return fromEnv;
    }
    return null;
  }

  hasPluginSecret(pluginId: string): boolean {
    return Boolean(this.getPluginSecret(pluginId));
  }

  setPluginSecret(pluginId: string, secret: string | null): void {
    if (secret && secret.trim()) {
      this.state.sealedPluginSecrets[pluginId] = sealSecret(secret.trim(), `plugin:${pluginId}`);
    } else {
      delete this.state.sealedPluginSecrets[pluginId];
    }
    const plg = this.state.installedPlugins.find((p) => p.id === pluginId);
    if (plg) {
      const has = this.hasPluginSecret(pluginId);
      plg.hasSecret = has;
      plg.configured = plg.setupRequired ? has || Boolean(plg.endpointUrl) : true;
      plg.updatedAt = nowIso();
      if (plg.companionMcpSlug) {
        const companion = this.state.installedMcpServers.find((m) => m.slug === plg.companionMcpSlug);
        if (companion) {
          if (secret && secret.trim()) {
            this.state.sealedMcpSecrets[companion.id] = sealSecret(secret.trim(), `mcp_server:${companion.id}`);
          } else {
            delete this.state.sealedMcpSecrets[companion.id];
          }
          companion.hasSecret = this.hasMcpServerSecret(companion.id);
          companion.updatedAt = nowIso();
        }
      }
    }
    this.save();
  }

  appendHerdrTerminalLines(session: HerdrSession, lines: HerdrTerminalLine[]): void {
    if (lines.length === 0) return;
    const redacted = lines.map((line) => ({
      ...line,
      text: redactSecrets(line.text),
    }));
    session.terminalBuffer.push(...redacted);
    if (session.terminalBuffer.length > 200) {
      session.terminalBuffer = session.terminalBuffer.slice(-200);
    }
    this.sqlite.appendHerdrTerminalLines(session.id, redacted);
  }

  getHerdrTerminalLines(session: HerdrSession, limit = 400): HerdrTerminalLine[] {
    if (this.sqlite.active) {
      const walLines = this.sqlite.listHerdrTerminalLines(session.id, limit);
      if (walLines.length > 0) return walLines;
    }
    return session.terminalBuffer.slice(-limit);
  }

  upsertRepoStudyReport(report: RepoStudyReportRecord): void {
    const existingIdx = this.state.repoStudyReports.findIndex((r) => r.id === report.id);
    if (existingIdx >= 0) {
      this.state.repoStudyReports[existingIdx] = report;
    } else {
      this.state.repoStudyReports.unshift(report);
      if (this.state.repoStudyReports.length > 30) {
        this.state.repoStudyReports = this.state.repoStudyReports.slice(0, 30);
      }
    }
    this.sqlite.saveRepoStudyReportWal(report.id, report, report.createdAt);
  }

  deleteRepoStudyReport(reportId: string): boolean {
    const idx = this.state.repoStudyReports.findIndex((r) => r.id === reportId);
    if (idx === -1) return false;
    this.state.repoStudyReports.splice(idx, 1);
    this.sqlite.deleteRepoStudyReportWal(reportId);
    this.save();
    return true;
  }

  upsertHerdrMachine(machine: HerdrMachine): void {
    const idx = this.state.herdrMachines.findIndex((m) => m.id === machine.id);
    if (idx >= 0) {
      this.state.herdrMachines[idx] = machine;
    } else {
      this.state.herdrMachines.unshift(machine);
    }
    this.sqlite.saveHerdrMachineWal(machine.id, machine, machine.updatedAt);
  }

  deleteHerdrMachine(machineId: string): boolean {
    const idx = this.state.herdrMachines.findIndex((m) => m.id === machineId);
    if (idx === -1) return false;
    this.state.herdrMachines.splice(idx, 1);
    this.sqlite.deleteHerdrMachineWal(machineId);
    this.save();
    return true;
  }

  getOtlpEndpoint(): string | null {
    return this.state.otlpConfig.endpointUrl?.trim() || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || null;
  }

  getOtlpAuthHeader(): string | null {
    const sealed = this.state.otlpConfig.sealedAuthHeader;
    if (sealed) {
      const unsealed = unsealSecret(sealed, 'observability:otlp');
      if (unsealed) return unsealed;
    }
    return process.env.OTEL_EXPORTER_OTLP_HEADERS?.trim() || null;
  }

  getOtlpCredentialSource(): 'vault' | 'env' | 'none' {
    const sealed = this.state.otlpConfig.sealedAuthHeader;
    if (sealed && unsealSecret(sealed, 'observability:otlp')) return 'vault';
    if (process.env.OTEL_EXPORTER_OTLP_HEADERS?.trim()) return 'env';
    return 'none';
  }

  setOtlpConfig(endpointUrl?: string, authHeader?: string): void {
    if (endpointUrl !== undefined) {
      const cleaned = endpointUrl.trim();
      if (cleaned) this.state.otlpConfig.endpointUrl = cleaned;
      else delete this.state.otlpConfig.endpointUrl;
    }
    if (authHeader !== undefined) {
      const cleaned = authHeader.trim();
      if (cleaned) this.state.otlpConfig.sealedAuthHeader = sealSecret(cleaned, 'observability:otlp');
      else delete this.state.otlpConfig.sealedAuthHeader;
    }
    this.save();
  }

  toPublicIntegration(item: StoredIntegration): IntegrationPublic {
    const hasVault = Boolean(item.sealedSecret && unsealSecret(item.sealedSecret, `integration:${item.id}`));
    const hasEnv = Boolean(this.getEnvSecretForIntegration(item.id));
    return {
      id: item.id,
      name: item.name,
      tier: item.tier,
      description: item.description,
      status: item.status,
      endpointUrl: item.endpointUrl,
      hasSecret: hasVault || hasEnv,
      secretSource: hasVault ? 'vault' : hasEnv ? 'env' : 'none',
      lastCheckedAt: item.lastCheckedAt,
      lastLatencyMs: item.lastLatencyMs,
      lastError: item.lastError,
      capabilities: item.capabilities,
      discoveredTools: item.discoveredTools,
      rateLimitRemaining: item.rateLimitRemaining,
    };
  }

  getPublicIntegrations(): IntegrationPublic[] {
    return this.state.integrations.map((i) => this.toPublicIntegration(i));
  }

  createUser(input: { email: string; name: string; password: string; role: Role }): StoredUser {
    const ts = nowIso();
    const user: StoredUser = {
      id: `usr-${randomUUID().slice(0, 8)}`,
      organizationId: this.state.organization.id,
      email: input.email.trim().toLowerCase(),
      name: input.name.trim(),
      role: input.role,
      teamIds: this.state.teams[0] ? [this.state.teams[0].id] : [],
      status: 'active',
      createdAt: ts,
      passwordHash: hashPassword(input.password),
    };
    this.state.users.push(user);
    if (this.state.teams[0] && !this.state.teams[0].memberIds.includes(user.id)) {
      this.state.teams[0].memberIds.push(user.id);
    }
    this.save();
    return user;
  }

  nextTaskKey(projectKey?: string): string {
    this.state.taskCounter += 1;
    const prefix = (projectKey || 'AUT').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'AUT';
    return `${prefix}-${this.state.taskCounter}`;
  }

  appendAudit(
    entry: Omit<AuditEvent, 'id' | 'timestamp' | 'prevHash' | 'entryHash'>,
    stateChange?: Partial<Pick<PersistedState, 'workflows' | 'workflowRuns' | 'brainSessions' | 'n8nDrafts'>>,
  ): AuditEvent {
    const prevHash = this.state.auditLogs[0]?.entryHash ?? 'GENESIS';
    const base: Omit<AuditEvent, 'entryHash'> = {
      id: `aud-${randomUUID().slice(0, 10)}`,
      timestamp: nowIso(),
      ...entry,
      details: redactSecrets(entry.details),
      prevHash,
    };
    const event: AuditEvent = {
      ...base,
      entryHash: computeAuditHash(base, prevHash),
    };
    const auditLogs = [event, ...this.state.auditLogs].slice(0, 2000);
    this.persist({ ...this.state, ...stateChange, auditLogs });
    Object.assign(this.state, stateChange, { auditLogs });
    this.sqlite.appendAuditEvent({
      id: event.id,
      timestamp: event.timestamp,
      actorEmail: event.actorEmail,
      actorRole: event.actorRole,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      outcome: event.outcome,
      details: event.details,
      hash: event.entryHash ?? '',
    });
    realtimeBus.publish('workspace:updated', event.resourceType, { action: event.action, resourceId: event.resourceId });
    return event;
  }

  verifyAuditChain(): AuditVerifyResult {
    const logs = this.state.auditLogs;
    if (logs.length === 0) {
      return { valid: true, totalEvents: 0 };
    }
    for (let i = logs.length - 1; i >= 0; i -= 1) {
      const current = logs[i];
      if (!current.prevHash || !current.entryHash) {
        return { valid: false, totalEvents: logs.length, brokenAtId: current.id };
      }
      if (i === logs.length - 1) {
        if (logs.length < 2000 && current.prevHash !== 'GENESIS') {
          return { valid: false, totalEvents: logs.length, brokenAtId: current.id };
        }
      } else {
        const older = logs[i + 1];
        if (current.prevHash !== older.entryHash) {
          return { valid: false, totalEvents: logs.length, brokenAtId: current.id };
        }
      }
      const expected = computeAuditHash(current, current.prevHash);
      if (expected !== current.entryHash) {
        return { valid: false, totalEvents: logs.length, brokenAtId: current.id };
      }
    }
    return { valid: true, totalEvents: logs.length };
  }

  addNotification(input: Omit<TeamNotification, 'id' | 'createdAt' | 'read' | 'archived'>): TeamNotification {
    const item: TeamNotification = {
      id: `ntf-${randomUUID().slice(0, 8)}`,
      createdAt: nowIso(),
      read: false,
      archived: false,
      ...input,
    };
    this.state.notifications.unshift(item);
    if (this.state.notifications.length > 500) {
      this.state.notifications.length = 500;
    }
    this.save();
    return item;
  }
}
