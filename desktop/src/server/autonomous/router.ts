import { randomUUID } from 'node:crypto';
import express, { type Router } from 'express';
import type {
  AutonomousMandate,
  MandateAutonomyMode,
  MandateCheckScope,
  ModelRole,
  ModelRoute,
} from '../../shared/commandCenter';
import {
  type AuthedRequest as AuthedAutonomousRequest,
  nowIso,
  paramStr,
  recordTelemetrySpan,
  type RouterHelpers,
  str,
} from '../routerHelpers';
import { redactSecrets, validateExternalUrl } from '../security';
import type { CommandCenterStore } from '../store';
import { runLiveCapabilityActivationSuite } from './capabilityActivation';
import {
  advanceClosedLoopExecution,
  authorizeAndAdvanceClosedLoop,
  reconcileInterruptedWorkflows,
} from './closedLoop';
import { AutonomousGovernorDaemon, runMandateCycle } from './daemon';
import { runModelComparisonSuite } from './modelComparison';
import { computePortfolioReadiness } from './portfolioMonitor';

export type AutonomousRouterHelpers = RouterHelpers;

const VALID_ROLES: readonly ModelRole[] = [
  'chief_intelligence',
  'fast_reasoning',
  'coding',
  'security',
  'vision',
  'evaluator',
];

const VALID_CHECKS: readonly MandateCheckScope[] = [
  'security',
  'dependencies',
  'sbom',
  'ci_pipeline',
  'architecture_drift',
  'quality',
];

const DEFAULT_MANDATE_PROMPT =
  'Keep this repository in good technical shape. Check security, dependencies, quality, architecture and pipelines. Find problems on your own, set priorities, assign the work to agents and carry each change through to verification. Ask for authorization before protected operations.';

export function createAutonomousRouter(
  store: CommandCenterStore,
  helpers: AutonomousRouterHelpers,
  daemon?: AutonomousGovernorDaemon,
): Router {
  const router = express.Router();
  const { requirePerm, canAccessProjectId, denyProjectAccess } = helpers;

  function recordSpan(
    name: string,
    component: 'capability_probe' | 'autonomous_daemon' | 'closed_loop' | 'benchmark',
    status: 'ok' | 'error' | 'blocked',
    startedAtMs: number,
    attributes: Record<string, string | number | boolean>,
  ): void {
    recordTelemetrySpan(store, { name, component, status, startedAtMs, attributes });
  }

  // =========================================================================
  // 0. PHASE 11 OVERVIEW & HONEST PORTFOLIO READINESS
  // =========================================================================

  router.get('/autonomous/overview', requirePerm('read', 'autonomous'), (req: AuthedAutonomousRequest, res) => {
    const state = store.getState();
    const user = req.autcirUser!;

    const mandates = state.autonomousMandates.filter((m) => canAccessProjectId(user, m.projectId));
    const signals = state.portfolioSignals.filter((s) => canAccessProjectId(user, s.projectId)).slice(0, 80);
    const workflows = state.closedLoopWorkflows.filter((w) => canAccessProjectId(user, w.projectId)).slice(0, 60);
    const latestCapabilities = state.capabilitySnapshots[0] ?? null;

    const readiness = computePortfolioReadiness({
      mandates,
      workflows,
      latestCapabilities: latestCapabilities ?? undefined,
      daemonTicks: state.daemonState.ticksCompleted,
    });

    res.json({
      latestCapabilities,
      capabilityHistoryCount: state.capabilitySnapshots.length,
      otlpConfig: {
        endpointUrl: store.getOtlpEndpoint() || '',
        credentialSource: store.getOtlpCredentialSource(),
      },
      modelRoutes: state.modelRoutes.map((r) => ({
        ...r,
        hasSecret: store.getModelRouteSecretSource(r.id) !== 'none',
        secretSource: store.getModelRouteSecretSource(r.id),
      })),
      modelComparisons: state.modelComparisonReports.slice(0, 20),
      mandates,
      signals,
      workflows,
      daemonState: {
        ...state.daemonState,
        processedIdempotencyKeysCount: state.daemonState.processedIdempotencyKeys.length,
      },
      readiness,
      defaultMandatePrompt: DEFAULT_MANDATE_PROMPT,
    });
  });

  // =========================================================================
  // 1. LIVE CAPABILITY ACTIVATION (vLLM/SGLang, OSV, Trivy, OTLP, EROS, GH, OH)
  // =========================================================================

  router.post('/autonomous/capabilities/probe', requirePerm('integrations:write', 'capability_probe'), async (req: AuthedAutonomousRequest, res) => {
    const started = Date.now();
    const user = req.autcirUser!;
    const snapshot = await runLiveCapabilityActivationSuite(store);
    const state = store.getState();
    state.capabilitySnapshots.unshift(snapshot);
    if (state.capabilitySnapshots.length > 20) state.capabilitySnapshots.length = 20;

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:capability_probe',
      resourceType: 'capability_snapshot',
      resourceId: snapshot.id,
      outcome: 'success',
      details: `Probed ${snapshot.totalCount} capabilities: ${snapshot.connectedCount} connected, readyForLiveAutonomy=${snapshot.readyForLiveAutonomy}`,
    });

    recordSpan('autonomous.capabilities.probe', 'capability_probe', snapshot.readyForLiveAutonomy ? 'ok' : 'blocked', started, {
      connectedCount: snapshot.connectedCount,
      totalCount: snapshot.totalCount,
      blockingGaps: snapshot.blockingGaps.length,
    });

    res.json({ snapshot });
  });

  // Configure sealed server-side endpoint + API key for a Model Route or OTLP Collector
  router.patch('/autonomous/capabilities/credentials', requirePerm('integrations:write', 'capability_credentials'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const targetType = str(req.body?.targetType, 40);

    if (targetType === 'model_route') {
      const routeId = str(req.body?.routeId, 80);
      const route = store.getState().modelRoutes.find((r) => r.id === routeId);
      if (!route) {
        res.status(404).json({ error: 'Model route not found' });
        return;
      }

      if (req.body?.endpointUrl !== undefined) {
        const rawUrl = str(req.body.endpointUrl, 500);
        if (rawUrl) {
          const check = validateExternalUrl(rawUrl);
          if (!check.ok) {
            res.status(400).json({ error: check.error || 'Invalid inference endpoint URL' });
            return;
          }
          route.endpointUrl = rawUrl;
          route.configured = true;
        } else {
          delete route.endpointUrl;
          route.configured = false;
        }
      }

      if (typeof req.body?.modelId === 'string' && req.body.modelId.trim()) {
        route.modelId = req.body.modelId.trim().slice(0, 180);
      }
      if (typeof req.body?.apiKey === 'string') {
        store.setModelRouteSecret(route.id, req.body.apiKey.trim() || null);
      }
      route.updatedAt = nowIso();
      store.save();

      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'autonomous:model_credentials_update',
        resourceType: 'model_route',
        resourceId: route.id,
        outcome: 'success',
        details: redactSecrets(`Updated inference endpoint/credentials for ${route.id} (configured=${route.configured})`),
      });

      res.json({
        route: {
          ...route,
          hasSecret: store.getModelRouteSecretSource(route.id) !== 'none',
          secretSource: store.getModelRouteSecretSource(route.id),
        },
      });
      return;
    }

    if (targetType === 'otlp') {
      if (req.body?.otlpEndpoint !== undefined) {
        const rawUrl = str(req.body.otlpEndpoint, 500);
        if (rawUrl) {
          const check = validateExternalUrl(rawUrl);
          if (!check.ok) {
            res.status(400).json({ error: check.error || 'Invalid OTLP collector URL' });
            return;
          }
          store.setOtlpConfig(rawUrl, typeof req.body?.otlpAuthHeader === 'string' ? req.body.otlpAuthHeader : undefined);
        } else {
          store.setOtlpConfig('', typeof req.body?.otlpAuthHeader === 'string' ? req.body.otlpAuthHeader : '');
        }
      } else if (typeof req.body?.otlpAuthHeader === 'string') {
        store.setOtlpConfig(undefined, req.body.otlpAuthHeader);
      }

      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'autonomous:otlp_config_update',
        resourceType: 'observability',
        resourceId: 'otlp',
        outcome: 'success',
        details: `Updated OTLP collector configuration (configured=${Boolean(store.getOtlpEndpoint())})`,
      });

      res.json({
        otlpConfig: {
          endpointUrl: store.getOtlpEndpoint() || '',
          credentialSource: store.getOtlpCredentialSource(),
        },
      });
      return;
    }

    res.status(400).json({ error: 'targetType must be "model_route" or "otlp"' });
  });

  // =========================================================================
  // 2. MODEL INTELLIGENCE BENCHMARKING & COMPARATIVE SELECTION
  // =========================================================================

  router.post('/autonomous/models/candidates', requirePerm('governance:write', 'model_route'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const name = str(req.body?.name, 140);
    const modelId = str(req.body?.modelId, 180);
    const role = VALID_ROLES.includes(req.body?.role) ? (req.body.role as ModelRole) : 'chief_intelligence';
    const endpointUrl = str(req.body?.endpointUrl, 500);
    const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';

    if (!name || !modelId) {
      res.status(400).json({ error: 'Candidate name and modelId are required' });
      return;
    }
    if (endpointUrl) {
      const check = validateExternalUrl(endpointUrl);
      if (!check.ok) {
        res.status(400).json({ error: check.error || 'Invalid endpoint URL' });
        return;
      }
    }

    const ts = nowIso();
    const route: ModelRoute = {
      id: `mrt-cand-${randomUUID().slice(0, 6)}`,
      name,
      provider: 'openai_compatible',
      modelId,
      role,
      endpointUrl: endpointUrl || undefined,
      toolCallParser: str(req.body?.toolCallParser, 60) || 'openai',
      safetyProfile: {
        requiresSandbox: true,
        confirmDestructiveOps: true,
        maxReasoningLoops: Math.min(12, Math.max(2, Number(req.body?.maxReasoningLoops ?? 6) || 6)),
        noDirectAdminAuthority: true,
        candidateStatus: 'candidate',
      },
      verticalIds: ['v01-architecture', 'v08-ai-agents', 'v09-code-review'],
      taskTypes: ['strategy', 'architecture', 'planning'],
      complexity: 'high',
      costTier: 'medium',
      latencyTier: 'balanced',
      contextWindowTokens: Math.max(8192, Number(req.body?.contextWindowTokens ?? 128000) || 128000),
      supportsTools: true,
      enabled: true,
      priority: 25,
      configured: Boolean(endpointUrl),
      totalRequests: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      updatedAt: ts,
    };

    store.getState().modelRoutes.push(route);
    if (apiKey) {
      store.setModelRouteSecret(route.id, apiKey);
    } else {
      store.save();
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:model_candidate_add',
      resourceType: 'model_route',
      resourceId: route.id,
      outcome: 'success',
      details: `Added benchmark candidate "${route.modelId}" for role "${role}"`,
    });

    res.status(201).json({ route });
  });

  router.post('/autonomous/models/compare', requirePerm('governance:write', 'model_comparison'), async (req: AuthedAutonomousRequest, res) => {
    const started = Date.now();
    const user = req.autcirUser!;
    const targetRole = VALID_ROLES.includes(req.body?.targetRole) ? (req.body.targetRole as ModelRole) : 'chief_intelligence';
    const routeIds = Array.isArray(req.body?.routeIds)
      ? req.body.routeIds.map((id: unknown) => str(id, 80)).filter(Boolean)
      : undefined;
    const autoSelect = req.body?.autoSelect !== false;

    const { report, benchmarkRuns } = await runModelComparisonSuite({
      store,
      targetRole,
      routeIds,
      autoSelect,
      actorEmail: user.email,
    });

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:model_compare',
      resourceType: 'model_comparison',
      resourceId: report.id,
      outcome: 'success',
      details: `Compared ${report.candidates.length} model(s) for ${targetRole}: decision=${report.selectionDecision}${report.selectedModelId ? ` (${report.selectedModelId})` : ''}`,
    });

    recordSpan('autonomous.models.compare', 'benchmark', report.selectionDecision === 'promoted_active' ? 'ok' : 'blocked', started, {
      targetRole,
      candidates: report.candidates.length,
      decision: report.selectionDecision,
      autoSelectionApplied: report.autoSelectionApplied,
    });

    res.status(201).json({ report, benchmarkRuns });
  });

  // =========================================================================
  // 3. PORTFOLIO AUTONOMOUS MONITORING — PERMANENT MANDATES
  // =========================================================================

  router.get('/autonomous/mandates', requirePerm('read', 'autonomous_mandate'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const mandates = store.getState().autonomousMandates.filter((m) => canAccessProjectId(user, m.projectId));
    res.json({ mandates });
  });

  router.post('/autonomous/mandates', requirePerm('tasks:write', 'autonomous_mandate'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const repositoryId = str(req.body?.repositoryId, 80);
    const repo = state.repositories.find((r) => r.id === repositoryId);
    if (!repo) {
      res.status(404).json({ error: 'Attached repository not found. Attach a repository in Projects/Repositories first.' });
      return;
    }
    if (!canAccessProjectId(user, repo.projectId)) {
      denyProjectAccess(user, res, 'autonomous_mandate', repo.id, repo.projectId);
      return;
    }

    const title = str(req.body?.title, 160) || `Permanent Engineering Mandate — ${repo.fullName}`;
    const mandatePrompt = str(req.body?.mandatePrompt, 2000) || DEFAULT_MANDATE_PROMPT;
    const intervalSeconds = Math.min(86_400, Math.max(60, Number(req.body?.intervalSeconds ?? 300) || 300));
    const maxCycleBudgetUsd = Math.min(500, Math.max(1, Number(req.body?.maxCycleBudgetUsd ?? 25) || 25));
    const autonomyMode: MandateAutonomyMode =
      req.body?.autonomyMode === 'observe_and_propose' ? 'observe_and_propose' : 'supervised_closed_loop';

    const requestedChecks = Array.isArray(req.body?.checks)
      ? (req.body.checks.filter((c: unknown) => VALID_CHECKS.includes(c as MandateCheckScope)) as MandateCheckScope[])
      : [];
    const checks: MandateCheckScope[] =
      requestedChecks.length > 0
        ? requestedChecks
        : ['security', 'dependencies', 'sbom', 'ci_pipeline', 'architecture_drift', 'quality'];

    const protectedOperations = Array.isArray(req.body?.protectedOperations)
      ? req.body.protectedOperations.map((o: unknown) => str(o, 80)).filter(Boolean)
      : ['production_deploy', 'protected_branch_merge', 'policy_change', 'destructive_infra_op'];

    const ts = nowIso();
    const mandate: AutonomousMandate = {
      id: `mnd-${randomUUID().slice(0, 8)}`,
      projectId: repo.projectId,
      repositoryId: repo.id,
      repositoryFullName: repo.fullName,
      title,
      mandatePrompt,
      status: 'active',
      autonomyMode,
      intervalSeconds,
      checks,
      protectedOperations,
      maxCycleBudgetUsd,
      spentBudgetUsd: 0,
      cyclesCompleted: 0,
      signalsDetectedTotal: 0,
      workflowsCompletedTotal: 0,
      nextCycleAt: ts,
      createdBy: user.email,
      createdAt: ts,
      updatedAt: ts,
    };

    state.autonomousMandates.unshift(mandate);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:mandate_create',
      resourceType: 'autonomous_mandate',
      resourceId: mandate.id,
      outcome: 'success',
      details: `Assigned permanent mandate "${mandate.title}" to ${repo.fullName} (mode=${autonomyMode}, interval=${intervalSeconds}s, budget=$${maxCycleBudgetUsd})`,
    });
    store.save();

    res.status(201).json({ mandate });
  });

  router.patch('/autonomous/mandates/:id', requirePerm('tasks:write', 'autonomous_mandate'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const mandate = store.getState().autonomousMandates.find((m) => m.id === id);
    if (!mandate) {
      res.status(404).json({ error: 'Mandate not found' });
      return;
    }
    if (!canAccessProjectId(user, mandate.projectId)) {
      denyProjectAccess(user, res, 'autonomous_mandate', mandate.id, mandate.projectId);
      return;
    }

    if (req.body?.status === 'active' || req.body?.status === 'paused') {
      mandate.status = req.body.status;
    }
    if (req.body?.autonomyMode === 'observe_and_propose' || req.body?.autonomyMode === 'supervised_closed_loop') {
      mandate.autonomyMode = req.body.autonomyMode;
    }
    if (req.body?.intervalSeconds !== undefined) {
      mandate.intervalSeconds = Math.min(86_400, Math.max(60, Number(req.body.intervalSeconds) || mandate.intervalSeconds));
    }
    if (req.body?.maxCycleBudgetUsd !== undefined) {
      mandate.maxCycleBudgetUsd = Math.min(500, Math.max(1, Number(req.body.maxCycleBudgetUsd) || mandate.maxCycleBudgetUsd));
    }
    if (req.body?.resetBudget === true) {
      mandate.spentBudgetUsd = 0;
      if (mandate.status === 'halted_budget') mandate.status = 'active';
    }
    mandate.updatedAt = nowIso();
    store.save();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:mandate_update',
      resourceType: 'autonomous_mandate',
      resourceId: mandate.id,
      outcome: 'success',
      details: `Updated mandate ${mandate.id} (status=${mandate.status}, mode=${mandate.autonomyMode})`,
    });

    res.json({ mandate });
  });

  router.delete('/autonomous/mandates/:id', requirePerm('tasks:write', 'autonomous_mandate'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.autonomousMandates.findIndex((m) => m.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Mandate not found' });
      return;
    }
    const mandate = state.autonomousMandates[idx];
    if (!canAccessProjectId(user, mandate.projectId)) {
      denyProjectAccess(user, res, 'autonomous_mandate', mandate.id, mandate.projectId);
      return;
    }
    state.autonomousMandates.splice(idx, 1);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:mandate_delete',
      resourceType: 'autonomous_mandate',
      resourceId: mandate.id,
      outcome: 'success',
      details: `Deleted mandate "${mandate.title}" (${mandate.repositoryFullName})`,
    });
    store.save();
    res.json({ ok: true });
  });

  // Trigger an immediate cycle on a specific mandate
  router.post('/autonomous/mandates/:id/run', requirePerm('tasks:write', 'autonomous_mandate'), async (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const mandate = store.getState().autonomousMandates.find((m) => m.id === id);
    if (!mandate) {
      res.status(404).json({ error: 'Mandate not found' });
      return;
    }
    if (!canAccessProjectId(user, mandate.projectId)) {
      denyProjectAccess(user, res, 'autonomous_mandate', mandate.id, mandate.projectId);
      return;
    }
    if (mandate.status === 'halted_budget') {
      res.status(409).json({ error: 'Mandate is halted due to budget limit. Increase or reset budget first.' });
      return;
    }

    const result = await runMandateCycle(store, mandate, user.email);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:mandate_cycle',
      resourceType: 'autonomous_mandate',
      resourceId: mandate.id,
      outcome: 'success',
      details: result.summary,
    });

    res.json({ mandate, ...result });
  });

  // =========================================================================
  // 4. CLOSED-LOOP WORKFLOWS — AUTHORIZATION & IDEMPOTENT RETRY
  // =========================================================================

  router.post('/autonomous/workflows/:id/authorize', requirePerm('approvals:decide', 'closed_loop_workflow'), async (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const wf = store.getState().closedLoopWorkflows.find((w) => w.id === id);
    if (!wf) {
      res.status(404).json({ error: 'Closed-loop workflow not found' });
      return;
    }
    if (!canAccessProjectId(user, wf.projectId)) {
      denyProjectAccess(user, res, 'closed_loop_workflow', wf.id, wf.projectId);
      return;
    }
    if (wf.currentStage !== 'awaiting_authorization') {
      res.status(409).json({ error: `Workflow is in stage "${wf.currentStage}", not awaiting_authorization.` });
      return;
    }

    const decision = req.body?.decision === 'reject' ? 'reject' : 'approve';
    const note = str(req.body?.note, 400);

    const updated = await authorizeAndAdvanceClosedLoop({
      store,
      workflow: wf,
      decision,
      actorUserId: user.id,
      actorEmail: user.email,
      actorName: user.name,
      actorRole: user.role,
      note,
    });

    res.json({ workflow: updated });
  });

  router.post('/autonomous/workflows/:id/retry', requirePerm('tasks:write', 'closed_loop_workflow'), async (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const id = paramStr(req.params.id);
    const state = store.getState();
    const wf = state.closedLoopWorkflows.find((w) => w.id === id);
    if (!wf) {
      res.status(404).json({ error: 'Closed-loop workflow not found' });
      return;
    }
    if (!canAccessProjectId(user, wf.projectId)) {
      denyProjectAccess(user, res, 'closed_loop_workflow', wf.id, wf.projectId);
      return;
    }
    if (wf.currentStage === 'completed') {
      res.status(409).json({ error: 'Workflow is already completed (idempotent no-op).' });
      return;
    }
    if (wf.currentStage === 'awaiting_authorization') {
      res.status(409).json({ error: 'Workflow requires human authorization before retrying execution.' });
      return;
    }
    const mandate = state.autonomousMandates.find((m) => m.id === wf.mandateId);
    if (!mandate) {
      res.status(404).json({ error: 'Parent mandate not found' });
      return;
    }

    wf.retryCount += 1;
    wf.lastError = undefined;
    const updated = await advanceClosedLoopExecution(store, wf, mandate, user.email);
    res.json({ workflow: updated });
  });

  // =========================================================================
  // 5. OPERATIONAL RELIABILITY — DAEMON CONTINUITY & CRASH RECOVERY
  // =========================================================================

  router.post('/autonomous/daemon/control', requirePerm('governance:write', 'daemon'), async (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const action = str(req.body?.action, 40);

    if (typeof req.body?.enabled === 'boolean') {
      state.daemonState.enabled = req.body.enabled;
    }
    if (req.body?.tickIntervalSeconds !== undefined) {
      const next = Number(req.body.tickIntervalSeconds);
      if (Number.isFinite(next) && next >= 15 && next <= 3600) {
        state.daemonState.tickIntervalSeconds = Math.floor(next);
      }
    }
    store.save();

    let tickResult = null;
    if (action === 'tick') {
      const worker = daemon ?? new AutonomousGovernorDaemon(store, state.daemonState.mode);
      tickResult = await worker.tickOnce(user.email, Boolean(req.body?.forceDue));
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: `autonomous:daemon_${action || 'update'}`,
      resourceType: 'daemon',
      resourceId: `pid:${process.pid}`,
      outcome: 'success',
      details: `Daemon control: enabled=${state.daemonState.enabled}, tick=${state.daemonState.tickIntervalSeconds}s${tickResult ? `, evaluated=${tickResult.mandatesEvaluated}` : ''}`,
    });

    res.json({
      daemonState: {
        ...state.daemonState,
        processedIdempotencyKeysCount: state.daemonState.processedIdempotencyKeys.length,
      },
      tickResult,
    });
  });

  router.post('/autonomous/daemon/recover', requirePerm('governance:write', 'daemon'), (req: AuthedAutonomousRequest, res) => {
    const user = req.autcirUser!;
    const result = reconcileInterruptedWorkflows(store, process.pid);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'autonomous:manual_recovery',
      resourceType: 'daemon',
      resourceId: `pid:${process.pid}`,
      outcome: 'success',
      details: result.summary,
    });
    res.json({
      recovery: result,
      daemonState: {
        ...store.getState().daemonState,
        processedIdempotencyKeysCount: store.getState().daemonState.processedIdempotencyKeys.length,
      },
    });
  });

  return router;
}
