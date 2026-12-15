import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express, { type Response, type Router } from 'express';
import type {
  Agent,
  AgentSkill,
  BrainSession,
  EngineeringVertical,
  HerdrControlKey,
  HerdrSession,
  MemoryEntry,
  OrchestrationPlan,
  OrchestrationStep,
  Project,
  ProjectIntelligenceIndex,
} from '../../shared/commandCenter';
import type { InstalledMcpServer, InstalledPlugin } from '../../shared/storeCatalog';
import { retrieveScopedMemory } from '../brain/engine';
import { evaluateGovernanceProposal } from '../governor/policyEngine';
import { createGitHubPullRequest } from '../integrations/github';
import {
  ALLOWED_CONTROL_KEYS,
  buildHerdrPlanRouting,
  captureHerdrPaneOutput,
  extractStructuredEvidenceFromTerminal,
  extractTelemetryFromHerdrOutput,
  getHerdrCliCatalog,
  getHerdrCliCatalogAsync,
  getHerdrCliDefinition,
  herdrAcceptsModel,
  herdrModelArgs,
  probeHerdrRuntime,
  respondToMissionMcpPrompt,
  sendKeysToHerdrPane,
  sendPromptToHerdrPane,
  spawnHerdrPane,
  splitHerdrPane,
  stopHerdrPane,
  type MissionMcp,
  type MultiCliMcpConfig,
} from '../integrations/herdr';
import {
  mirrorHerdrEventToStreamTimeline,
  reconcileHerdrSessions,
} from '../integrations/herdrLiveMonitor';
import { confirmApply } from '../guards/publishDiff';
import { materializeMissionContext } from '../integrations/missionContextMaterializer';
import {
  applyMissionToBaseBranch,
  previewMissionApply,
  commitMissionWorktree,
  createMissionWorktree,
  getMissionFullDiff,
  inspectMissionDiff,
  pushMissionBranch,
  removeCleanMissionWorktree,
} from '../integrations/missionWorktree';
import { realtimeBus } from '../realtimeBus';
import { redactSecrets, validateAndResolveExternalUrl } from '../security';
import type { CommandCenterStore, StoredUser } from '../store';
import {
  type AuthedRequest as AuthedHerdrRequest,
  nowIso,
  paramStr,
  recordTelemetrySpan,
  type RouterHelpers,
  str,
  strArr,
} from '../routerHelpers';

export type HerdrRouterHelpers = RouterHelpers;

async function launchMission(input: {
  paneId: string;
  cliBinary: string;
  /** The CLI this pane really runs. The model flag is taken from this profile, never from the agent's preference. */
  cliId: string;
  cwd: string;
  missionTitle: string;
  prompt?: string;
  mcp?: MissionMcp;
  repositoryName?: string;
  vertical?: EngineeringVertical;
  agent?: Agent;
  skills: AgentSkill[];
  mcps: InstalledMcpServer[];
  plugins: InstalledPlugin[];
  project?: Project;
  plan?: OrchestrationPlan;
  brainSessionId?: string;
  step?: OrchestrationStep;
  index?: ProjectIntelligenceIndex;
  memories?: MemoryEntry[];
  machineLabel?: string;
  /** The model this CLI was asked to run, appended with the CLI's own syntax. */
  model?: string;
}) {
  let worktree: ReturnType<typeof createMissionWorktree> | null = null;
  if (!input.machineLabel) {
    try {
      worktree = createMissionWorktree(input.cwd, input.paneId);
    } catch {
      return {
        ok: false,
        state: 'failed' as const,
        executionMode: 'live_herdr_cli' as const,
        output: 'A mission requires a readable Git checkout with a committed HEAD.',
        workingDirectory: input.cwd,
        nativePaneId: undefined,
        baseCommitSha: undefined,
        baseBranch: undefined,
        branchName: undefined,
        briefPath: undefined,
      };
    }
  }

  const targetWorkingDir = worktree ? worktree.workingDirectory : input.cwd;
  const vertical = input.vertical;
  const index =
    worktree && input.index?.commitSha === worktree.baseCommitSha && !input.index.workingTreeDirty
      ? input.index
      : undefined;
  const relevantFiles = index?.architecture.nodes
    .filter((node) => vertical && node.competentVerticalIds.includes(vertical.id))
    .flatMap((node) => node.mainFiles);
  const dependencyIds = new Set(input.step?.dependsOnStepIds ?? []);
  const dependencies = input.plan?.steps
    .filter((step) => dependencyIds.has(step.id))
    .map((step) => ({ title: step.title, status: step.status, evidence: step.evidence.map((entry) => entry.id) }));

  const extraConstraints = [
    worktree
      ? `Repository ${input.repositoryName ?? 'local checkout'} at commit ${worktree.baseCommitSha} (source branch ${worktree.branch}${worktree.branchName ? `, mission branch ${worktree.branchName}` : ''}).`
      : `Remote runner machine "${input.machineLabel}" working directory: ${targetWorkingDir}.`,
    'Work in this mission checkout. Read AGENTS.md where present, then the README, lockfile, CI and relevant tests.',
    'Report files changed, commands with exit codes, and observed results. Leave publishing, merging and deployment to the reviewer.',
    input.project ? `Project ${input.project.key}: ${input.project.name} (${input.project.environment}).` : '',
    input.brainSessionId
      ? `Shared Brain conversation ${input.brainSessionId}${input.plan ? `, plan ${input.plan.id}` : ''}. Deliver findings and handoffs using mission evidence.`
      : '',
    relevantFiles?.length
      ? `Indexed file hints from this commit: ${[...new Set(relevantFiles)].slice(0, 12).join(', ')}.`
      : '',
    dependencies?.length ? `Dependency handoffs: ${JSON.stringify(dependencies).slice(0, 600)}` : '',
    input.mcp ? `Verified mission MCP grant: ${input.mcp.tools.join(', ')}.` : '',
  ].filter(Boolean);

  const task =
    input.prompt ??
    'Study the mission checkout, summarize the relevant repository structure, and wait for the operator before making changes.';

  let briefPath: string | undefined;
  let mcpConfigPath: string | undefined;
  let initialPrompt = redactSecrets(`Task: ${task}\n\n${extraConstraints.join('\n')}`).slice(0, 3990);

  if (worktree) {
    try {
      const materialized = materializeMissionContext({
        worktreeDir: worktree.workingDirectory,
        missionTitle: input.missionTitle,
        objective: task,
        vertical: input.vertical,
        agent: input.agent,
        skills: input.skills,
        mcps: input.mcps,
        plugins: input.plugins,
        brainMemories: input.memories ?? [],
        extraConstraints,
      });
      briefPath = materialized.briefPath;
      mcpConfigPath = materialized.mcpConfigPath;
      initialPrompt = materialized.compactInitialPrompt;
    } catch {
      // Fall back to direct prompt if materialization fails
    }
  }

  const httpServers = input.mcps
    .filter((m) => m.enabled && m.transport === 'http' && Boolean(m.endpointUrl))
    .map((m) => ({
      slug: m.slug,
      endpointUrl: m.endpointUrl as string,
      tools: m.tools,
      bearerTokenEnv: m.secretEnvVar,
    }));

  const multiCliMcp: MultiCliMcpConfig = {
    legacyMissionMcp: input.mcp,
    mcpConfigFilePath: mcpConfigPath,
    httpServers,
  };

  const result = await spawnHerdrPane({
    paneId: input.paneId,
    cliBinary: input.cliBinary,
    workingDirectory: targetWorkingDir,
    mcp: input.mcp,
    multiCliMcp,
    machineLabel: input.machineLabel,
    initialPrompt,
    cliArgs: herdrModelArgs(input.cliId, input.model),
  });

  if (!result.nativePaneId && worktree) {
    worktree.removeIfClean();
  }

  return {
    ...result,
    workingDirectory: result.nativePaneId ? targetWorkingDir : input.cwd,
    baseCommitSha: result.nativePaneId && worktree ? worktree.baseCommitSha : undefined,
    baseBranch: result.nativePaneId && worktree ? worktree.branch : undefined,
    branchName: result.nativePaneId && worktree ? worktree.branchName : undefined,
    briefPath: result.nativePaneId ? briefPath : undefined,
  };
}

export function createHerdrFabricRouter(store: CommandCenterStore, helpers: HerdrRouterHelpers): Router {
  const router = express.Router();
  const { requirePerm, canAccessProjectId, denyProjectAccess } = helpers;

  function sharedBrainContext(
    user: StoredUser,
    projectId: string | undefined,
    repositoryId: string | undefined,
    verticalId: string | undefined,
    query: string | undefined,
  ) {
    const state = store.getState();
    const project = state.projects.find((item) => item.id === projectId);
    const index =
      repositoryId && projectId
        ? state.projectIndexes.find((item) => item.repositoryId === repositoryId && item.projectId === projectId)
        : undefined;
    const entries = state.memoryEntries.filter(
      (entry) =>
        entry.status !== 'invalidated' &&
        (!entry.repositoryId || entry.repositoryId === repositoryId) &&
        (!entry.verticalId || entry.verticalId === verticalId),
    );
    const scoped = retrieveScopedMemory(entries, {
      projectId,
      verticalIds: verticalId ? [verticalId] : undefined,
      query,
      limit: 12,
      canAccessProjectId: (id) => !id || (id === projectId && canAccessProjectId(user, id)),
    });
    // Also always include repo best_practice, lesson_learned, and security_guardrail memories
    const ruleTypes = new Set(['best_practice', 'lesson_learned', 'security_guardrail', 'architecture', 'coding_convention']);
    const ruleEntries = entries.filter(
      (m) =>
        ruleTypes.has(m.type) &&
        (!m.projectId || (m.projectId === projectId && canAccessProjectId(user, m.projectId))),
    );
    const seen = new Set(scoped.map((m) => m.id));
    const memories = [...scoped, ...ruleEntries.filter((m) => !seen.has(m.id))].slice(0, 30);
    return { project, index, memories };
  }

  function resolveDynamicStackForMission(input: {
    vertical?: EngineeringVertical;
    agent?: Agent;
    explicitSkillSlugs?: string[];
    explicitMcpIds?: string[];
    explicitPluginIds?: string[];
  }): { skills: AgentSkill[]; mcps: InstalledMcpServer[]; plugins: InstalledPlugin[] } {
    const state = store.getState();
    const skillSlugs = new Set<string>([
      ...(input.explicitSkillSlugs ?? []),
      ...(input.agent?.assignedSkillSlugs ?? []),
      ...(input.vertical?.assignedSkillSlugs ?? []),
    ]);
    const skills =
      skillSlugs.size > 0
        ? state.agentSkills.filter((s) => s.trustStatus === 'approved' && skillSlugs.has(s.slug))
        : state.agentSkills.filter((s) => s.trustStatus === 'approved').slice(0, 6);

    const enabledMcps = state.installedMcpServers.filter((m) => m.enabled);
    const mcpIds = new Set<string>([
      ...(input.explicitMcpIds ?? []),
      ...(input.agent?.assignedMcpServerIds ?? []),
      ...(input.vertical?.assignedMcpServerIds ?? []),
    ]);
    const mcps =
      mcpIds.size > 0
        ? enabledMcps.filter((m) => mcpIds.has(m.id) || mcpIds.has(m.slug))
        : enabledMcps;

    const enabledPlugins = state.installedPlugins.filter((p) => p.enabled);
    const pluginIds = new Set<string>([
      ...(input.explicitPluginIds ?? []),
      ...(input.agent?.assignedPluginIds ?? []),
      ...(input.vertical?.assignedPluginIds ?? []),
    ]);
    const plugins =
      pluginIds.size > 0
        ? enabledPlugins.filter((p) => pluginIds.has(p.id) || pluginIds.has(p.slug))
        : enabledPlugins;

    return { skills, mcps, plugins };
  }

  function verticalLaunchError(
    vertical: EngineeringVertical | undefined,
    repositoryId: string | undefined,
    agent?: Agent,
  ) {
    if (!vertical && !agent) return 'Select an active vertical or custom agent profile.';
    if (vertical && vertical.status !== 'active') return 'Select an active agent profile.';
    if (
      vertical &&
      vertical.accessibleRepositoryIds.length &&
      (!repositoryId || !vertical.accessibleRepositoryIds.includes(repositoryId))
    ) {
      return 'This repository is outside the agent profile’s configured scope.';
    }
    if (
      agent &&
      agent.repositoryPermissions.length > 0 &&
      (!repositoryId || !agent.repositoryPermissions.includes(repositoryId))
    ) {
      return 'This repository is outside the custom agent’s configured repository scope.';
    }
    const maxConcurrent = agent?.maxConcurrentRuns ?? vertical?.operationalLimits.maxConcurrentRuns ?? 4;
    const running = store
      .getState()
      .herdrSessions.filter(
        (session) =>
          (agent ? session.agentId === agent.id : session.verticalId === vertical?.id) &&
          ['idle', 'running', 'awaiting_input'].includes(session.state),
      ).length;
    if (running >= maxConcurrent) {
      return 'This agent profile has reached its concurrent mission limit.';
    }
    return undefined;
  }

  function needsPlanApproval(plan: OrchestrationPlan) {
    return (
      plan.securityPolicyGate.required &&
      !store
        .getState()
        .approvals.some((approval) => approval.id === plan.securityPolicyGate.approvalId && approval.status === 'approved')
    );
  }

  function recordSpan(
    name: string,
    status: 'ok' | 'error' | 'blocked',
    startedAtMs: number,
    attributes: Record<string, string | number | boolean>,
  ): void {
    recordTelemetrySpan(store, {
      name,
      component: 'herdr_fabric',
      status,
      startedAtMs,
      attributes,
    });
  }

  // 1. Live Herdr runtime status, 13-CLI capability matrix, sessions, machines & registered Herdr agents
  router.get('/autonomous/herdr/status', requirePerm('read', 'herdr_fabric'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const catalog = await getHerdrCliCatalogAsync();
    const runtime = await probeHerdrRuntime(catalog, state.herdrMachines.length);
    const sessions = state.herdrSessions
      .filter((s) => canAccessProjectId(user, s.projectId))
      .map((s) => ({
        ...s,
        terminalBuffer: store.getHerdrTerminalLines(s, 200),
      }));
    const registeredAgents = state.agents.filter((a) => a.provider === 'herdr');

    res.json({
      runtime,
      catalog,
      sessions,
      machines: state.herdrMachines,
      registeredAgents,
      verticalCliBindings: state.verticalCliBindings,
      architecture: {
        brain: 'Central Brain + Engineering Governor (decides, plans, assigns, verifies)',
        controlPlane: 'EROS Control Plane + Policy Engine (policy, approvals, budgets, tasks, evidence)',
        executionFabric: [
          { id: 'herdr', name: 'Herdr Multi-CLI Runtime', role: 'Persistent CLI panes, remote SSH runners & live streaming', replaceable: true },
          { id: 'openhands', name: 'OpenHands Agent Server', role: 'Sandboxed remote coding agent SDK', replaceable: true },
          { id: 'mcp', name: 'Unified Store MCP (HTTP + Stdio)', role: 'Governed external & local tool protocol', replaceable: true },
          { id: 'github', name: 'GitHub REST & Actions', role: 'Repositories, PRs & CI/CD pipelines', replaceable: true },
        ],
      },
    });
  });

  // 1b. Bind any Vertical Agent (V01..V12) to a Herdr CLI Engine
  router.patch('/autonomous/herdr/vertical-binding', requirePerm('governance:write', 'herdr_fabric'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const verticalId = str(req.body?.verticalId, 60);
    const cliId = str(req.body?.cliId, 60);
    const state = store.getState();

    const vertical = state.verticals.find((v) => v.id === verticalId);
    if (!vertical) {
      res.status(404).json({ error: `Vertical agent "${verticalId}" not found` });
      return;
    }
    const profile = getHerdrCliCatalog().find((c) => c.id === cliId);
    if (!profile) {
      res.status(400).json({ error: `Unknown Herdr CLI "${cliId}"` });
      return;
    }

    state.verticalCliBindings[verticalId] = cliId;
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:bind_vertical_cli',
      resourceType: 'vertical',
      resourceId: verticalId,
      outcome: 'success',
      details: `Bound vertical agent ${vertical.code} (${vertical.name}) -> Herdr CLI ${profile.name} (${profile.supportTier})`,
    });
    store.save();

    res.json({ verticalId, cliId, verticalCliBindings: state.verticalCliBindings });
  });

  // 1c. Reconcile & adopt live Herdr panes after restarts or external CLI spawns
  router.post('/autonomous/herdr/reconcile', requirePerm('runs:manage', 'herdr_fabric'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const machineId = str(req.body?.machineId, 80) || undefined;
    const projectId = str(req.body?.projectId, 80) || undefined;
    const verticalId = str(req.body?.verticalId, 60) || undefined;
    const machine = machineId ? store.getState().herdrMachines.find((m) => m.id === machineId) : undefined;
    if (machineId && !machine) {
      res.status(404).json({ error: 'Selected Herdr machine not found.' });
      return;
    }
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'herdr_fabric', projectId, projectId);
      return;
    }
    const result = await reconcileHerdrSessions(store, user.email, {
      machineId: machine?.id,
      machineLabel: machine?.label,
      projectId,
      verticalId,
    });
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:reconcile',
      resourceType: 'herdr_fabric',
      resourceId: machine?.id ?? 'local',
      outcome: 'success',
      details: result.detail,
    });
    res.json({ result, sessions: store.getState().herdrSessions.filter((s) => canAccessProjectId(user, s.projectId)) });
  });





  // 2. Register a Herdr CLI into the Unified Agent Registry
  router.post('/autonomous/herdr/register-cli', requirePerm('runs:manage', 'agent'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const cliId = str(req.body?.cliId, 60);
    const catalog = await getHerdrCliCatalogAsync();
    const profile = catalog.find((c) => c.id === cliId);
    if (!profile) {
      res.status(404).json({ error: `Unknown Herdr CLI profile "${cliId}"` });
      return;
    }

    const state = store.getState();
    const existing = state.agents.find((a) => a.provider === 'herdr' && a.model === profile.id);
    if (existing) {
      res.json({ agent: existing, alreadyRegistered: true });
      return;
    }

    const runtime = await probeHerdrRuntime(catalog, state.herdrMachines.length);
    const isOperational = runtime.installed && profile.binaryInstalledLocally;
    const ts = nowIso();
    const agent: Agent = {
      id: `agt-herdr-${profile.id}`,
      name: `${profile.name} (Herdr)`,
      type:
        profile.recommendedVerticalIds.includes('v04-security') || profile.recommendedVerticalIds.includes('v09-code-review')
          ? 'review'
          : profile.recommendedVerticalIds.includes('v05-devops')
            ? 'devops'
            : 'coding',
      provider: 'herdr',
      preferredCliId: profile.id,
      maxConcurrentRuns: 2,
      maxCostPerRunUsd: 10,
      status: isOperational ? 'idle' : 'offline',
      adapterStatus: isOperational ? 'connected' : 'unconfigured',
      availability: isOperational ? 'available' : 'offline',
      model: profile.id,
      capabilities: [...profile.defaultCapabilities, `herdr:${profile.supportTier}`],
      supportedTools: ['herdr.spawn_pane', 'herdr.send_prompt', 'herdr.capture_output', 'herdr.send_keys', 'git.diff'],
      assignedVerticalIds: [...profile.recommendedVerticalIds],
      projectPermissions: [],
      repositoryPermissions: [],
      usage: { totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 },
      totalCostUsd: 0,
      totalRuns: 0,
      createdAt: ts,
      updatedAt: ts,
    };

    state.agents.unshift(agent);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:register_cli_agent',
      resourceType: 'agent',
      resourceId: agent.id,
      outcome: 'success',
      details: `Registered ${profile.name} in Unified Agent Registry via Herdr Execution Fabric (tier=${profile.supportTier}, operational=${isOperational})`,
    });
    store.save();

    res.status(201).json({ agent, alreadyRegistered: false });
  });

  // 3. Route a Central Brain OrchestrationPlan to parallel Herdr CLIs
  router.post('/autonomous/herdr/route-plan', requirePerm('runs:manage', 'herdr_fabric'), async (req: AuthedHerdrRequest, res) => {
    const started = Date.now();
    const user = req.autcirUser!;
    const state = store.getState();
    const planId = str(req.body?.planId, 80);
    const spawnSessions = Boolean(req.body?.spawnSessions);
    const machineId = str(req.body?.machineId, 80) || undefined;
    const machine = machineId ? state.herdrMachines.find((m) => m.id === machineId) : undefined;

    const plan = state.orchestrationPlans.find((p) => p.id === planId);
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (plan.projectId && !canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'herdr_fabric', plan.id, plan.projectId);
      return;
    }

    const recommendations = buildHerdrPlanRouting(plan).map((recommendation) => {
      const bound = getHerdrCliDefinition(state.verticalCliBindings[recommendation.verticalId]);
      return bound
        ? {
            ...recommendation,
            recommendedCliId: bound.id,
            recommendedCliName: bound.name,
            supportTier: bound.supportTier,
            rationale: 'Uses the configured CLI for this agent profile.',
          }
        : recommendation;
    });
    const createdSessions: HerdrSession[] = [];

    if (spawnSessions) {
      if (needsPlanApproval(plan)) {
        res.status(409).json({ error: 'Approve the plan before dispatching its agents.' });
        return;
      }
      const repositoryId = str(req.body?.repositoryId, 80);
      const projectRepositories = plan.projectId
        ? state.repositories.filter((r) => r.projectId === plan.projectId && r.localPath)
        : [];
      const repo = repositoryId
        ? state.repositories.find((r) => r.id === repositoryId)
        : projectRepositories.length === 1
          ? projectRepositories[0]
          : undefined;
      if (repo && !canAccessProjectId(user, repo.projectId)) {
        denyProjectAccess(user, res, 'herdr_fabric', plan.id, repo.projectId);
        return;
      }
      if ((plan.projectId || repositoryId) && (!repo?.localPath || (plan.projectId && repo.projectId !== plan.projectId))) {
        res.status(409).json({ error: 'Select a local clone belonging to this plan before dispatching agents.' });
        return;
      }
      if (!machine && repo?.localPath && !existsSync(resolve(repo.localPath))) {
        res.status(409).json({ error: 'The attached local clone is unavailable.' });
        return;
      }
      const cwd = repo?.localPath ? resolve(repo.localPath) : process.cwd();

      const eligibleRecs = recommendations
        .filter((rec) => {
          const step = plan.steps.find((item) => item.id === rec.stepId);
          const vertical = state.verticals.find((item) => item.id === rec.verticalId);
          if (!step || !['pending', 'ready'].includes(step.status)) return false;
          if (step.dependsOnStepIds.some((id) => plan.steps.find((item) => item.id === id)?.status !== 'completed')) {
            return false;
          }
          if (verticalLaunchError(vertical, repo?.id)) return false;
          if (
            state.herdrSessions.some(
              (session) =>
                session.planId === plan.id &&
                session.stepId === step.id &&
                ['idle', 'running', 'awaiting_input'].includes(session.state),
            )
          ) {
            return false;
          }
          return true;
        })
        .slice(0, 6);

      // Launch ready plan steps concurrently (non-blocking!)
      const launched = await Promise.all(
        eligibleRecs.map(async (rec) => {
          const step = plan.steps.find((item) => item.id === rec.stepId)!;
          const vertical = state.verticals.find((item) => item.id === rec.verticalId);
          const profile = getHerdrCliDefinition(rec.recommendedCliId);
          if (!profile) return null;
          const paneId = `autcir-${plan.id.slice(-4)}-${rec.stepId.slice(-4)}-${profile.id.slice(0, 8)}`.replace(
            /[^a-zA-Z0-9._-]/g,
            '-',
          );
          const prompt = `[AutCir Plan ${plan.id} / ${rec.verticalId}] ${rec.stepTitle}\nObjective: ${plan.objective}`;
          const stack = resolveDynamicStackForMission({ vertical });

          const spawnRes = await launchMission({
            paneId,
            cliBinary: profile.binary,
            cliId: profile.id,
            cwd,
            missionTitle: `${rec.stepTitle} (${profile.name})`,
            prompt,
            repositoryName: repo?.fullName,
            vertical,
            skills: stack.skills,
            mcps: stack.mcps,
            plugins: stack.plugins,
            plan,
            step,
            brainSessionId: plan.sessionId,
            machineLabel: machine?.label,
            ...sharedBrainContext(user, plan.projectId ?? repo?.projectId, repo?.id, vertical?.id, prompt),
          });

          const ts = nowIso();
          const session: HerdrSession = {
            id: `hs-${randomUUID().slice(0, 8)}`,
            paneId: spawnRes.nativePaneId ?? paneId,
            cliId: profile.id,
            cliName: profile.name,
            supportTier: profile.supportTier,
            executionMode: spawnRes.executionMode,
            machineId: machine?.id,
            machineLabel: machine?.label,
            projectId: plan.projectId ?? repo?.projectId,
            repositoryId: repo?.id,
            repositoryFullName: repo?.fullName,
            workingDirectory: spawnRes.workingDirectory,
            branchName: spawnRes.branchName,
            baseCommitSha: spawnRes.baseCommitSha,
            baseBranch: spawnRes.baseBranch,
            briefPath: spawnRes.briefPath,
            verticalId: rec.verticalId,
            brainSessionId: plan.sessionId,
            planId: plan.id,
            stepId: rec.stepId,
            title: `${rec.stepTitle} (${profile.name})`,
            state: spawnRes.state,
            activeSkillSlugs: stack.skills.map((s) => s.slug),
            activeMcpServerIds: stack.mcps.map((m) => m.id),
            activePluginIds: stack.plugins.map((p) => p.id),
            budgetLimitUsd: vertical?.operationalLimits.maxCostPerRunUsd,
            idleTimeoutMinutes: 30,
            lastPrompt: redactSecrets(prompt),
            lastActivityAt: ts,
            terminalBuffer: [],
            createdBy: user.email,
            createdAt: ts,
            updatedAt: ts,
          };
          store.appendHerdrTerminalLines(session, [
            {
              timestamp: ts,
              stream: 'system',
              text: `[Herdr Fabric] Routed ${rec.verticalId} -> ${profile.name} (${profile.supportTier})${machine ? ` @ ${machine.label}` : ''}`,
            },
            { timestamp: ts, stream: 'prompt', text: `$ ${profile.binary} :: ${rec.stepTitle}` },
            { timestamp: ts, stream: spawnRes.ok ? 'stdout' : 'system', text: redactSecrets(spawnRes.output) },
          ]);
          return session;
        }),
      );

      for (const session of launched) {
        if (!session) continue;
        state.herdrSessions.unshift(session);
        createdSessions.push(session);
      }

      if (state.herdrSessions.length > 120) state.herdrSessions.length = 120;
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'herdr:route_plan',
        resourceType: 'orchestration_plan',
        resourceId: plan.id,
        outcome: 'success',
        details: `Routed plan ${plan.id} to ${createdSessions.length} Herdr CLI session(s)`,
      });
      recordSpan('herdr.route_plan', 'ok', started, { planId: plan.id, sessions: createdSessions.length });
    }

    res.json({ planId: plan.id, recommendations, createdSessions });
  });

  // 4. Spawn a single Herdr CLI session (unified Vertical + Custom Agent + Dynamic Stack + Multi-Machine)
  router.post('/autonomous/herdr/sessions', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const started = Date.now();
    const user = req.autcirUser!;
    const state = store.getState();

    const agentId = str(req.body?.agentId, 80) || undefined;
    const customAgent = agentId ? state.agents.find((a) => a.id === agentId) : undefined;
    if (agentId && !customAgent) {
      res.status(404).json({ error: 'Selected agent profile not found.' });
      return;
    }

    const requestedCliId = str(req.body?.cliId, 60) || customAgent?.preferredCliId || '';
    const profile = getHerdrCliDefinition(requestedCliId);
    if (!profile) {
      res.status(400).json({ error: `Unsupported Herdr CLI "${requestedCliId}"` });
      return;
    }
    // The model belongs to the chosen CLI: only an id that CLI accepts is kept, else its default runs.
    const requestedModelRaw = str(req.body?.model, 120) || '';
    const requestedModel = herdrAcceptsModel(profile.id, requestedModelRaw) ? requestedModelRaw.trim() : '';

    const machineId = str(req.body?.machineId, 80) || undefined;
    const machine = machineId ? state.herdrMachines.find((m) => m.id === machineId) : undefined;
    if (machineId && !machine) {
      res.status(404).json({ error: 'Selected remote Herdr machine not found.' });
      return;
    }

    const requestedProjectId = str(req.body?.projectId, 80) || undefined;
    const repositoryId = str(req.body?.repositoryId, 80) || undefined;
    const attached = requestedProjectId
      ? state.repositories.filter((item) => item.projectId === requestedProjectId && item.localPath)
      : [];
    const repo = repositoryId
      ? state.repositories.find((item) => item.id === repositoryId)
      : attached.length === 1
        ? attached[0]
        : undefined;
    if (repositoryId && !repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    const projectId = repo?.projectId ?? requestedProjectId;
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'herdr_session', projectId, projectId);
      return;
    }
    if (repo && requestedProjectId && requestedProjectId !== repo.projectId) {
      res.status(400).json({ error: 'Repository belongs to a different project' });
      return;
    }
    if (!machine && repo && (!repo.localPath || !existsSync(resolve(repo.localPath)))) {
      res.status(409).json({ error: 'Attach a local clone of the selected repository before starting the mission' });
      return;
    }
    if (!machine && projectId && !repo) {
      res.status(409).json({ error: 'Select an attached local checkout for this project mission.' });
      return;
    }

    const verticalId =
      str(req.body?.verticalId, 60) || customAgent?.assignedVerticalIds[0] || profile.recommendedVerticalIds[0];
    const planId = str(req.body?.planId, 80) || undefined;
    const plan = planId
      ? state.orchestrationPlans.find((item) => item.id === planId && item.projectId === projectId)
      : undefined;
    if (planId && !plan) {
      res.status(404).json({ error: 'Plan is unavailable in this project.' });
      return;
    }
    if (plan && needsPlanApproval(plan)) {
      res.status(409).json({ error: 'Approve the plan before dispatching its agents.' });
      return;
    }
    const stepId = str(req.body?.stepId, 80);
    const step = stepId ? plan?.steps.find((item) => item.id === stepId && item.verticalId === verticalId) : undefined;
    if (
      stepId &&
      (!step ||
        !['pending', 'ready'].includes(step.status) ||
        step.dependsOnStepIds.some((id) => plan?.steps.find((item) => item.id === id)?.status !== 'completed'))
    ) {
      res.status(409).json({ error: 'This step is unavailable or still waiting for its dependencies.' });
      return;
    }

    const vertical = state.verticals.find((item) => item.id === verticalId);
    const verticalError = verticalLaunchError(vertical, repo?.id, customAgent);
    if (verticalError) {
      res.status(409).json({ error: verticalError });
      return;
    }

    const title =
      str(req.body?.title, 160) ||
      `${customAgent ? customAgent.name : profile.name} Session (${vertical?.code || verticalId || 'engineering'})`;
    const initialPrompt = str(req.body?.initialPrompt, 3000) || undefined;
    const streamSessionId = str(req.body?.streamSessionId, 80) || undefined;
    const budgetLimitUsdRaw = Number(req.body?.budgetLimitUsd);
    const budgetLimitUsd =
      Number.isFinite(budgetLimitUsdRaw) && budgetLimitUsdRaw > 0 && budgetLimitUsdRaw <= 500
        ? budgetLimitUsdRaw
        : customAgent?.maxCostPerRunUsd ?? vertical?.operationalLimits.maxCostPerRunUsd ?? 10;
    const idleTimeoutRaw = Number(req.body?.idleTimeoutMinutes);
    const idleTimeoutMinutes =
      Number.isFinite(idleTimeoutRaw) && idleTimeoutRaw >= 5 && idleTimeoutRaw <= 240 ? idleTimeoutRaw : 30;

    // Non-bypassable Policy Engine check
    const policyEval = evaluateGovernanceProposal(
      {
        actorType: 'brain',
        responsibility: 'DELEGATE',
        riskLevel: 'medium',
        actionType: `herdr_spawn:${profile.id}`,
        destructive: false,
        budgetLimitUsd,
        requestedTools: [],
        projectId,
      },
      {
        policies: state.policies,
        budgets: state.budgets,
        capabilities: state.capabilities,
        skills: state.agentSkills,
      },
    );
    if (policyEval.verdict === 'deny') {
      res.status(403).json({ error: `Blocked by Policy Engine: ${policyEval.reasons.join(' ')}`, policyEval });
      return;
    }

    let mcp: MissionMcp | undefined;
    if (req.body?.mcp !== undefined) {
      const tools: unknown = req.body.mcp?.tools;
      const bearerTokenEnv: unknown = req.body.mcp?.bearerTokenEnv;
      if (
        bearerTokenEnv !== undefined &&
        (typeof bearerTokenEnv !== 'string' || !/^VDO_MCP_[A-Z0-9_]{1,48}$/.test(bearerTokenEnv))
      ) {
        res.status(400).json({ error: 'Use a dedicated VDO_MCP_ environment variable for the agent credential.' });
        return;
      }
      const integration = state.integrations.find((item) => item.id === 'mcp');
      if (
        !repo?.localPath ||
        !integration?.endpointUrl ||
        integration.status !== 'connected' ||
        req.body.mcp?.endpoint !== integration.endpointUrl ||
        (store.getIntegrationSecret('mcp') && !bearerTokenEnv) ||
        !Array.isArray(tools) ||
        tools.length < 1 ||
        tools.length > 10 ||
        !tools.every(
          (tool) =>
            typeof tool === 'string' &&
            /^[a-zA-Z0-9_.-]{1,160}$/.test(tool) &&
            integration.discoveredTools?.includes(tool),
        )
      ) {
        res.status(400).json({
          error: 'Select verified tools for a direct MCP mission. Authenticated endpoints require a dedicated environment variable.',
        });
        return;
      }
      const endpoint = integration.endpointUrl;
      const allowedTools = integration.discoveredTools;
      const resolved = await validateAndResolveExternalUrl(endpoint);
      if (
        !resolved.ok ||
        resolved.url.protocol !== 'https:' ||
        resolved.url.search ||
        resolved.url.hash ||
        integration.endpointUrl !== endpoint ||
        integration.discoveredTools !== allowedTools ||
        integration.status !== 'connected' ||
        (store.getIntegrationSecret('mcp') && !bearerTokenEnv)
      ) {
        res.status(400).json({ error: 'The MCP endpoint changed or is not a public HTTPS URL without credentials.' });
        return;
      }
      const currentVerticalError = verticalLaunchError(
        state.verticals.find((item) => item.id === verticalId),
        repo.id,
        customAgent,
      );
      if (currentVerticalError || (plan && needsPlanApproval(plan))) {
        res.status(409).json({ error: currentVerticalError ?? 'Approve the plan before dispatching its agents.' });
        return;
      }
      mcp = { endpoint, tools: [...new Set(tools as string[])], bearerTokenEnv };
    }

    const cwd =
      machine && typeof req.body?.remoteCwd === 'string' && req.body.remoteCwd.trim()
        ? str(req.body.remoteCwd, 240)
        : repo?.localPath && existsSync(resolve(repo.localPath))
          ? resolve(repo.localPath)
          : process.cwd();

    const paneId = `herdr-${profile.id.slice(0, 10)}-${randomUUID().slice(0, 6)}`.replace(/[^a-zA-Z0-9._-]/g, '-');
    const ts = nowIso();
    const conversation: BrainSession | undefined =
      !plan && projectId
        ? {
            id: `bsn-${randomUUID()}`,
            title,
            projectId,
            status: 'active',
            messages: [],
            createdByUserId: user.id,
            createdByName: user.name,
            createdAt: ts,
            updatedAt: ts,
          }
        : undefined;
    const brainSessionId = plan?.sessionId ?? conversation?.id;

    const stack = resolveDynamicStackForMission({
      vertical,
      agent: customAgent,
      explicitSkillSlugs: strArr(req.body?.activeSkillSlugs, 30, 80),
      explicitMcpIds: strArr(req.body?.activeMcpIds, 20, 80),
      explicitPluginIds: strArr(req.body?.activePluginIds, 20, 80),
    });

    const spawnRes = await launchMission({
      paneId,
      cliBinary: profile.binary,
      cliId: profile.id,
      cwd,
      missionTitle: title,
      prompt: initialPrompt,
      mcp,
      repositoryName: repo?.fullName,
      vertical,
      agent: customAgent,
      model: requestedModel || undefined,
      skills: stack.skills,
      mcps: stack.mcps,
      plugins: stack.plugins,
      plan,
      step,
      brainSessionId,
      machineLabel: machine?.label,
      ...sharedBrainContext(user, projectId, repo?.id, vertical?.id, initialPrompt),
    });

    if (conversation && spawnRes.nativePaneId) state.brainSessions.unshift(conversation);
    const session: HerdrSession = {
      id: `hs-${randomUUID().slice(0, 8)}`,
      paneId: spawnRes.nativePaneId ?? paneId,
      cliId: profile.id,
      cliName: profile.name,
      supportTier: profile.supportTier,
      executionMode: spawnRes.executionMode,
      machineId: machine?.id,
      machineLabel: machine?.label,
      projectId,
      repositoryId: repo?.id,
      repositoryFullName: repo?.fullName,
      workingDirectory: spawnRes.workingDirectory,
      branchName: spawnRes.branchName,
      baseCommitSha: spawnRes.baseCommitSha,
      baseBranch: spawnRes.baseBranch,
      briefPath: spawnRes.briefPath,
      verticalId,
      agentId: customAgent?.id,
      brainSessionId: spawnRes.nativePaneId ? brainSessionId : undefined,
      streamSessionId,
      planId,
      stepId: step?.id,
      title,
      state: spawnRes.state,
      activeSkillSlugs: stack.skills.map((s) => s.slug),
      activeMcpServerIds: stack.mcps.map((m) => m.id),
      activePluginIds: stack.plugins.map((p) => p.id),
      missionMcpTools: mcp?.tools,
      budgetLimitUsd,
      idleTimeoutMinutes,
      costUsd: 0,
      lastPrompt: initialPrompt ? redactSecrets(initialPrompt) : undefined,
      lastActivityAt: ts,
      terminalBuffer: [],
      createdBy: user.email,
      createdAt: ts,
      updatedAt: ts,
    };

    store.appendHerdrTerminalLines(session, [
      {
        timestamp: ts,
        stream: 'system',
        text: `[Herdr Fabric] Session ${session.paneId} · CLI=${profile.name}${machine ? ` @ ${machine.label}` : ''} · stack=${stack.skills.length} skills / ${stack.mcps.length} MCP / ${stack.plugins.length} plugins`,
      },
      ...(initialPrompt ? [{ timestamp: ts, stream: 'prompt' as const, text: redactSecrets(initialPrompt) }] : []),
      { timestamp: ts, stream: spawnRes.ok ? 'stdout' : 'system', text: redactSecrets(spawnRes.output) },
    ]);

    state.herdrSessions.unshift(session);
    if (state.herdrSessions.length > 120) state.herdrSessions.length = 120;

    if (customAgent) {
      customAgent.totalRuns += 1;
      customAgent.lastActivityAt = ts;
      customAgent.updatedAt = ts;
    }

    if (streamSessionId) {
      mirrorHerdrEventToStreamTimeline(store, session, {
        toolName: 'herdr_session_spawn',
        label: `Spawned ${profile.name} (${session.paneId})`,
        status: spawnRes.ok ? 'ok' : 'error',
        summary: `${session.title}${session.branchName ? ` on ${session.branchName}` : ''}`,
        contentMarkdown: spawnRes.ok
          ? `**Launched Herdr Session** \`${session.paneId}\` using **${profile.name}**${machine ? ` on \`${machine.label}\`` : ''}. Materialized ${stack.skills.length} skill(s), ${stack.mcps.length} MCP server(s), and Brain rules into \`.kepler/MISSION_BRIEF.md\`.`
          : `**Herdr Session Recorded** (\`${session.state}\`): ${redactSecrets(spawnRes.output)}`,
      });
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:session_spawn',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: spawnRes.ok ? 'success' : 'error',
      details: `Created Herdr session ${session.paneId} (${profile.name}, mode=${session.executionMode}, state=${session.state}, skills=${stack.skills.length}, mcps=${stack.mcps.length})`,
    });
    recordSpan(`herdr.spawn:${profile.id}`, spawnRes.ok ? 'ok' : 'blocked', started, {
      cliId: profile.id,
      executionMode: session.executionMode,
      supportTier: profile.supportTier,
    });
    realtimeBus.publish('herdr:updated', session.id, { sessionId: session.id, state: session.state });

    res.status(201).json({ session });
  });

  // 5. Send prompt to a Herdr pane (async, non-blocking)
  router.post('/autonomous/herdr/sessions/:id/send', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const session = store.getState().herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const commentId = str(req.body?.reviewCommentId, 64);
    const plan =
      commentId && session.planId
        ? store.getState().orchestrationPlans.find((item) => item.id === session.planId)
        : undefined;
    const comment = plan?.reviewComments?.find((item) => item.id === commentId);
    if (
      commentId &&
      (!plan ||
        !comment ||
        plan.projectId !== session.projectId ||
        !canAccessProjectId(user, plan.projectId) ||
        comment.planRevision !== plan.createdAt)
    ) {
      res.status(404).json({ error: 'Review comment is unavailable for this mission.' });
      return;
    }
    if (comment?.delivery) {
      if (comment.delivery.sessionId !== session.id) {
        res.status(409).json({ error: 'Feedback was already delivered to another session.' });
        return;
      }
      res.json({ session, dispatch: { ok: true, detail: 'Feedback already acknowledged.' } });
      return;
    }
    if (session.state === 'stopped' || session.worktreeClosedAt) {
      res.status(409).json({ error: 'This mission session has closed.' });
      return;
    }
    const prompt = comment ? `[Plan ${plan!.id} review: ${comment.targetLabel}] ${comment.body}` : str(req.body?.prompt, 4000);
    if (!prompt) {
      res.status(400).json({ error: 'Prompt text is required' });
      return;
    }

    const sendRes = await sendPromptToHerdrPane(session.paneId, prompt, session.machineLabel);
    const ts = nowIso();
    session.lastPrompt = redactSecrets(prompt);
    session.lastActivityAt = ts;
    store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'prompt', text: redactSecrets(prompt) },
      { timestamp: ts, stream: sendRes.ok ? 'stdout' : 'system', text: redactSecrets(sendRes.detail) },
    ]);
    if (sendRes.ok) {
      session.state = 'running';
      if (comment) comment.delivery = { sessionId: session.id, paneId: session.paneId, acknowledgedAt: ts };
    }
    session.updatedAt = ts;
    store.save();
    realtimeBus.publish('herdr:updated', session.id, { sessionId: session.id, state: session.state });

    res.json({ session, dispatch: sendRes });
  });

  // 5b. Generic Interactive Control Keys (`enter`, `esc`, `ctrl+c`, `y`, `n`, `tab`, `up`, `down`, `space`)
  router.post('/autonomous/herdr/sessions/:id/keys', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const key = str(req.body?.key, 16) as HerdrControlKey;
    if (!ALLOWED_CONTROL_KEYS.has(key)) {
      res.status(400).json({ error: `Unsupported key "${key}". Allowed keys: ${Array.from(ALLOWED_CONTROL_KEYS).join(', ')}` });
      return;
    }
    const result = await sendKeysToHerdrPane(session.paneId, key, session.machineLabel);
    const ts = nowIso();
    session.lastActivityAt = ts;
    session.updatedAt = ts;
    store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[Control Key] Sent "${key}" -> ${result.detail}` },
    ]);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:send_keys',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: result.ok ? 'success' : 'error',
      details: `Sent control key "${key}" to pane ${session.paneId}: ${result.detail}`,
    });
    realtimeBus.publish('herdr:updated', session.id, { sessionId: session.id, key });
    res.status(result.ok ? 200 : 409).json({ ok: result.ok, session, detail: result.detail });
  });

  // 5c. Split Pane (`herdr pane split`) for companion test/log runner
  router.post('/autonomous/herdr/sessions/:id/split', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const direction = req.body?.direction === 'down' ? 'down' : 'right';
    const result = await splitHerdrPane(session.paneId, direction, session.machineLabel);
    const ts = nowIso();
    if (result.ok && result.newPaneId) {
      session.splitPaneIds = [...(session.splitPaneIds ?? []), result.newPaneId];
    }
    session.updatedAt = ts;
    store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[Pane Split] ${result.detail}` },
    ]);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:pane_split',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: result.ok ? 'success' : 'error',
      details: result.detail,
    });
    res.status(result.ok ? 200 : 409).json({ ok: result.ok, newPaneId: result.newPaneId, session, detail: result.detail });
  });

  router.post('/autonomous/herdr/sessions/:id/mcp-approval', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((item) => item.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const { tool, decision } = req.body ?? {};
    if (
      session.state === 'stopped' ||
      typeof tool !== 'string' ||
      !session.missionMcpTools?.includes(tool) ||
      (decision !== 'allow' && decision !== 'deny')
    ) {
      res.status(400).json({ error: 'Invalid mission tool approval.' });
      return;
    }
    const ok = await respondToMissionMcpPrompt(session.paneId, tool, decision, session.machineLabel);
    if (!ok) {
      res.status(409).json({ error: 'The approval prompt changed. Capture the terminal again.' });
      return;
    }
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:mcp_approval',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: 'success',
      details: `${decision} once for vdo_mission.${tool}`,
    });
    res.json({ ok: true });
  });

  // 6. Capture / poll terminal output from Herdr pane (async + WAL + Telemetry)
  router.post('/autonomous/herdr/sessions/:id/capture', requirePerm('read', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const session = store.getState().herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }

    const cap = await captureHerdrPaneOutput(session.paneId, session.machineLabel);
    const ts = nowIso();
    if (cap.ok) {
      const lines = cap.lines.map((text) => ({ timestamp: ts, stream: 'stdout' as const, text }));
      store.appendHerdrTerminalLines(session, lines);
      if (cap.stateHint) session.state = cap.stateHint;
      const telemetry = extractTelemetryFromHerdrOutput(cap.lines);
      if (telemetry) {
        session.usage = telemetry;
        session.costUsd = Math.max(session.costUsd ?? 0, telemetry.estimatedCostUsd);
      }
      session.lastActivityAt = ts;
    } else if (cap.error) {
      store.appendHerdrTerminalLines(session, [{ timestamp: ts, stream: 'system', text: cap.error }]);
    }
    session.updatedAt = ts;
    store.save();

    res.json({
      session: { ...session, terminalBuffer: store.getHerdrTerminalLines(session, 250) },
      captureOk: cap.ok,
      notInstalled: Boolean(cap.notInstalled),
    });
  });

  // 7. Extract structured output & attach verifiable evidence to linked Brain Plan
  router.post('/autonomous/herdr/sessions/:id/collect-evidence', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const state = store.getState();
    const session = state.herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }

    const fullBuffer = store.getHerdrTerminalLines(session, 400);
    const evidence = extractStructuredEvidenceFromTerminal(fullBuffer);
    if (session.baseCommitSha) {
      try {
        const gitEvidence = inspectMissionDiff(session.workingDirectory, session.baseCommitSha);
        evidence.summary += ` · Git base ${session.baseCommitSha.slice(0, 12)} → HEAD ${gitEvidence.currentCommitSha.slice(0, 12)}`;
        evidence.git = gitEvidence;
      } catch {
        evidence.summary += ' · Git evidence unavailable';
      }
    }
    const targetPlanId = str(req.body?.planId, 80) || session.planId;
    if (targetPlanId && evidence.git) {
      const plan = state.orchestrationPlans.find((p) => p.id === targetPlanId);
      if (
        plan &&
        plan.projectId === session.projectId &&
        (!session.planId || plan.id === session.planId) &&
        canAccessProjectId(user, plan.projectId)
      ) {
        const evId = `ev-${randomUUID().slice(0, 6)}`;
        plan.evidence.push({
          id: evId,
          kind: 'audit_log',
          title: `Observed Git state (${session.cliName} / ${session.paneId})`,
          summary: [
            `Base ${session.baseCommitSha} → HEAD ${evidence.git.currentCommitSha}`,
            evidence.git.trackedDiff,
            evidence.git.status,
          ]
            .filter(Boolean)
            .join(' · '),
          verifiedBy: user.email,
          verifiedAt: nowIso(),
        });
        evidence.attachedToPlanId = plan.id;
        evidence.attachedEvidenceId = evId;
      }
    }

    const conversation = state.brainSessions.find(
      (entry) => entry.id === session.brainSessionId && entry.projectId === session.projectId,
    );
    if (conversation && evidence.git) {
      const recordedAt = nowIso();
      conversation.messages.push({
        id: `msg-${randomUUID()}`,
        role: 'brain',
        authorName: 'Herdr evidence',
        createdAt: recordedAt,
        planId: evidence.attachedToPlanId,
        content: redactSecrets(`Observed mission evidence from ${session.cliName} (${session.paneId}).\n${evidence.summary}`),
      });
      conversation.updatedAt = recordedAt;
    }

    session.structuredEvidence = evidence;
    session.updatedAt = nowIso();
    mirrorHerdrEventToStreamTimeline(store, session, {
      toolName: 'herdr_collect_evidence',
      label: `Evidence · ${session.paneId}`,
      status: 'ok',
      summary: evidence.summary,
      contentMarkdown: `**Herdr Mission Evidence** (\`${session.paneId}\`):\n\n${evidence.summary}`,
    });

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:collect_evidence',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: 'success',
      details: `${evidence.summary}${evidence.attachedToPlanId ? ` (attached to plan ${evidence.attachedToPlanId})` : ''}`,
    });
    store.save();

    res.json({ session, evidence });
  });

  // 7b. Worktree Delivery Pipeline: Diff, Commit, Apply to Base Branch, Open PR
  router.get('/autonomous/herdr/sessions/:id/diff', requirePerm('read', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    if (!existsSync(session.workingDirectory)) {
      res.status(409).json({ error: 'Mission worktree directory is no longer available on disk.' });
      return;
    }
    const diff = await getMissionFullDiff(session.id, session.workingDirectory, session.baseCommitSha, session.branchName);
    res.json({ diff });
  });

  router.post('/autonomous/herdr/sessions/:id/commit', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    const message = str(req.body?.message, 300) || `feat(mission): ${session.title}`;
    const result = await commitMissionWorktree(session.workingDirectory, message, user.name, user.email);
    const ts = nowIso();
    store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[Git Delivery] ${result.detail}` },
    ]);
    session.updatedAt = ts;
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:worktree_commit',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: result.ok ? 'success' : 'error',
      details: result.detail,
    });
    if (result.ok) {
      mirrorHerdrEventToStreamTimeline(store, session, {
        toolName: 'herdr_git_commit',
        label: `Committed ${result.commitSha?.slice(0, 8) ?? ''}`,
        status: 'ok',
        summary: result.detail,
        contentMarkdown: `**Committed Mission Worktree** (\`${session.branchName ?? 'HEAD'}\`): ${result.detail}`,
      });
    }
    res.status(result.ok ? 200 : 409).json({ ...result, session });
  });

  router.post('/autonomous/herdr/sessions/:id/apply-preview', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    if (!session.branchName || !session.baseBranch) {
      res.status(409).json({ error: 'Session does not have a tracked mission branch to compare.' });
      return;
    }
    const compared = await previewMissionApply(session.workingDirectory, session.branchName, session.baseBranch);
    if (!compared.ok) {
      res.status(409).json({ ok: false, error: compared.detail });
      return;
    }
    res.json({ ok: true, preview: compared.preview });
  });

  router.post('/autonomous/herdr/sessions/:id/apply', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    if (!session.branchName || !session.baseBranch) {
      res.status(409).json({ error: 'Session does not have a tracked mission branch to merge.' });
      return;
    }
    // G-PUBBLICA: nothing is applied before the comparison. The person sees the list of files that change and sends
    // back its hash; a list that changed since they looked is refused.
    const compared = await previewMissionApply(session.workingDirectory, session.branchName, session.baseBranch);
    if (!compared.ok) {
      res.status(409).json({ ok: false, error: compared.detail });
      return;
    }
    const confirmation = confirmApply(compared.preview, typeof req.body?.confirmChanges === 'string' ? req.body.confirmChanges : undefined);
    if (!confirmation.ok) {
      res.status(409).json({ ok: false, needsConfirmation: true, error: confirmation.reason, preview: compared.preview });
      return;
    }
    const result = await applyMissionToBaseBranch(session.workingDirectory, session.branchName, session.baseBranch);
    const ts = nowIso();
    store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[Git Apply] ${result.detail}` },
    ]);
    session.updatedAt = ts;
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:worktree_apply',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: result.ok ? 'success' : 'error',
      details: result.detail,
    });
    if (result.ok) {
      mirrorHerdrEventToStreamTimeline(store, session, {
        toolName: 'herdr_git_apply',
        label: `Merged into ${session.baseBranch}`,
        status: 'ok',
        summary: result.detail,
        contentMarkdown: `**Applied Mission Branch** \`${session.branchName}\` into \`${session.baseBranch}\`: ${result.detail}`,
      });
    }
    res.status(result.ok ? 200 : 409).json({ ...result, session });
  });

  router.post('/autonomous/herdr/sessions/:id/open-pr', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const session = state.herdrSessions.find((s) => s.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    if (!session.branchName || !session.repositoryFullName) {
      res.status(409).json({ error: 'A linked GitHub repository and mission branch are required to open a PR.' });
      return;
    }
    const pushRes = await pushMissionBranch(session.workingDirectory, session.branchName);
    if (!pushRes.ok) {
      res.status(409).json({ error: pushRes.detail });
      return;
    }
    const token = store.getIntegrationSecret('github');
    const prTitle = str(req.body?.title, 180) || session.title;
    const prBody =
      str(req.body?.body, 4000) ||
      `Automated mission PR generated from Herdr session \`${session.paneId}\` (${session.cliName}).\n\n${session.structuredEvidence?.summary ?? ''}`;
    const prRes = await createGitHubPullRequest(session.repositoryFullName, token, {
      title: prTitle,
      body: prBody,
      head: session.branchName,
      base: session.baseBranch || 'main',
    });
    if (!prRes.ok) {
      res.status(409).json({ error: prRes.error || 'Failed to open GitHub PR.' });
      return;
    }
    const ts = nowIso();
    session.prUrl = prRes.prUrl;
    session.updatedAt = ts;
    store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[GitHub PR] Opened ${prRes.prUrl}` },
    ]);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:open_pr',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: 'success',
      details: `Opened GitHub PR ${prRes.prUrl} for branch ${session.branchName}`,
    });
    mirrorHerdrEventToStreamTimeline(store, session, {
      toolName: 'herdr_open_pr',
      label: `Opened PR #${prRes.number ?? ''}`,
      status: 'ok',
      summary: prRes.prUrl || 'PR created',
      contentMarkdown: `**Pull Request Opened**: [${prTitle}](${prRes.prUrl})`,
    });
    res.json({ ok: true, prUrl: prRes.prUrl, number: prRes.number, session });
  });

  // 8. Stop a Herdr pane cleanly (async)
  router.post('/autonomous/herdr/sessions/:id/stop', requirePerm('runs:manage', 'herdr_session'), async (req: AuthedHerdrRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const session = store.getState().herdrSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found' });
      return;
    }
    if (session.projectId && !canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }

    const stopRes = await stopHerdrPane(session.paneId, session.machineLabel);
    const ts = nowIso();
    if (stopRes.ok) {
      session.state = 'stopped';
      session.stoppedAt = ts;
    }
    session.updatedAt = ts;
    store.appendHerdrTerminalLines(session, [{ timestamp: ts, stream: 'system', text: stopRes.detail }]);

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'herdr:session_stop',
      resourceType: 'herdr_session',
      resourceId: session.id,
      outcome: stopRes.ok ? 'success' : 'error',
      details: redactSecrets(stopRes.detail),
    });
    store.save();
    realtimeBus.publish('herdr:updated', session.id, { sessionId: session.id, state: session.state });

    if (!stopRes.ok) {
      res.status(409).json({ error: redactSecrets(stopRes.detail), session });
      return;
    }
    res.json({ session });
  });

  router.post('/autonomous/herdr/sessions/:id/close-worktree', requirePerm('runs:manage', 'herdr_session'), (req: AuthedHerdrRequest, res: Response) => {
    const user = req.autcirUser!;
    const session = store.getState().herdrSessions.find((entry) => entry.id === paramStr(req.params.id));
    if (!session) {
      res.status(404).json({ error: 'Herdr session not found.' });
      return;
    }
    if (!canAccessProjectId(user, session.projectId)) {
      denyProjectAccess(user, res, 'herdr_session', session.id, session.projectId);
      return;
    }
    if (session.state !== 'stopped' || !session.baseCommitSha || session.worktreeClosedAt) {
      res.status(409).json({ error: 'Stop the session before closing its active worktree.' });
      return;
    }
    try {
      removeCleanMissionWorktree(session.workingDirectory, session.baseCommitSha);
    } catch (error) {
      res.status(409).json({ error: redactSecrets(error instanceof Error ? error.message : String(error)) });
      return;
    }
    session.worktreeClosedAt = nowIso();
    store.save();
    res.json({ session });
  });

  return router;
}
