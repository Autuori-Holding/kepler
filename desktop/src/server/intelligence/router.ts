import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import express, { type Router } from 'express';
import type {
  AgentRun,
  CollaborationArtifact,
  CollaborationArtifactKind,
  ExecutionWorkspace,
  MemoryEntry,
  Repository,
} from '../../shared/commandCenter';
import type { AuthedBrainRequest, BrainRouterHelpers } from '../brain/router';
import { nowIso, paramStr, str, strArr } from '../routerHelpers';
import { canCompletePlan, retrieveScopedMemory } from '../brain/engine';
import { runAutomatedPlanReview } from '../execution/review';
import { buildStepContextPackage, selectReadyStepsToSchedule } from '../execution/scheduler';
import { cleanupIsolatedWorkspace, createIsolatedWorkspace, inspectWorkspaceDiff } from '../execution/workspace';
import { createGitHubPullRequest, fetchGitHubBranchSha } from '../integrations/github';
import {
  dispatchOpenHandsRun,
  getOpenHandsEvents,
  getOpenHandsGitDiff,
  getOpenHandsSessionStatus,
  pauseOpenHandsRun,
  resumeOpenHandsRun,
  stopOpenHandsRun,
} from '../integrations/openhands';
import { redactSecrets } from '../security';
import { listFolders } from './folders';
import type { CommandCenterStore } from '../store';
import {
  answerIntelligenceQuestion,
  DEFAULT_INDEX_EXCLUDES,
  inspectLocalGitMetadata,
  isRepositoryScanRunning,
  scanGitHubRepositoryIntelligence,
  scanLocalRepository,
  validateLocalRepoPath,
} from './indexer';

const VALID_ARTIFACT_KINDS: readonly CollaborationArtifactKind[] = [
  'handoff',
  'finding',
  'architecture_decision',
  'code_change',
  'evidence',
  'review_comment',
  'dependency_update',
  'completion_report',
];

// Shared input/date helpers imported from ../routerHelpers.ts.

export function createPhase9Router(store: CommandCenterStore, helpers: BrainRouterHelpers): Router {
  const router = express.Router();
  const { requirePerm, canAccessProject, canAccessProjectId, denyProjectAccess } = helpers;

  // ===========================================================================
  // PART A — Project Intelligence Endpoints
  // ===========================================================================

  router.get('/projects/:id/intelligence', requirePerm('read', 'project'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const projectId = paramStr(req.params.id);
    const state = store.getState();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(user, project)) {
      denyProjectAccess(user, res, 'project_intelligence', project.id, project.id);
      return;
    }

    const repos = state.repositories.filter((r) => r.projectId === project.id);
    const indexes = state.projectIndexes.filter((idx) => idx.projectId === project.id);
    const aggregatedTechnologies = Array.from(
      new Map(indexes.flatMap((i) => i.technologies).map((t) => [t.name, t])).values(),
    );

    res.json({
      project: { id: project.id, key: project.key, name: project.name },
      repositories: repos.map((r) => ({
        id: r.id,
        fullName: r.fullName,
        provider: r.provider,
        localPath: r.localPath,
        defaultBranch: r.defaultBranch,
        indexStatus: isRepositoryScanRunning(r.id) ? 'indexing' : r.indexStatus ?? 'not_indexed',
        lastIndexedAt: r.lastIndexedAt,
        indexedCommitSha: r.indexedCommitSha,
      })),
      indexes,
      summary: {
        indexedRepositoryCount: indexes.length,
        totalFilesIndexed: indexes.reduce((s, i) => s + i.filesIndexed, 0),
        totalSymbols: indexes.reduce((s, i) => s + i.files.reduce((fs, f) => fs + f.symbols.length, 0), 0),
        totalApiEndpoints: indexes.reduce((s, i) => s + i.apiCatalog.length, 0),
        totalDatabaseSchemas: indexes.reduce((s, i) => s + i.databaseCatalog.length, 0),
        totalTestSuites: indexes.reduce((s, i) => s + i.testCatalog.length, 0),
        totalDebtFindings: indexes.reduce((s, i) => s + i.technicalDebtFindings.length, 0),
        totalSecurityFindings: indexes.reduce((s, i) => s + i.securityFindings.length, 0),
        technologies: aggregatedTechnologies,
      },
    });
  });

  // Attach a real local Git repository (defaults to current workspace root if path === '.' or useWorkspaceRoot === true)
  // Under attach-local on purpose: a hosted server refuses both.
  router.get('/repositories/attach-local/folders', requirePerm('repos:write', 'repository'), (req, res) => {
    const list = listFolders(str(req.query.path, 1000));
    if (!list) {
      res.status(400).json({ error: 'That folder cannot be opened' });
      return;
    }
    res.json(list);
  });

  router.post('/repositories/attach-local', requirePerm('repos:write', 'repository'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const projectId = str(req.body?.projectId, 64);
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) {
      res.status(400).json({ error: 'Select an existing project to attach this local repository' });
      return;
    }
    if (!canAccessProject(user, project)) {
      denyProjectAccess(user, res, 'repository', 'attach-local', project.id);
      return;
    }

    const useCurrent = req.body?.useWorkspaceRoot === true || str(req.body?.localPath, 400) === '.';
    const requestedPath = useCurrent ? process.cwd() : str(req.body?.localPath, 400);
    const validated = validateLocalRepoPath(requestedPath);
    if (!validated.ok || !validated.resolved) {
      res.status(400).json({ error: validated.error || 'Invalid local repository path' });
      return;
    }

    const gitMeta = inspectLocalGitMetadata(validated.resolved);
    const dirName = basename(validated.resolved) || 'workspace';
    const customName = str(req.body?.name, 100);
    const repoName = customName || dirName;
    const fullName = `local/${repoName}`;

    // If an existing repository already points to this exact path in this project, return it
    const existing = state.repositories.find(
      (r) => r.projectId === project.id && r.localPath === validated.resolved,
    );
    if (existing) {
      res.json({ repository: existing, alreadyAttached: true });
      return;
    }

    const remote = gitMeta.githubSlug && state.repositories.find((repo) =>
      repo.projectId === project.id && repo.provider === 'github' &&
      repo.fullName.toLowerCase() === gitMeta.githubSlug?.toLowerCase());
    if (remote) {
      remote.localPath = validated.resolved;
      remote.updatedAt = nowIso();
      store.appendAudit({
        actorUserId: user.id, actorEmail: user.email, actorRole: user.role,
        action: 'repository:attach_local', resourceType: 'repository', resourceId: remote.id,
        outcome: 'success', details: `Linked the local clone of ${remote.fullName}`,
      });
      res.json({ repository: remote, alreadyAttached: true });
      return;
    }

    const ts = nowIso();
    const repo: Repository = {
      id: `repo-${randomUUID().slice(0, 8)}`,
      projectId: project.id,
      provider: 'local',
      owner: 'local',
      name: repoName,
      fullName,
      defaultBranch: gitMeta.branch,
      visibility: 'private',
      url: `file://${validated.resolved}`,
      localPath: validated.resolved,
      syncStatus: 'synced',
      lastSyncedAt: ts,
      indexStatus: 'not_indexed',
      snapshot: {
        description: gitMeta.isGitRepo
          ? `Local Git repository (${gitMeta.branch} @ ${gitMeta.commitSha.slice(0, 8)})`
          : 'Local workspace directory',
        stars: 0,
        openIssuesCount: 0,
        language: null,
        pushedAt: ts,
        branches: [{ name: gitMeta.branch, sha: gitMeta.commitSha.slice(0, 7), protected: false }],
        recentCommits: gitMeta.isGitRepo
          ? [{ sha: gitMeta.commitSha.slice(0, 7), message: 'Current local HEAD', author: 'local', date: ts, url: '' }]
          : [],
        pullRequests: [],
        issues: [],
        workflowRuns: [],
        releases: [],
      },
      createdAt: ts,
      updatedAt: ts,
    };

    state.repositories.unshift(repo);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'repository:attach_local',
      resourceType: 'repository',
      resourceId: repo.id,
      outcome: 'success',
      details: `Attached local repository ${repo.fullName} (branch=${gitMeta.branch}, head=${gitMeta.commitSha.slice(0, 10)})`,
    });
    res.status(201).json({ repository: repo });
  });

  // Trigger real incremental Project Intelligence indexing for a repository (local or GitHub)
  router.post('/repositories/:id/index', requirePerm('repos:sync', 'repository'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const repoId = paramStr(req.params.id);
    const state = store.getState();
    const repo = state.repositories.find((r) => r.id === repoId);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    if (!canAccessProjectId(user, repo.projectId)) {
      denyProjectAccess(user, res, 'repository', repo.id, repo.projectId);
      return;
    }
    if (isRepositoryScanRunning(repo.id)) {
      res.status(409).json({ error: 'An indexing scan is already in progress for this repository' });
      return;
    }

    const excludePatterns = Array.isArray(req.body?.excludePatterns)
      ? strArr(req.body.excludePatterns, 40, 80)
      : [...DEFAULT_INDEX_EXCLUDES];
    const previousIndex = state.projectIndexes.find((idx) => idx.repositoryId === repo.id);

    try {
      const nextIndex = repo.localPath
        ? scanLocalRepository({
            repository: repo,
            localPath: repo.localPath,
            previousIndex,
            excludePatterns,
          })
        : await scanGitHubRepositoryIntelligence({
            repository: repo,
            token: store.getIntegrationSecret('github'),
            previousIndex,
            excludePatterns,
          });

      // Replace existing index atomically only after scan succeeds (preserves last valid index on error)
      const existingIdx = state.projectIndexes.findIndex((idx) => idx.repositoryId === repo.id);
      if (existingIdx >= 0) {
        state.projectIndexes[existingIdx] = nextIndex;
      } else {
        state.projectIndexes.unshift(nextIndex);
      }

      repo.indexStatus = nextIndex.status;
      repo.lastIndexedAt = nextIndex.indexedAt;
      repo.indexedCommitSha = nextIndex.commitSha;
      repo.defaultBranch = nextIndex.branch || repo.defaultBranch;
      if (nextIndex.technologies.length > 0 && repo.snapshot && !repo.snapshot.language) {
        repo.snapshot.language = nextIndex.technologies.find((t) => t.category === 'language')?.name ?? null;
      }
      repo.updatedAt = nextIndex.indexedAt;

      // Record/version architecture provenance entry in Central Brain Memory
      const prevArchMem = state.memoryEntries.find(
        (m) => m.type === 'repository' && m.repositoryId === repo.id && m.status !== 'invalidated',
      );
      const ts = nowIso();
      const memEntry: MemoryEntry = {
        id: `mem-${randomUUID().slice(0, 8)}`,
        type: 'repository',
        title: `Repository Intelligence: ${repo.fullName} @ ${nextIndex.commitSha.slice(0, 10)}`,
        content: [
          `Branch: ${nextIndex.branch} · Commit: ${nextIndex.commitSha.slice(0, 12)} · Files: ${nextIndex.filesIndexed} (${nextIndex.filesSkippedIncremental} incremental cache hits).`,
          `Tech Stack: ${nextIndex.technologies.map((t) => `${t.name} (${t.evidenceFile})`).join(', ') || 'None detected'}.`,
          `Architecture Nodes: ${nextIndex.architecture.nodes.map((n) => n.name).join(', ')}.`,
          `Discovered: ${nextIndex.apiCatalog.length} APIs, ${nextIndex.databaseCatalog.length} DB schemas, ${nextIndex.testCatalog.length} test suites.`,
        ].join(' '),
        scope: 'repository',
        projectId: repo.projectId,
        repositoryId: repo.id,
        verticalId: 'v01-architecture',
        source: `project_intelligence:${nextIndex.sourceType}:${nextIndex.commitSha.slice(0, 12)}`,
        author: user.email,
        confidence: nextIndex.status === 'indexed' ? 0.98 : 0.85,
        version: (prevArchMem?.version ?? 0) + 1,
        status: 'active',
        supersedesId: prevArchMem?.id,
        evidenceRefs: [
          `commit:${nextIndex.commitSha.slice(0, 12)}`,
          `index:${nextIndex.id}:v${nextIndex.version}`,
        ],
        createdAt: ts,
        updatedAt: ts,
      };
      if (prevArchMem) {
        prevArchMem.status = 'invalidated';
        prevArchMem.supersededById = memEntry.id;
        prevArchMem.invalidationReason = `Superseded by index v${nextIndex.version} at commit ${nextIndex.commitSha.slice(0, 12)}`;
        prevArchMem.updatedAt = ts;
      }
      state.memoryEntries.unshift(memEntry);

      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'repository:index',
        resourceType: 'project_intelligence',
        resourceId: nextIndex.id,
        outcome: 'success',
        details: `Indexed ${repo.fullName} (${nextIndex.sourceType}, commit=${nextIndex.commitSha.slice(0, 12)}, files=${nextIndex.filesIndexed}, skipped=${nextIndex.filesSkippedIncremental}, apis=${nextIndex.apiCatalog.length})`,
      });

      res.json({ repository: repo, index: nextIndex, memoryEntry: memEntry });
    } catch (err) {
      // Preserve previous valid index intact on failure; only record error status on repo if no prior valid index exists
      const safeErr = redactSecrets(err instanceof Error ? err.message : 'Indexing failed');
      if (!previousIndex) {
        repo.indexStatus = 'failed';
        repo.updatedAt = nowIso();
      }
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'repository:index',
        resourceType: 'project_intelligence',
        resourceId: repo.id,
        outcome: 'error',
        details: `Indexing failed for ${repo.fullName} (last valid index preserved=${Boolean(previousIndex)}): ${safeErr}`,
      });
      res.status(502).json({
        error: safeErr,
        lastValidIndexPreserved: Boolean(previousIndex),
        index: previousIndex ?? null,
      });
    }
  });

  // Query Project Intelligence with commit SHA provenance
  router.post('/projects/:id/intelligence/query', requirePerm('read', 'project'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const projectId = paramStr(req.params.id);
    const state = store.getState();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(user, project)) {
      denyProjectAccess(user, res, 'project_intelligence', project.id, project.id);
      return;
    }
    const question = str(req.body?.question, 800);
    if (question.length < 3) {
      res.status(400).json({ error: 'Question must be at least 3 characters' });
      return;
    }
    const indexes = state.projectIndexes.filter((idx) => idx.projectId === project.id);
    const result = answerIntelligenceQuestion(indexes, question);
    res.json(result);
  });

  // ===========================================================================
  // PART B — Multi-Agent Scheduler, Parallel Execution, Workspaces & Lifecycle
  // ===========================================================================

  router.get('/brain/scheduler', requirePerm('read', 'brain'), (_req, res) => {
    const state = store.getState();
    const activeSteps = state.orchestrationPlans
      .flatMap((p) => p.steps)
      .filter((s) => s.status === 'running' || s.status === 'assigned').length;
    res.json({
      config: state.schedulerConfig,
      activeConcurrentSteps: activeSteps,
      availableCapacity: Math.max(0, state.schedulerConfig.maxConcurrentAgents - activeSteps),
    });
  });

  router.patch('/brain/scheduler', requirePerm('governance:write', 'brain'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const cfg = store.getState().schedulerConfig;
    if (req.body?.maxConcurrentAgents !== undefined) {
      cfg.maxConcurrentAgents = Math.min(12, Math.max(1, Number(req.body.maxConcurrentAgents) || 3));
    }
    if (req.body?.defaultTimeoutMs !== undefined) {
      cfg.defaultTimeoutMs = Math.min(600_000, Math.max(5_000, Number(req.body.defaultTimeoutMs) || 120_000));
    }
    if (req.body?.maxRetries !== undefined) {
      cfg.maxRetries = Math.min(5, Math.max(0, Number(req.body.maxRetries) || 2));
    }
    if (req.body?.backoffBaseMs !== undefined) {
      cfg.backoffBaseMs = Math.min(30_000, Math.max(500, Number(req.body.backoffBaseMs) || 2_000));
    }
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'scheduler:update',
      resourceType: 'scheduler',
      resourceId: 'global',
      outcome: 'success',
      details: `Updated scheduler config: maxConcurrentAgents=${cfg.maxConcurrentAgents}, maxRetries=${cfg.maxRetries}`,
    });
    res.json({ config: cfg });
  });

  // Schedule all ready DAG steps in parallel up to maxConcurrentAgents + provision isolated workspaces + ContextPackages
  router.post('/brain/plans/:id/schedule', requirePerm('runs:manage', 'orchestration_plan'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const planId = paramStr(req.params.id);
    const state = store.getState();
    const plan = state.orchestrationPlans.find((p) => p.id === planId);
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }

    // Strictly enforce System 3 human approval gate
    if (plan.securityPolicyGate.required) {
      const approval = state.approvals.find((a) => a.id === plan.securityPolicyGate.approvalId);
      if (!approval || approval.status !== 'approved') {
        res.status(403).json({
          error: `Scheduling blocked by Security Vertical V04: human approval is ${approval?.status ?? 'missing'}.`,
        });
        return;
      }
      plan.securityPolicyGate.blocked = false;
      // Unblock lane-0 steps now that human approval passed
      const stepById = new Map(plan.steps.map((s) => [s.id, s]));
      for (const s of plan.steps) {
        if (s.status === 'awaiting_approval' || s.status === 'blocked') {
          const depsComplete = s.dependsOnStepIds.every((id) => stepById.get(id)?.status === 'completed');
          s.status = depsComplete ? 'ready' : 'pending';
        }
      }
    }

    const project = plan.projectId ? state.projects.find((p) => p.id === plan.projectId) ?? null : null;
    const projectRepos = state.repositories.filter((r) => (project ? r.projectId === project.id : false));
    const primaryRepo = projectRepos.find((r) => Boolean(r.localPath)) ?? projectRepos[0];
    const projectIndexes = state.projectIndexes.filter((idx) => (project ? idx.projectId === project.id : false));
    const scopedMemories = retrieveScopedMemory(state.memoryEntries, {
      projectId: project?.id,
      verticalIds: plan.involvedVerticalIds,
      query: plan.objective,
      canAccessProjectId: (pid) => canAccessProjectId(user, pid),
      limit: 10,
    });

    const decision = selectReadyStepsToSchedule({
      plan,
      allPlans: state.orchestrationPlans,
      agents: state.agents.filter((a) => canAccessProjectId(user, a.assignedProjectId)),
      budgets: state.budgets,
      config: state.schedulerConfig,
      repositoryId: primaryRepo?.id,
    });

    const ts = nowIso();
    const createdWorkspaces: ExecutionWorkspace[] = [];
    const dispatchedRuns: AgentRun[] = [];
    const ohInt = state.integrations.find((i) => i.id === 'openhands');
    const ohKey = store.getIntegrationSecret('openhands');

    if (decision.eligibleSteps.length > 0) {
      plan.stage = 'execution';
      plan.updatedAt = ts;
    }

    for (const { step, agent, reason } of decision.eligibleSteps) {
      const vertical = state.verticals.find((v) => v.id === step.verticalId);
      const contextPkg = buildStepContextPackage({
        plan,
        step,
        vertical,
        project,
        repositories: projectRepos,
        indexes: projectIndexes,
        memories: scopedMemories,
        policies: state.policies,
      });
      step.contextPackage = contextPkg;
      step.startedAt = step.startedAt ?? ts;

      // Provision isolated Git worktree / sandbox workspace if not already created for this step
      let ws = step.workspaceId ? state.workspaces.find((w) => w.id === step.workspaceId) : undefined;
      if (!ws || ws.status === 'cleaned') {
        ws = createIsolatedWorkspace({
          planId: plan.id,
          stepId: step.id,
          projectId: plan.projectId,
          repository: primaryRepo,
          hasOpenHandsRuntime: Boolean(agent?.provider === 'openhands' && (agent.endpointUrl || ohInt?.endpointUrl)),
        });
        state.workspaces.unshift(ws);
        step.workspaceId = ws.id;
        createdWorkspaces.push(ws);
      }

      if (agent && agent.provider === 'openhands' && (agent.endpointUrl || ohInt?.endpointUrl)) {
        const endpoint = agent.endpointUrl || ohInt!.endpointUrl!;
        const structuredPrompt = [
          `[AutCir Central Brain · ${vertical?.code ?? step.verticalId}] ${step.title}`,
          `Project: ${contextPkg.projectSummary}`,
          `Repository: ${contextPkg.repositoryContext}`,
          `Relevant Files: ${contextPkg.relevantFiles.join(', ') || 'None indexed'}`,
          `Constraints: ${contextPkg.constraints.join('; ') || 'Standard workspace policies'}`,
          `Expected Output: ${contextPkg.expectedOutput}`,
        ].join('\n');

        const dispatch = await dispatchOpenHandsRun(endpoint, ohKey, {
          prompt: structuredPrompt,
          repository: primaryRepo?.fullName,
          branch: ws.branchName,
        });

        const run: AgentRun = {
          id: `run-${randomUUID().slice(0, 8)}`,
          externalRunId: dispatch.externalRunId,
          projectId: plan.projectId,
          repositoryId: primaryRepo?.id,
          branch: ws.branchName,
          agentId: agent.id,
          taskId: step.taskId,
          provider: 'openhands',
          status: dispatch.ok ? 'running' : 'failed',
          summary: `[Parallel Lane ${step.lane ?? 0}] ${step.title}`,
          startedAt: ts,
          endedAt: dispatch.ok ? undefined : ts,
          costUsd: 0,
          workspaceUrl: dispatch.workspaceUrl,
          events: [
            {
              id: `rev-${randomUUID().slice(0, 6)}`,
              timestamp: ts,
              level: dispatch.ok ? 'info' : 'error',
              step: 'scheduler_dispatch',
              message: dispatch.ok
                ? `Dispatched OpenHands run ${dispatch.externalRunId ?? ''} on isolated branch ${ws.branchName}`
                : redactSecrets(dispatch.error ?? 'OpenHands dispatch failed'),
            },
          ],
          logs: [dispatch.ok ? 'Scheduled via Multi-Agent DAG Scheduler.' : redactSecrets(dispatch.error ?? 'Dispatch failed')],
          evidence: [],
          triggeredBy: user.email,
        };
        state.runs.unshift(run);
        dispatchedRuns.push(run);
        step.runId = run.id;
        step.assignedAgentId = agent.id;
        step.status = dispatch.ok ? 'running' : 'failed';
        step.outputSummary = dispatch.ok
          ? `Running on OpenHands (${run.id}) · workspace ${ws.branchName}`
          : `OpenHands dispatch failed: ${redactSecrets(dispatch.error ?? 'unknown')}`;
      } else {
        step.assignedAgentId = agent?.id;
        step.status = 'assigned';
        step.outputSummary = `${reason} · isolated workspace=${ws.mode} (${ws.branchName}).`;
      }

      if (!plan.artifacts) plan.artifacts = [];
      plan.artifacts.unshift({
        id: `art-${randomUUID().slice(0, 8)}`,
        planId: plan.id,
        stepId: step.id,
        verticalId: step.verticalId,
        agentId: agent?.id,
        kind: 'handoff',
        title: `Context Package & Workspace Provisioned (${vertical?.code ?? step.verticalId})`,
        summary: `Branch ${ws.branchName} (${ws.mode}) · ${contextPkg.relevantFiles.length} relevant file(s) scoped · commit=${contextPkg.indexedCommitSha ?? 'n/a'}`,
        filePaths: contextPkg.relevantFiles.slice(0, 8),
        createdBy: user.email,
        createdAt: ts,
      });
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:plan_schedule',
      resourceType: 'orchestration_plan',
      resourceId: plan.id,
      outcome: 'success',
      details: `Scheduled ${decision.eligibleSteps.length} parallel step(s) (workspaces=${createdWorkspaces.length}, openhandsRuns=${dispatchedRuns.length}, skipped=${decision.skipped.length})`,
    });

    res.json({
      plan,
      scheduledCount: decision.eligibleSteps.length,
      skipped: decision.skipped,
      workspaces: createdWorkspaces,
      dispatchedRuns,
    });
  });

  router.post('/brain/plans/:id/pause', requirePerm('runs:manage', 'orchestration_plan'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const plan = store.getState().orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }
    plan.paused = true;
    plan.updatedAt = nowIso();

    const ohInt = store.getState().integrations.find((i) => i.id === 'openhands');
    const ohKey = store.getIntegrationSecret('openhands');
    const externalResults: Array<{ stepId: string; supported: boolean; ok: boolean; error?: string }> = [];
    for (const step of plan.steps) {
      if (step.runId && ohInt?.endpointUrl) {
        const run = store.getState().runs.find((r) => r.id === step.runId);
        if (run?.externalRunId) {
          const r = await pauseOpenHandsRun(ohInt.endpointUrl, ohKey, run.externalRunId);
          externalResults.push({ stepId: step.id, supported: r.supported, ok: r.ok, error: r.error });
        }
      }
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:plan_pause',
      resourceType: 'orchestration_plan',
      resourceId: plan.id,
      outcome: 'success',
      details: `Paused orchestration plan ${plan.id}`,
    });
    res.json({ plan, externalResults });
  });

  router.post('/brain/plans/:id/resume', requirePerm('runs:manage', 'orchestration_plan'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const plan = store.getState().orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }
    plan.paused = false;
    plan.updatedAt = nowIso();

    const ohInt = store.getState().integrations.find((i) => i.id === 'openhands');
    const ohKey = store.getIntegrationSecret('openhands');
    const externalResults: Array<{ stepId: string; supported: boolean; ok: boolean; error?: string }> = [];
    for (const step of plan.steps) {
      if (step.runId && ohInt?.endpointUrl) {
        const run = store.getState().runs.find((r) => r.id === step.runId);
        if (run?.externalRunId) {
          const r = await resumeOpenHandsRun(ohInt.endpointUrl, ohKey, run.externalRunId);
          externalResults.push({ stepId: step.id, supported: r.supported, ok: r.ok, error: r.error });
        }
      }
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:plan_resume',
      resourceType: 'orchestration_plan',
      resourceId: plan.id,
      outcome: 'success',
      details: `Resumed orchestration plan ${plan.id}`,
    });
    res.json({ plan, externalResults });
  });

  router.post('/brain/plans/:id/cancel', requirePerm('runs:manage', 'orchestration_plan'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const plan = state.orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }

    const ts = nowIso();
    plan.paused = false;
    plan.stage = 'blocked';
    plan.updatedAt = ts;
    const ohInt = state.integrations.find((i) => i.id === 'openhands');
    const ohKey = store.getIntegrationSecret('openhands');

    for (const step of plan.steps) {
      if (step.status !== 'completed') {
        step.status = 'cancelled';
        if (step.runId && ohInt?.endpointUrl) {
          const run = state.runs.find((r) => r.id === step.runId);
          if (run?.externalRunId) {
            await stopOpenHandsRun(ohInt.endpointUrl, ohKey, run.externalRunId);
            run.status = 'stopped';
            run.endedAt = ts;
          }
        }
      }
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:plan_cancel',
      resourceType: 'orchestration_plan',
      resourceId: plan.id,
      outcome: 'success',
      details: `Cancelled orchestration plan ${plan.id}`,
    });
    res.json({ plan });
  });

  router.post('/brain/plans/:id/steps/:stepId/retry', requirePerm('runs:manage', 'orchestration_plan'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const plan = state.orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }
    const step = plan.steps.find((s) => s.id === paramStr(req.params.stepId));
    if (!step) {
      res.status(404).json({ error: 'Orchestration step not found' });
      return;
    }
    const maxRetries = step.maxRetries ?? state.schedulerConfig.maxRetries;
    const currentRetries = step.retryCount ?? 0;
    if (currentRetries >= maxRetries) {
      res.status(400).json({ error: `Step exceeded maximum retry limit (${maxRetries})` });
      return;
    }
    const backoffMs = state.schedulerConfig.backoffBaseMs * Math.pow(2, currentRetries);
    step.retryCount = currentRetries + 1;
    step.status = 'ready';
    step.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
    step.outputSummary = `Queued for retry #${step.retryCount} (backoff ${backoffMs}ms)`;
    plan.updatedAt = nowIso();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:step_retry',
      resourceType: 'orchestration_step',
      resourceId: step.id,
      outcome: 'success',
      details: `Scheduled retry #${step.retryCount} for step ${step.id} in plan ${plan.id}`,
    });
    res.json({ plan, step });
  });

  // Workspaces & real Git diff inspection + cleanup
  router.get('/brain/plans/:id/workspaces', requirePerm('read', 'brain'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const plan = store.getState().orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }
    const workspaces = store.getState().workspaces.filter((w) => w.planId === plan.id);
    res.json({ workspaces });
  });

  router.get('/brain/workspaces/:id/diff', requirePerm('read', 'brain'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const ws = state.workspaces.find((w) => w.id === paramStr(req.params.id));
    if (!ws) {
      res.status(404).json({ error: 'Workspace not found' });
      return;
    }
    if (!canAccessProjectId(user, ws.projectId)) {
      denyProjectAccess(user, res, 'workspace', ws.id, ws.projectId);
      return;
    }

    if (ws.mode === 'openhands_sandbox') {
      const plan = state.orchestrationPlans.find((p) => p.id === ws.planId);
      const step = plan?.steps.find((s) => s.id === ws.stepId);
      const run = step?.runId ? state.runs.find((r) => r.id === step.runId) : undefined;
      const ohInt = state.integrations.find((i) => i.id === 'openhands');
      if (run?.externalRunId && ohInt?.endpointUrl) {
        const diffRes = await getOpenHandsGitDiff(ohInt.endpointUrl, store.getIntegrationSecret('openhands'), run.externalRunId);
        if (diffRes.ok && diffRes.data) {
          ws.changedFiles = diffRes.data.changedFiles;
          ws.diffPreview = diffRes.data.diff;
          ws.updatedAt = nowIso();
          store.save();
          res.json({ workspace: ws, changedFiles: diffRes.data.changedFiles, diff: diffRes.data.diff, supported: true });
          return;
        }
        res.json({ workspace: ws, changedFiles: ws.changedFiles, diff: '', supported: diffRes.supported, error: diffRes.error });
        return;
      }
    }

    const inspected = inspectWorkspaceDiff(ws);
    ws.changedFiles = inspected.changedFiles;
    ws.diffPreview = inspected.diff;
    ws.status = inspected.status;
    ws.updatedAt = nowIso();
    store.save();
    res.json({ workspace: ws, ...inspected });
  });

  router.delete('/brain/workspaces/:id', requirePerm('runs:manage', 'workspace'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const ws = state.workspaces.find((w) => w.id === paramStr(req.params.id));
    if (!ws) {
      res.status(404).json({ error: 'Workspace not found' });
      return;
    }
    if (!canAccessProjectId(user, ws.projectId)) {
      denyProjectAccess(user, res, 'workspace', ws.id, ws.projectId);
      return;
    }
    const repo = ws.repositoryId ? state.repositories.find((r) => r.id === ws.repositoryId) : undefined;
    cleanupIsolatedWorkspace(ws, repo);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'workspace:cleanup',
      resourceType: 'workspace',
      resourceId: ws.id,
      outcome: 'success',
      details: `Cleaned isolated workspace ${ws.id} (branch=${ws.branchName})`,
    });
    res.json({ workspace: ws });
  });

  // Live OpenHands external run inspection (status + events)
  router.get('/runs/:id/openhands-telemetry', requirePerm('read', 'run'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const run = state.runs.find((r) => r.id === paramStr(req.params.id));
    if (!run) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    if (!canAccessProjectId(user, run.projectId)) {
      denyProjectAccess(user, res, 'run', run.id, run.projectId);
      return;
    }
    const ohInt = state.integrations.find((i) => i.id === 'openhands');
    if (run.provider !== 'openhands' || !run.externalRunId || !ohInt?.endpointUrl) {
      res.json({ supported: false, error: 'Run is not linked to an active OpenHands server session' });
      return;
    }
    const key = store.getIntegrationSecret('openhands');
    const [statusRes, eventsRes] = await Promise.all([
      getOpenHandsSessionStatus(ohInt.endpointUrl, key, run.externalRunId),
      getOpenHandsEvents(ohInt.endpointUrl, key, run.externalRunId),
    ]);
    res.json({
      status: statusRes,
      events: eventsRes,
    });
  });

  // Structured Multi-Agent Collaboration Artifacts (handoff, finding, ADR, code_change, review_comment...)
  router.post('/brain/plans/:id/artifacts', requirePerm('tasks:write', 'orchestration_plan'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const plan = store.getState().orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }
    const title = str(req.body?.title, 180);
    const summary = redactSecrets(str(req.body?.summary, 1500));
    const kind: CollaborationArtifactKind = VALID_ARTIFACT_KINDS.includes(req.body?.kind) ? req.body.kind : 'handoff';
    const verticalId = str(req.body?.verticalId, 64) || plan.involvedVerticalIds[0] || 'v01-architecture';
    if (title.length < 3 || summary.length < 3) {
      res.status(400).json({ error: 'Artifact title and summary are required (>=3 chars)' });
      return;
    }

    const artifact: CollaborationArtifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      planId: plan.id,
      stepId: str(req.body?.stepId, 64) || undefined,
      verticalId,
      agentId: str(req.body?.agentId, 64) || undefined,
      kind,
      title,
      summary,
      filePaths: strArr(req.body?.filePaths, 30, 260),
      createdBy: user.email,
      createdAt: nowIso(),
    };
    if (!plan.artifacts) plan.artifacts = [];
    plan.artifacts.unshift(artifact);
    plan.updatedAt = artifact.createdAt;

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:artifact_create',
      resourceType: 'collaboration_artifact',
      resourceId: artifact.id,
      outcome: 'success',
      details: `Recorded ${artifact.kind} artifact "${artifact.title}" on plan ${plan.id}`,
    });
    res.status(201).json({ plan, artifact });
  });

  // ===========================================================================
  // PART C — Automated Review Engine, Human Approval & Delivery Lifecycle
  // ===========================================================================

  router.get('/brain/plans/:id/reviews', requirePerm('read', 'brain'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const plan = store.getState().orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }
    const reviews = store.getState().reviewReports.filter((r) => r.planId === plan.id);
    res.json({ reviews });
  });

  router.post('/brain/plans/:id/review', requirePerm('tasks:write', 'orchestration_plan'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const plan = state.orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }

    const projectIndexes = state.projectIndexes.filter((idx) => (plan.projectId ? idx.projectId === plan.projectId : false));
    const report = runAutomatedPlanReview({
      plan,
      workspaces: state.workspaces,
      indexes: projectIndexes,
    });

    state.reviewReports.unshift(report);
    plan.reviewReportId = report.id;
    plan.stage = 'review';
    if (report.status === 'verified_ready_for_human' && plan.deliveryState !== 'approved' && plan.deliveryState !== 'delivered') {
      plan.deliveryState = 'verified';
    }
    plan.updatedAt = report.createdAt;

    if (!plan.artifacts) plan.artifacts = [];
    plan.artifacts.unshift({
      id: `art-${randomUUID().slice(0, 8)}`,
      planId: plan.id,
      verticalId: 'v09-code-review',
      kind: 'review_comment',
      title: `Automated Review Report (${report.status})`,
      summary: `Checked ${report.checkedFiles.length} file(s), ${report.conflicts.length} conflict(s), ${report.findings.length} finding(s). Self-approval strictly blocked.`,
      filePaths: report.checkedFiles.slice(0, 12),
      createdBy: 'Review Engine (V09/V04/V07)',
      createdAt: report.createdAt,
    });

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:review_run',
      resourceType: 'review_report',
      resourceId: report.id,
      outcome: 'success',
      details: `Ran automated review on plan ${plan.id}: status=${report.status}, conflicts=${report.conflicts.length}, findings=${report.findings.length}`,
    });
    res.status(201).json({ plan, review: report });
  });

  // Human-only review sign-off (enforces approvals:decide RBAC — agents cannot self-approve)
  router.post('/brain/reviews/:id/decide', requirePerm('approvals:decide', 'review_report'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const report = state.reviewReports.find((r) => r.id === paramStr(req.params.id));
    if (!report) {
      res.status(404).json({ error: 'Review report not found' });
      return;
    }
    if (!canAccessProjectId(user, report.projectId)) {
      denyProjectAccess(user, res, 'review_report', report.id, report.projectId);
      return;
    }
    const decision = req.body?.decision === 'approve' ? 'human_approved' : req.body?.decision === 'reject' ? 'rejected' : null;
    if (!decision) {
      res.status(400).json({ error: 'Decision must be "approve" or "reject"' });
      return;
    }
    if (decision === 'human_approved' && report.conflicts.length > 0) {
      res.status(400).json({ error: 'Cannot approve review while unresolved multi-agent file conflicts exist' });
      return;
    }

    const candidate = req.body?.githubHead;
    let approvedGitHubHead: typeof report.approvedGitHubHead;
    if (decision === 'human_approved' && candidate !== undefined) {
      const repositoryId = str(candidate?.repositoryId, 80);
      const branch = str(candidate?.branch, 120);
      const sha = str(candidate?.sha, 64).toLowerCase();
      const repository = state.repositories.find((repo) =>
        repo.id === repositoryId && repo.projectId === report.projectId && repo.provider === 'github');
      if (!repository || !branch || !/^[a-f0-9]{40,64}$/.test(sha)) {
        res.status(400).json({ error: 'Select the repository and enter the reviewed branch and commit SHA.' });
        return;
      }
      approvedGitHubHead = { repositoryId, branch, sha };
    }
    const ts = nowIso();
    report.approvedGitHubHead = approvedGitHubHead;
    report.status = decision;
    report.decidedBy = user.email;
    report.decidedAt = ts;
    report.decisionNote = str(req.body?.note, 400) || undefined;

    const plan = state.orchestrationPlans.find((p) => p.id === report.planId);
    if (plan) {
      if (decision === 'human_approved') {
        plan.deliveryState = 'approved';
      }
      plan.updatedAt = ts;
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:review_decide',
      resourceType: 'review_report',
      resourceId: report.id,
      outcome: 'success',
      details: `Human reviewer ${user.email} marked review ${report.id} as ${decision}`,
    });
    res.json({ review: report, plan });
  });

  // Delivery gate: Completed -> Verified -> Approved -> Delivered (optionally creates real GitHub PR)
  const delivering = new Set<string>();
  router.post('/brain/plans/:id/deliver', requirePerm('approvals:decide', 'orchestration_plan'), async (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const plan = state.orchestrationPlans.find((p) => p.id === paramStr(req.params.id));
    if (!plan) {
      res.status(404).json({ error: 'Orchestration plan not found' });
      return;
    }
    if (!canAccessProjectId(user, plan.projectId)) {
      denyProjectAccess(user, res, 'orchestration_plan', plan.id, plan.projectId);
      return;
    }

    if (delivering.has(plan.id)) {
      res.status(409).json({ error: 'Delivery is already in progress.' });
      return;
    }
    if (plan.deliveryState === 'delivered' && (req.body?.createPullRequest !== true || plan.prUrl)) {
      res.json({ plan, prUrl: plan.prUrl });
      return;
    }
    delivering.add(plan.id);
    try {
      const gate = canCompletePlan(plan, state.approvals);
      if (!gate.ok) {
        res.status(400).json({ error: `Delivery blocked: ${gate.reason}` });
        return;
      }

      const latestReview = state.reviewReports.find((r) => r.planId === plan.id);
      if (latestReview && latestReview.conflicts.length > 0) {
        res.status(400).json({ error: 'Delivery blocked: unresolved file conflicts in latest review report' });
        return;
      }

      let prUrl = plan.prUrl;
      if (req.body?.createPullRequest === true) {
        if (latestReview?.status !== 'human_approved') {
          res.status(409).json({ error: 'GitHub delivery requires an approved human review.' });
          return;
        }
        const githubRepositories = state.repositories.filter((r) => r.projectId === plan.projectId && r.provider === 'github');
        const requestedRepositoryId = str(req.body?.repositoryId, 80);
        const ghRepo = requestedRepositoryId
          ? githubRepositories.find((repo) => repo.id === requestedRepositoryId)
          : githubRepositories.length === 1 ? githubRepositories[0] : undefined;
        if (!ghRepo && (requestedRepositoryId || githubRepositories.length > 1)) {
          res.status(400).json({ error: 'Select the GitHub repository for PR delivery.' });
          return;
        }
        const token = store.getIntegrationSecret('github');
        const headBranch = str(req.body?.headBranch, 120);
        if (!ghRepo || !headBranch) {
          res.status(400).json({ error: 'Select the GitHub repository and head branch before PR delivery.' });
          return;
        }
        const approved = latestReview.approvedGitHubHead;
        if (!approved || approved.repositoryId !== ghRepo.id || approved.branch !== headBranch) {
          res.status(409).json({ error: 'Approve this repository, branch and commit in Review before delivery.' });
          return;
        }
        const remoteSha = await fetchGitHubBranchSha(ghRepo.fullName, headBranch, token);
        if (remoteSha !== approved.sha) {
          res.status(409).json({ error: 'GitHub branch does not match the reviewed commit. Review it again before delivery.' });
          return;
        }
        if (state.reviewReports.find((report) => report.planId === plan.id) !== latestReview ||
            latestReview.status !== 'human_approved' || latestReview.approvedGitHubHead !== approved) {
          res.status(409).json({ error: 'The review changed while checking the GitHub branch.' });
          return;
        }
        const prRes = await createGitHubPullRequest(ghRepo.fullName, token, {
          title: str(req.body?.prTitle, 180) || `[Kepler] ${plan.title}`,
          body: `Plan ${plan.id}. Reviewed commit: ${approved.sha}. Approved by: ${user.email}.`,
          head: headBranch,
          base: ghRepo.defaultBranch,
        });
        if (!prRes.ok || !prRes.prUrl || prRes.headSha !== approved.sha) {
          res.status(502).json({ error: prRes.error || 'GitHub did not confirm the reviewed commit. Check the pull request on GitHub.', prUrl: prRes.prUrl });
          return;
        }
        prUrl = prRes.prUrl;
      }

      const ts = nowIso();
      plan.stage = 'completion';
      plan.deliveryState = 'delivered';
      plan.completedAt = plan.completedAt ?? ts;
      plan.prUrl = prUrl;
      plan.updatedAt = ts;

      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'brain:plan_deliver',
        resourceType: 'orchestration_plan',
        resourceId: plan.id,
        outcome: 'success',
        details: `Delivered plan ${plan.id} (evidence=${plan.evidence.length}${prUrl ? `, pr=${prUrl}` : ''})`,
      });

      res.json({ plan, prUrl });
    } finally {
      delivering.delete(plan.id);
    }
  });

  return router;
}
