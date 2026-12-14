import { randomUUID } from 'node:crypto';
import type { AgentRun, HerdrSession, OrchestrationPlan, OrchestrationStep } from '../../shared/commandCenter';
import { buildHerdrPlanRouting, getHerdrCliDefinition, spawnHerdrPane } from '../integrations/herdr';
import { buildApprovedMcpServers, materializeMissionContext } from '../integrations/missionContextMaterializer';
import { type ProtectedMcpConfig, verifyProtectedMcpConfig, writeProtectedMcpConfig } from '../integrations/protectedMcpConfig';
import { machineWaitReason, readMachine, runningHeavyPanes } from '../integrations/machineLoad';
import { createMissionWorktree } from '../integrations/missionWorktree';
import { dispatchOpenHandsRun } from '../integrations/openhands';
import { emitOtelSpan } from '../integrations/telemetryAndAlerts';
import { realtimeBus } from '../realtimeBus';
import { redactSecrets } from '../security';
import type { CommandCenterStore } from '../store';
import { retrieveScopedMemory, selectBestAgentForVertical } from './engine';
import { type ProtectedGuardConfig, verifyProtectedGuardConfig, writeProtectedGuardConfig } from '../integrations/protectedGuardConfig';
import { readRulesBundle } from '../integrations/repoRules';
import { proofLabelForSession, remoteProofInstructions } from '../integrations/remoteProof';
import { isCustomerNode, launchCapReason, readClaudeUsage } from '../guards/usageCaps';
import { buildClaudeLaunchArgs, selectClaudeModel, verticalIsHeavy, verticalIsReview, verticalNeedsRemoteProof } from './launchPolicy';
import { annotateStepRoutes, chooseRoute, loadEnginesState, loadRouteTable } from './routeTable';
import { PROOF_QUEUE_RANK, proofQueueClassOf, proofQueueLineForStep } from './proofQueue';

function nowIso(): string {
  return new Date().toISOString();
}

export interface PlanDispatchResult {
  dispatchedRuns: AgentRun[];
  dispatchedHerdrSessions: HerdrSession[];
  runtimeNotice: string;
}


/**
 * Launches the given DAG steps of a plan (Herdr pane, OpenHands run, or a recorded review_required stop).
 * Used by the monitor that starts a step once its dependencies finish.
 */
export async function dispatchPlanSteps(
  store: CommandCenterStore,
  plan: OrchestrationPlan,
  steps: OrchestrationStep[],
  actor: { email: string },
  machineLabel?: string,
): Promise<PlanDispatchResult> {
  const state = store.getState();
  const ts = nowIso();
  if (steps.length === 0) {
    return {
      dispatchedRuns: [],
      dispatchedHerdrSessions: [],
      runtimeNotice: 'No step is ready to start: every step is completed, running, or waiting for a dependency.',
    };
  }
  const dispatchedRuns: AgentRun[] = [];
  const dispatchedHerdrSessions: import('../../shared/commandCenter').HerdrSession[] = [];
  const repo = state.repositories.find((r) => r.projectId === plan.projectId);
  const routingRecs = buildHerdrPlanRouting(plan);
  const routeTable = loadRouteTable();
  const enginesState = loadEnginesState();
  let runtimeNotice = 'Authorized for engineering execution. No live Herdr or OpenHands runtime is currently active; record verifiable evidence after completing the step.';

  for (const s of plan.steps) {
    if (s.status === 'awaiting_approval' || s.status === 'blocked') {
      s.status = steps.some((d) => d.id === s.id) ? 'ready' : 'pending';
    }
  }

  // The single queue decides who starts when a slot is free: a release, then a correction, then normal work.
  const orderedSteps = [...steps].sort(
    (a, b) => PROOF_QUEUE_RANK[proofQueueClassOf(a)] - PROOF_QUEUE_RANK[proofQueueClassOf(b)],
  );

  for (const step of orderedSteps) {
    const agent =
      (step.assignedAgentId
        ? state.agents.find((a) => a.id === step.assignedAgentId)
        : selectBestAgentForVertical(step.verticalId, state.agents, plan.projectId)) ?? undefined;

    // Priority 1: Native Herdr Verticalized Execution Fabric (default for local checkouts & custom/verticalized agents)
    const preferOpenHands = agent?.provider === 'openhands' && Boolean(agent.endpointUrl || state.integrations.find((i) => i.id === 'openhands')?.endpointUrl);
    if (!preferOpenHands && repo?.localPath) {
      const rec = routingRecs.find((r) => r.stepId === step.id);
      // KS-1: the route table (read fresh: provider state changes) picks agent and model for this step.
      // Without a table, or without a usable route, the choice stays what it was.
      if (!step.kind || !step.level) annotateStepRoutes([step], plan.riskLevel, routeTable, enginesState);
      const routed = chooseRoute(step, routeTable, enginesState);
      step.route = routed ? { agent: routed.agent, model: routed.model, routeKey: routed.routeKey, note: routed.note } : undefined;
      const cliId =
        routed?.agent ||
        agent?.preferredCliId ||
        state.verticalCliBindings[step.verticalId] ||
        rec?.recommendedCliId ||
        'claude-code';
      const profile = getHerdrCliDefinition(cliId);
      // C-CARICO, C-DISCO, C-CODA-PESANTE: a heavy pane waits while the machine is busy; the monitor retries it.
      if (profile?.binary === 'claude' && verticalIsHeavy(step.verticalId)) {
        const heavyRunning = runningHeavyPanes(state.herdrSessions, verticalIsHeavy);
        const wait = machineWaitReason(readMachine(), heavyRunning);
        if (wait) {
          step.status = 'ready';
          step.waitingForMachine = true;
          step.waitingSince ??= ts;
          // The single queue decides who runs next: a release passes corrections and normal work.
          step.outputSummary =
            proofQueueLineForStep(state.orchestrationPlans, step.id, { proofsRunning: heavyRunning, reason: wait }) ??
            `Waiting to start: ${wait}. Kepler retries by itself.`;
          runtimeNotice = step.outputSummary;
          continue;
        }
      }
      // G-TETTI: the real plan usage is read before every Claude launch; near the ceiling nothing starts.
      const planUsage = readClaudeUsage();
      const customerPlan = isCustomerNode() || planUsage?.account === 'customer';
      if (profile?.binary === 'claude') {
        const liveClaude = state.herdrSessions.filter((x) => x.cliId === profile.id && (x.state === 'running' || x.state === 'awaiting_input')).length;
        const capReason = launchCapReason({
          usage: planUsage,
          customer: customerPlan,
          liveClaudeSessions: liveClaude,
          model: selectClaudeModel(step.verticalId, step.route?.agent === 'claude-code' ? step.route.model : agent?.model),
        });
        if (capReason) {
          step.status = 'ready';
          step.outputSummary = `Not started: ${capReason}. Kepler tries again by itself.`;
          runtimeNotice = step.outputSummary;
          continue;
        }
      }
      step.waitingForMachine = undefined;
      step.waitingSince = undefined;
      const stepStarted = Date.now();
      const sessionId = `hsess-${randomUUID().slice(0, 8)}`;

      let workingDirectory = repo.localPath;
      let branchName: string | undefined;
      let baseCommitSha: string | undefined;
      let baseBranch: string | undefined;

      try {
        const wt = createMissionWorktree(repo.localPath, step.title);
        workingDirectory = wt.workingDirectory;
        branchName = wt.branchName;
        baseCommitSha = wt.baseCommitSha;
        baseBranch = wt.branch;
      } catch {
        // Fall back to repo.localPath when not a git repository
      }

      const vertical = state.verticals.find((v) => v.id === step.verticalId);
      const approvedSkills = state.agentSkills.filter(
        (sk) => sk.trustStatus === 'approved' && (!agent?.assignedSkillSlugs?.length || agent.assignedSkillSlugs.includes(sk.slug)),
      );
      const enabledMcps = state.installedMcpServers.filter(
        (m) => m.enabled && (!agent?.assignedMcpServerIds?.length || agent.assignedMcpServerIds.includes(m.id)),
      );
      const enabledPlugins = state.installedPlugins.filter(
        (p) => p.enabled && (!agent?.assignedPluginIds?.length || agent.assignedPluginIds.includes(p.id)),
      );
      const brainMemories = retrieveScopedMemory(state.memoryEntries, {
        projectId: plan.projectId,
        verticalIds: [step.verticalId],
        query: `${plan.objective} ${step.title}`,
        canAccessProjectId: () => true,
        limit: 12,
      });

      // KS-5: the owner's rules and the repository's rules and decisions, read from the repo's own checkout.
      const rules = readRulesBundle(repo.localPath);

      let briefPath: string | undefined;
      let promptText = `Execute DAG Step: ${step.title}\nPlan Objective: ${plan.objective}`;
      try {
        const materialized = materializeMissionContext({
          worktreeDir: workingDirectory,
          missionTitle: step.title,
          objective: `${plan.objective}\n\nDAG Step: ${step.title}`,
          vertical,
          agent,
          skills: approvedSkills,
          mcps: enabledMcps,
          plugins: enabledPlugins,
          brainMemories,
          rules,
        });
        briefPath = materialized.briefPath;
        promptText = materialized.compactInitialPrompt;
      } catch {
        // Proceed with direct prompt if directory is read-only
      }

      const needsRemoteProof = profile?.binary === 'claude' && verticalNeedsRemoteProof(step.verticalId);
      const remoteProofLabel = needsRemoteProof ? proofLabelForSession(sessionId) : undefined;
      if (remoteProofLabel) promptText += remoteProofInstructions(remoteProofLabel, workingDirectory);

      let protectedMcp: ProtectedMcpConfig | undefined;
      let protectedGuard: ProtectedGuardConfig | undefined;
      let mcpConfigError: string | undefined;
      try {
        protectedMcp = writeProtectedMcpConfig(sessionId, buildApprovedMcpServers(enabledMcps));
      } catch (error) {
        mcpConfigError = `Could not write the protected MCP config: ${error instanceof Error ? error.message : 'unknown error'}`;
      }
      if (protectedMcp && !verifyProtectedMcpConfig(protectedMcp)) {
        mcpConfigError = 'The protected MCP config changed before launch; the pane was not started.';
      }
      // A Claude pane starts only with its command guard in place (C-KILL): no guard, no pane.
      if (profile?.binary === 'claude' && !mcpConfigError) {
        try {
          protectedGuard = writeProtectedGuardConfig(sessionId, {
            worktree: workingDirectory,
            review: verticalIsReview(step.verticalId),
            remoteHeavy: needsRemoteProof,
            customerNode: customerPlan,
            lessons: rules.lessons,
          });
          if (!verifyProtectedGuardConfig(protectedGuard)) mcpConfigError = 'The command guard changed before launch; the pane was not started.';
        } catch (error) {
          mcpConfigError = `Could not write the command guard: ${error instanceof Error ? error.message : 'unknown error'}`;
        }
      }

      const requestedPaneId = `kepler-${sessionId.slice(-6)}`;
      const launch = mcpConfigError
        ? { ok: false, executionMode: 'live_herdr_cli' as const, output: mcpConfigError, state: 'failed' as const, nativePaneId: undefined }
        : await spawnHerdrPane({
        paneId: requestedPaneId,
        cliBinary: profile?.binary ?? cliId,
        workingDirectory,
        initialPrompt: promptText,
        machineLabel,
        cliArgs: profile?.binary === 'claude' ? buildClaudeLaunchArgs(vertical, step.route?.agent === 'claude-code' ? step.route.model : agent?.model, protectedMcp?.path, protectedGuard?.settingsPath, customerPlan) : step.route?.agent === 'opencode' ? ['--model', step.route.model] : undefined,
      });
      const resolvedPaneId = launch.nativePaneId || requestedPaneId;

      // G-MODELLO: remember what was chosen; the monitor reads the panel and compares it with this.
      const chosenModel =
        profile?.binary === 'claude'
          ? selectClaudeModel(vertical?.id, step.route?.agent === 'claude-code' ? step.route.model : agent?.model)
          : step.route?.agent === 'opencode'
            ? step.route.model
            : undefined;
      const herdrSession: import('../../shared/commandCenter').HerdrSession = {
        id: sessionId,
        paneId: resolvedPaneId,
        cliId: profile?.id ?? cliId,
        cliName: profile?.name ?? cliId,
        supportTier: profile?.supportTier ?? 'terminal_state_only',
        executionMode: launch.executionMode,
        machineLabel,
        projectId: plan.projectId,
        repositoryId: repo.id,
        workingDirectory,
        branchName,
        baseCommitSha,
        baseBranch,
        remoteProofLabel,
        expectedLaunch: launch.ok && chosenModel ? { model: chosenModel, agentName: step.route?.agent === 'opencode' ? agent?.name : undefined } : undefined,
        briefPath,
        planId: plan.id,
        stepId: step.id,
        verticalId: step.verticalId,
        agentId: agent?.id,
        title: `[DAG] ${step.title}`.slice(0, 120),
        state: launch.ok ? 'running' : 'failed',
        lastActivityAt: ts,
        budgetLimitUsd: agent?.maxCostPerRunUsd,
        terminalBuffer: [
          {
            timestamp: ts,
            stream: 'system',
            text: launch.ok
              ? `Auto-dispatched Brain DAG step "${step.title}" onto Herdr pane ${resolvedPaneId} (${profile?.name ?? cliId}).`
              : `Herdr dispatch unavailable (${launch.executionMode}): ${launch.output}`,
          },
        ],
        createdBy: actor.email,
        createdAt: ts,
        updatedAt: ts,
      };

      state.herdrSessions.unshift(herdrSession);
      dispatchedHerdrSessions.push(herdrSession);
      step.startedAt = ts;
      if (launch.ok) {
        step.status = 'running';
        step.outputSummary = `Live Herdr pane ${resolvedPaneId} (${profile?.name ?? cliId}) running in ${branchName ? `worktree ${branchName}` : workingDirectory}.${step.route ? ` ${step.route.note}.` : ''}`;
      } else {
        step.status = 'review_required';
        step.outputSummary = `Plan step authorized & context materialized. ${launch.output}`;
      }
      runtimeNotice = step.outputSummary;

      void emitOtelSpan(store, {
        name: 'brain.dag.herdr_dispatch',
        operation: 'herdr_session',
        projectId: plan.projectId,
        verticalId: step.verticalId,
        agentId: agent?.id,
        status: launch.ok ? 'ok' : 'error',
        durationMs: Date.now() - stepStarted,
        errorMessage: launch.ok ? undefined : launch.output,
        attributes: {
          'brain.plan_id': plan.id,
          'brain.step_id': step.id,
          'herdr.cli_id': cliId,
          'herdr.pane_id': resolvedPaneId,
        },
      });
      continue;
    }

    // Priority 2: External OpenHands Agent Server when explicitly configured
    if (agent && agent.provider === 'openhands') {
      const ohInt = state.integrations.find((i) => i.id === 'openhands');
      const endpoint = agent.endpointUrl || ohInt?.endpointUrl;
      if (endpoint) {
        const ohKey = store.getIntegrationSecret('openhands');
        const dispatch = await dispatchOpenHandsRun(endpoint, ohKey, {
          prompt: `${step.title}\n\nPlan objective: ${plan.objective}`,
          repository: repo?.fullName,
          branch: repo?.defaultBranch,
        });
        const run: AgentRun = {
          id: `run-${randomUUID().slice(0, 8)}`,
          externalRunId: dispatch.externalRunId,
          projectId: plan.projectId,
          repositoryId: repo?.id,
          branch: repo?.defaultBranch,
          agentId: agent.id,
          taskId: step.taskId,
          provider: 'openhands',
          status: dispatch.ok ? 'running' : 'failed',
          summary: `[Brain ${plan.id}] ${step.title}`,
          startedAt: ts,
          endedAt: dispatch.ok ? undefined : ts,
          costUsd: 0,
          workspaceUrl: dispatch.workspaceUrl,
          events: [
            {
              id: `rev-${randomUUID().slice(0, 6)}`,
              timestamp: ts,
              level: dispatch.ok ? 'info' : 'error',
              step: 'brain_dispatch',
              message: dispatch.ok
                ? `Dispatched real OpenHands run ${dispatch.externalRunId ?? ''}`
                : redactSecrets(dispatch.error ?? 'OpenHands dispatch failed'),
            },
          ],
          logs: [dispatch.ok ? 'Dispatched via Central Brain to OpenHands Agent Server.' : redactSecrets(dispatch.error ?? 'OpenHands dispatch failed')],
          evidence: [],
          triggeredBy: actor.email,
        };
        state.runs.unshift(run);
        dispatchedRuns.push(run);
        step.runId = run.id;
        step.startedAt = ts;
        step.status = dispatch.ok ? 'running' : 'failed';
        step.outputSummary = dispatch.ok
          ? `Real OpenHands run ${run.id} active.`
          : `OpenHands dispatch failed: ${redactSecrets(dispatch.error ?? 'unknown error')}`;
        runtimeNotice = step.outputSummary;
      } else {
        step.status = 'review_required';
        step.startedAt = ts;
        step.outputSummary = 'Authorized — OpenHands Agent Server is NOT CONNECTED (configure in Governance -> Integrations) or attach a local repository to run on Herdr.';
        runtimeNotice = step.outputSummary;
      }
    } else {
      step.status = 'review_required';
      step.startedAt = ts;
      step.outputSummary = agent
        ? `Authorized for ${agent.name} (${agent.provider}, adapter=${agent.adapterStatus}). Attach a local repository to auto-dispatch on Herdr or record verifiable evidence.`
        : 'Authorized for execution. Attach a local repository to auto-dispatch on Herdr or record verifiable evidence.';
      runtimeNotice = step.outputSummary;
    }
  }

  if (dispatchedHerdrSessions.length > 0) {
    realtimeBus.publish('herdr:updated', dispatchedHerdrSessions[0].id, {
      event: 'dag_auto_dispatch',
      planId: plan.id,
      count: dispatchedHerdrSessions.length,
    });
  }
  return { dispatchedRuns, dispatchedHerdrSessions, runtimeNotice };
}
