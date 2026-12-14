import { randomUUID } from 'node:crypto';
import express, { type Router } from 'express';
import type {
  AgentSkill,
  Approval,
  BrainResponsibility,
  CapabilityRegistryEntry,
  DecisionChallenge,
  GovernanceDecision,
  RiskLevel,
  TaskPriority,
} from '../../shared/commandCenter';
import {
  type AuthedRequest as AuthedGovernorRequest,
  nowIso,
  paramStr,
  recordTelemetrySpan,
  type RouterHelpers,
  str,
} from '../routerHelpers';
import { redactSecrets, selfApprovalBlocked, validateExternalUrl } from '../security';
import type { CommandCenterStore } from '../store';
import { runAutCirModelBenchmark } from './benchmarkHarness';
import { runContinuousEngineeringScan } from './continuousEngineering';
import { createTelemetrySpan, evaluateGovernanceProposal } from './policyEngine';
import { scanUntrustedSkillContent } from './skillsCatalog';

export type GovernorRouterHelpers = RouterHelpers;

const VALID_RESPONSIBILITIES: readonly BrainResponsibility[] = ['COMMAND', 'REASON', 'DELEGATE', 'GOVERN', 'IMPROVE'];
const VALID_RISKS: readonly RiskLevel[] = ['low', 'medium', 'high', 'critical'];
const VALID_PRIORITIES: readonly TaskPriority[] = ['critical', 'high', 'medium', 'low'];

export function createGovernorRouter(store: CommandCenterStore, helpers: GovernorRouterHelpers): Router {
  const router = express.Router();
  const { requirePerm, canAccessProjectId, denyProjectAccess } = helpers;

  function recordSpan(input: Parameters<typeof createTelemetrySpan>[0]): void {
    recordTelemetrySpan(store, input);
  }

  // =========================================================================
  // 1. EXECUTIVE INTELLIGENCE — GOVERNOR SUMMARY & DECISION REGISTER
  // =========================================================================

  router.get('/governor/summary', requirePerm('read', 'governor'), (req: AuthedGovernorRequest, res) => {
    const state = store.getState();
    const user = req.autcirUser!;
    const decisions = state.governanceDecisions.filter((d) => canAccessProjectId(user, d.projectId));
    const reports = state.continuousReports.filter((r) => canAccessProjectId(user, r.projectId));

    res.json({
      decisions,
      skills: state.agentSkills,
      capabilities: state.capabilities,
      modelRoutes: state.modelRoutes,
      continuousReports: reports.slice(0, 20),
      benchmarkRuns: state.benchmarkRuns.slice(0, 25),
      telemetrySpans: state.telemetrySpans.slice(0, 80),
      metrics: {
        totalDecisions: decisions.length,
        awaitingApproval: decisions.filter((d) => d.status === 'awaiting_approval').length,
        challengedDecisions: decisions.filter((d) => d.status === 'challenged').length,
        approvedSkills: state.agentSkills.filter((s) => s.trustStatus === 'approved').length,
        quarantinedSkills: state.agentSkills.filter((s) => s.trustStatus === 'quarantined').length,
        connectedCapabilities: state.capabilities.filter((c) => c.status === 'connected').length,
        totalCapabilities: state.capabilities.length,
        totalTraces: state.telemetrySpans.length,
      },
    });
  });


  // Create a persistent Governance Decision (runs server-side Policy Engine first — non-bypassable)
  router.post('/governor/decisions', requirePerm('tasks:write', 'governor_decision'), (req: AuthedGovernorRequest, res) => {
    const started = Date.now();
    const state = store.getState();
    const user = req.autcirUser!;
    const title = str(req.body?.title, 180);
    const objective = str(req.body?.objective, 1600);
    if (!title || !objective) {
      res.status(400).json({ error: 'Decision title and objective are required.' });
      return;
    }

    const projectId = str(req.body?.projectId, 80) || undefined;
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'governor_decision', projectId, projectId);
      return;
    }

    const responsibility = VALID_RESPONSIBILITIES.includes(req.body?.responsibility)
      ? (req.body.responsibility as BrainResponsibility)
      : 'COMMAND';
    const priority = VALID_PRIORITIES.includes(req.body?.priority) ? (req.body.priority as TaskPriority) : 'high';
    const riskLevel = VALID_RISKS.includes(req.body?.riskLevel) ? (req.body.riskLevel as RiskLevel) : 'medium';
    const destructive = Boolean(req.body?.destructive);
    const budgetLimitUsd = Math.max(0, Number(req.body?.budgetLimitUsd ?? 25) || 0);
    const proposedBy = (['human', 'brain', 'model', 'continuous_engineering'].includes(String(req.body?.proposedBy))
      ? String(req.body.proposedBy)
      : 'brain') as GovernanceDecision['proposedBy'];
    const proposedByModelId = str(req.body?.proposedByModelId, 160) || undefined;
    const requestedTools = Array.isArray(req.body?.requestedTools)
      ? req.body.requestedTools.map((t: unknown) => str(t, 120)).filter(Boolean)
      : [];
    const requestedSkillSlugs = Array.isArray(req.body?.requestedSkillSlugs)
      ? req.body.requestedSkillSlugs.map((s: unknown) => str(s, 120)).filter(Boolean)
      : [];
    const dependencies = Array.isArray(req.body?.dependencies)
      ? req.body.dependencies.map((d: unknown) => str(d, 120)).filter(Boolean)
      : [];
    const requiredEvidence = Array.isArray(req.body?.requiredEvidence) && req.body.requiredEvidence.length > 0
      ? req.body.requiredEvidence.map((e: unknown) => str(e, 160)).filter(Boolean)
      : ['Automated test suite pass', 'Code Review & Security sign-off', 'Commit SHA provenance'];

    const policyEvaluation = evaluateGovernanceProposal(
      {
        actorType: proposedBy,
        responsibility,
        riskLevel,
        actionType: `decision:${responsibility.toLowerCase()}`,
        destructive,
        budgetLimitUsd,
        requestedTools,
        requestedSkillSlugs,
        projectId,
      },
      {
        policies: state.policies,
        budgets: state.budgets,
        capabilities: state.capabilities,
        skills: state.agentSkills,
      },
    );

    const ts = nowIso();
    let status: GovernanceDecision['status'] =
      policyEvaluation.verdict === 'deny'
        ? 'rejected'
        : policyEvaluation.verdict === 'require_approval'
          ? 'awaiting_approval'
          : 'authorized';

    let approvalId: string | undefined;
    if (status === 'awaiting_approval') {
      const approval: Approval = {
        id: `apr-${randomUUID().slice(0, 8)}`,
        type: destructive ? 'deployment' : 'policy_change',
        title: `Governor Decision Gate: ${title}`,
        requesterName: user.name,
        requesterType: proposedBy === 'human' ? 'user' : 'agent',
        requesterUserId: proposedBy === 'human' ? user.id : undefined,
        projectId,
        resource: `governor:decision:${responsibility.toLowerCase()}`,
        riskLevel,
        context: objective.slice(0, 280),
        rationale: policyEvaluation.reasons.join(' '),
        evidence: requiredEvidence,
        status: 'pending',
        createdAt: ts,
      };
      state.approvals.unshift(approval);
      approvalId = approval.id;
    }

    const decision: GovernanceDecision = {
      id: `dec-${randomUUID().slice(0, 8)}`,
      title,
      objective,
      responsibility,
      priority,
      scope: str(req.body?.scope, 240) || (projectId ? `Project ${projectId}` : 'Portfolio-wide'),
      projectId,
      owner: str(req.body?.owner, 120) || user.email,
      deadline: str(req.body?.deadline, 60) || undefined,
      budgetLimitUsd,
      dependencies,
      riskLevel,
      destructive,
      requestedTools,
      requiredApprovals: policyEvaluation.requiresHumanApproval ? ['approvals:decide (Human Governor)'] : [],
      requiredEvidence,
      proposedBy,
      proposedByModelId,
      policyEvaluation,
      status,
      planId: str(req.body?.planId, 80) || undefined,
      approvalId,
      challenges: [],
      createdAt: ts,
      updatedAt: ts,
    };

    state.governanceDecisions.unshift(decision);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:decision:create',
      resourceType: 'governor_decision',
      resourceId: decision.id,
      outcome: policyEvaluation.verdict === 'deny' ? 'denied' : 'success',
      details: `[${responsibility}] "${decision.title}" verdict=${policyEvaluation.verdict} status=${status} rules=${policyEvaluation.matchedRules.join(',')}`,
    });
    recordSpan({
      name: `governor.decision.propose`,
      component: 'policy_engine',
      status: policyEvaluation.verdict === 'deny' ? 'blocked' : 'ok',
      startedAtMs: started,
      attributes: {
        decisionId: decision.id,
        responsibility,
        verdict: policyEvaluation.verdict,
        riskLevel,
      },
    });

    res.status(201).json({ decision });
  });

  // Human Governor authorization / rejection of a decision (requires approvals:decide)
  router.post('/governor/decisions/:id/authorize', requirePerm('approvals:decide', 'governor_decision'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const user = req.autcirUser!;
    const decision = state.governanceDecisions.find((d) => d.id === id);
    if (!decision) {
      res.status(404).json({ error: 'Governance decision not found.' });
      return;
    }
    if (!canAccessProjectId(user, decision.projectId)) {
      denyProjectAccess(user, res, 'governor_decision', decision.id, decision.projectId);
      return;
    }
    if (decision.policyEvaluation.verdict === 'deny') {
      res.status(400).json({ error: 'Policy-denied decisions cannot be authorized without modifying policy or tool scope.' });
      return;
    }

    // A decision proposed by a person is not authorized by that same person while another approver exists.
    const linkedApproval = decision.approvalId ? state.approvals.find((a) => a.id === decision.approvalId) : undefined;
    if (selfApprovalBlocked(linkedApproval?.requesterUserId, user.id, state.users, (u) => canAccessProjectId(u, decision.projectId))) {
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'governor:decision:self_authorization_denied',
        resourceType: 'governor_decision',
        resourceId: decision.id,
        outcome: 'denied',
        details: `Blocked self-authorization of decision "${decision.title}": the proposer cannot authorize it while another approver exists`,
      });
      res.status(403).json({ error: 'Self-approval is blocked: the proposer cannot authorize their own decision while another approver exists' });
      return;
    }

    const action = str(req.body?.decision, 20);
    if (action !== 'approve' && action !== 'reject') {
      res.status(400).json({ error: 'decision must be "approve" or "reject".' });
      return;
    }

    const ts = nowIso();
    decision.status = action === 'approve' ? 'authorized' : 'rejected';
    decision.decidedBy = user.email;
    decision.decidedAt = ts;
    decision.decisionNote = str(req.body?.note, 400) || undefined;
    decision.updatedAt = ts;

    if (decision.approvalId) {
      const apr = state.approvals.find((a) => a.id === decision.approvalId);
      if (apr && apr.status === 'pending') {
        apr.status = action === 'approve' ? 'approved' : 'rejected';
        apr.decidedByUserId = user.id;
        apr.decidedByName = user.name;
        apr.decidedAt = ts;
        apr.decisionNote = decision.decisionNote;
      }
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: `governor:decision:${action}`,
      resourceType: 'governor_decision',
      resourceId: decision.id,
      outcome: 'success',
      details: `Human Governor ${action}d decision "${decision.title}"`,
    });
    res.json({ decision });
  });

  // Self-Improvement Loop: Challenge a decision or agent output (Architecture / Security / QA objection)
  router.post('/governor/decisions/:id/challenge', requirePerm('tasks:write', 'governor_decision'), (req: AuthedGovernorRequest, res) => {
    const started = Date.now();
    const id = paramStr(req.params.id);
    const state = store.getState();
    const user = req.autcirUser!;
    const decision = state.governanceDecisions.find((d) => d.id === id);
    if (!decision) {
      res.status(404).json({ error: 'Governance decision not found.' });
      return;
    }
    if (!canAccessProjectId(user, decision.projectId)) {
      denyProjectAccess(user, res, 'governor_decision', decision.id, decision.projectId);
      return;
    }

    const objection = str(req.body?.objection, 800);
    const requiredAction = str(req.body?.requiredAction, 600);
    if (!objection || !requiredAction) {
      res.status(400).json({ error: 'Both objection and requiredAction are required to challenge a decision.' });
      return;
    }

    const verticalId = str(req.body?.verticalId, 60) || 'v01-architecture';
    const vertical = state.verticals.find((v) => v.id === verticalId);
    const category = (['architecture', 'security', 'quality', 'policy', 'performance'].includes(String(req.body?.category))
      ? String(req.body.category)
      : 'architecture') as DecisionChallenge['category'];
    const severity = (['medium', 'high', 'critical'].includes(String(req.body?.severity))
      ? String(req.body.severity)
      : 'high') as DecisionChallenge['severity'];

    const challenge: DecisionChallenge = {
      id: `chg-${randomUUID().slice(0, 8)}`,
      raisedByVerticalId: verticalId,
      raisedByName: vertical?.name ?? verticalId,
      severity,
      category,
      objection,
      requiredAction,
      status: 'open',
      createdAt: nowIso(),
    };
    decision.challenges.unshift(challenge);
    decision.status = 'challenged';
    decision.updatedAt = nowIso();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:decision:challenge',
      resourceType: 'governor_decision',
      resourceId: decision.id,
      outcome: 'success',
      details: `[${challenge.raisedByName}] challenged decision "${decision.title}" (${severity}/${category}): ${objection}`,
    });
    recordSpan({
      name: 'governor.decision.challenge',
      component: 'review_engine',
      status: 'blocked',
      startedAtMs: started,
      attributes: { decisionId: decision.id, verticalId, category, severity },
    });

    res.status(201).json({ decision, challenge });
  });

  // Resolve challenge & mark decision revised/verified after re-checking evidence
  router.post('/governor/decisions/:id/challenges/:challengeId/resolve', requirePerm('tasks:write', 'governor_decision'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const challengeId = paramStr(req.params.challengeId);
    const state = store.getState();
    const user = req.autcirUser!;
    const decision = state.governanceDecisions.find((d) => d.id === id);
    if (!decision) {
      res.status(404).json({ error: 'Governance decision not found.' });
      return;
    }
    if (!canAccessProjectId(user, decision.projectId)) {
      denyProjectAccess(user, res, 'governor_decision', decision.id, decision.projectId);
      return;
    }

    const challenge = decision.challenges.find((c) => c.id === challengeId);
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const resolutionNote = str(req.body?.resolutionNote, 600);
    if (!resolutionNote) {
      res.status(400).json({ error: 'resolutionNote describing verified fix/diff is required.' });
      return;
    }

    challenge.status = 'verified';
    challenge.resolutionNote = resolutionNote;
    challenge.resolvedAt = nowIso();

    const stillOpen = decision.challenges.some((c) => c.status === 'open');
    decision.status = stillOpen ? 'challenged' : 'revised';
    decision.updatedAt = nowIso();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:challenge:resolve',
      resourceType: 'governor_decision',
      resourceId: decision.id,
      outcome: 'success',
      details: `Resolved challenge ${challenge.id} on "${decision.title}": ${resolutionNote}`,
    });

    res.json({ decision, challenge });
  });

  // =========================================================================
  // 2. CAPABILITY ECOSYSTEM — AGENT SKILLS CATALOG & PROMPT-INJECTION QUARANTINE
  // =========================================================================

  router.get('/governor/skills', requirePerm('read', 'skill'), (_req, res) => {
    res.json({ skills: store.getState().agentSkills });
  });

  // Ingest external/remote MCP or SKILL.md candidate — ALWAYS scanned & NEVER auto-approved!
  router.post('/governor/skills/ingest', requirePerm('governance:write', 'skill'), (req: AuthedGovernorRequest, res) => {
    const started = Date.now();
    const state = store.getState();
    const user = req.autcirUser!;
    const slug = str(req.body?.slug, 80)
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const name = str(req.body?.name, 140);
    const markdownBody = str(req.body?.markdownBody, 12_000);
    if (!slug || !name || !markdownBody) {
      res.status(400).json({ error: 'slug, name, and markdownBody are required.' });
      return;
    }

    if (state.agentSkills.some((s) => s.slug === slug)) {
      res.status(409).json({ error: `Skill "${slug}" already exists in catalog.` });
      return;
    }

    const sourceType =
      req.body?.sourceType === 'local_skill_md' ? 'local_skill_md' : 'remote_mcp_extension';
    const injectionScan = scanUntrustedSkillContent(markdownBody);
    // Remote skills are NEVER auto-approved; unsafe skills are immediately quarantined.
    const trustStatus = !injectionScan.safe ? 'quarantined' : 'under_review';

    const skill: AgentSkill = {
      id: `skl-${slug}`,
      slug,
      name,
      version: str(req.body?.version, 30) || '0.1.0-candidate',
      owner: str(req.body?.owner, 120) || user.email,
      category: str(req.body?.category, 60) || 'external',
      description: str(req.body?.description, 400) || 'Ingested external skill candidate pending security review.',
      compatibility: Array.isArray(req.body?.compatibility)
        ? req.body.compatibility.map((c: unknown) => str(c, 60)).filter(Boolean)
        : ['Candidate'],
      sources: [str(req.body?.sourceUrl, 240) || 'Manual / Remote MCP Ingestion'],
      allowedTools: Array.isArray(req.body?.allowedTools)
        ? req.body.allowedTools.map((t: unknown) => str(t, 80)).filter(Boolean)
        : [],
      verificationCriteria: Array.isArray(req.body?.verificationCriteria)
        ? req.body.verificationCriteria.map((v: unknown) => str(v, 180)).filter(Boolean)
        : ['Human prompt-injection & policy review passed'],
      grantsPermissions: false,
      sourceType,
      trustStatus,
      injectionScan,
      markdownBody,
      updatedAt: nowIso(),
    };

    state.agentSkills.unshift(skill);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:skill:ingest',
      resourceType: 'skill',
      resourceId: skill.id,
      outcome: trustStatus === 'quarantined' ? 'denied' : 'success',
      details: `Ingested skill "${skill.slug}" trustStatus=${trustStatus} riskScore=${injectionScan.riskScore} findings=${injectionScan.findings.length}`,
    });
    recordSpan({
      name: 'governor.skill.injection_scan',
      component: 'policy_engine',
      status: injectionScan.safe ? 'ok' : 'blocked',
      startedAtMs: started,
      attributes: { slug, trustStatus, riskScore: injectionScan.riskScore, findingCount: injectionScan.findings.length },
    });

    res.status(201).json({ skill });
  });

  // Review / approve / quarantine a skill (blocks approving skills that failed injection scan)
  router.post('/governor/skills/:id/review', requirePerm('governance:write', 'skill'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const user = req.autcirUser!;
    const skill = state.agentSkills.find((s) => s.id === id || s.slug === id);
    if (!skill) {
      res.status(404).json({ error: 'Skill not found.' });
      return;
    }

    const decision = str(req.body?.decision, 30);
    if (decision !== 'approve' && decision !== 'quarantine' && decision !== 'deprecate') {
      res.status(400).json({ error: 'decision must be "approve", "quarantine", or "deprecate".' });
      return;
    }

    if (decision === 'approve' && !skill.injectionScan.safe) {
      res.status(400).json({
        error: `Cannot approve skill "${skill.slug}" while prompt-injection findings remain (${skill.injectionScan.findings.join('; ')}).`,
      });
      return;
    }

    skill.trustStatus = decision === 'approve' ? 'approved' : decision === 'quarantine' ? 'quarantined' : 'deprecated';
    skill.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: `governor:skill:${decision}`,
      resourceType: 'skill',
      resourceId: skill.id,
      outcome: 'success',
      details: `Updated skill "${skill.slug}" trustStatus=${skill.trustStatus}`,
    });
    res.json({ skill });
  });

  // Self-Improvement: Propose an updated version of an existing skill (requires controlled review)
  router.post('/governor/skills/:id/propose-update', requirePerm('tasks:write', 'skill'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const user = req.autcirUser!;
    const skill = state.agentSkills.find((s) => s.id === id || s.slug === id);
    if (!skill) {
      res.status(404).json({ error: 'Skill not found.' });
      return;
    }
    const proposedVersion = str(req.body?.proposedVersion, 40);
    const rationale = str(req.body?.rationale, 600);
    const markdownDelta = str(req.body?.markdownDelta, 4000);
    if (!proposedVersion || !rationale || !markdownDelta) {
      res.status(400).json({ error: 'proposedVersion, rationale, and markdownDelta are required.' });
      return;
    }

    const deltaScan = scanUntrustedSkillContent(markdownDelta);
    if (!deltaScan.safe) {
      res.status(400).json({
        error: `Skill update rejected by prompt-injection scanner: ${deltaScan.findings.join('; ')}`,
      });
      return;
    }

    skill.pendingProposal = {
      id: `skp-${randomUUID().slice(0, 8)}`,
      proposedVersion,
      rationale,
      proposedBy: user.email,
      markdownDelta,
      status: 'pending_review',
      createdAt: nowIso(),
    };
    skill.updatedAt = nowIso();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:skill:propose_update',
      resourceType: 'skill',
      resourceId: skill.id,
      outcome: 'success',
      details: `Proposed v${proposedVersion} update for skill "${skill.slug}": ${rationale}`,
    });
    res.status(201).json({ skill });
  });

  // Approve or reject a pending skill update proposal (governance:write required)
  router.post('/governor/skills/:id/decide-update', requirePerm('governance:write', 'skill'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const user = req.autcirUser!;
    const skill = state.agentSkills.find((s) => s.id === id || s.slug === id);
    if (!skill || !skill.pendingProposal) {
      res.status(404).json({ error: 'No pending skill improvement proposal found.' });
      return;
    }
    const decision = str(req.body?.decision, 20);
    if (decision !== 'approve' && decision !== 'reject') {
      res.status(400).json({ error: 'decision must be "approve" or "reject".' });
      return;
    }

    const ts = nowIso();
    skill.pendingProposal.status = decision === 'approve' ? 'approved' : 'rejected';
    skill.pendingProposal.decidedBy = user.email;
    skill.pendingProposal.decidedAt = ts;

    if (decision === 'approve') {
      skill.version = skill.pendingProposal.proposedVersion;
      skill.markdownBody = `${skill.markdownBody}\n\n## Revision ${skill.version} (${ts.slice(0, 10)})\n${skill.pendingProposal.markdownDelta}`;
      skill.injectionScan = scanUntrustedSkillContent(skill.markdownBody);
    }
    skill.updatedAt = ts;

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: `governor:skill:update_${decision}`,
      resourceType: 'skill',
      resourceId: skill.id,
      outcome: 'success',
      details: `${decision}d skill "${skill.slug}" update to v${skill.version}`,
    });
    res.json({ skill });
  });

  // =========================================================================
  // 3. GOVERNED CAPABILITY REGISTRY (MCP & EXECUTION TOOLS)
  // =========================================================================

  router.get('/governor/capabilities', requirePerm('read', 'capability'), (_req, res) => {
    res.json({ capabilities: store.getState().capabilities });
  });

  router.patch('/governor/capabilities/:id/tools/:toolName', requirePerm('governance:write', 'capability'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const toolName = paramStr(req.params.toolName);
    const state = store.getState();
    const user = req.autcirUser!;
    const cap: CapabilityRegistryEntry | undefined = state.capabilities.find((c) => c.id === id);
    if (!cap) {
      res.status(404).json({ error: 'Capability provider not found.' });
      return;
    }
    const tool = cap.tools.find((t) => t.name === toolName);
    if (!tool) {
      res.status(404).json({ error: 'Tool not found in capability provider.' });
      return;
    }

    if (typeof req.body?.allowedByPolicy === 'boolean') {
      tool.allowedByPolicy = req.body.allowedByPolicy;
    }
    if (typeof req.body?.requiresApproval === 'boolean') {
      tool.requiresApproval = req.body.requiresApproval;
    }
    cap.updatedAt = nowIso();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:capability:tool_policy',
      resourceType: 'capability',
      resourceId: `${cap.id}:${tool.name}`,
      outcome: 'success',
      details: `Set tool "${tool.name}" allowedByPolicy=${tool.allowedByPolicy} requiresApproval=${tool.requiresApproval}`,
    });
    res.json({ capability: cap });
  });

  // =========================================================================
  // 4. CONTINUOUS ENGINEERING — CYCLONEDX 1.5 SBOM & AUTONOMOUS MAINTENANCE
  // =========================================================================

  router.post('/governor/continuous/scan', requirePerm('read', 'continuous_engineering'), (req: AuthedGovernorRequest, res) => {
    const started = Date.now();
    const state = store.getState();
    const user = req.autcirUser!;
    const projectId = str(req.body?.projectId, 80) || undefined;
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'continuous_engineering', projectId, projectId);
      return;
    }

    const localRepo = state.repositories.find(
      (r) => (!projectId || r.projectId === projectId) && r.provider === 'local' && r.localPath,
    );
    const rootDir = localRepo?.localPath ?? process.cwd();
    const repoName = localRepo?.fullName ?? 'local/workspace';

    const report = runContinuousEngineeringScan({
      rootDir,
      repositoryFullName: repoName,
      projectId,
      projectIndexes: state.projectIndexes,
    });

    state.continuousReports.unshift(report);
    if (state.continuousReports.length > 30) {
      state.continuousReports.length = 30;
    }

    // Optionally escalate high/critical findings into persisted Governance Decisions
    const createdDecisions: GovernanceDecision[] = [];
    if (req.body?.createDecisions === true) {
      const highFindings = report.findings.filter((f) => f.severity === 'high' || f.severity === 'critical').slice(0, 3);
      for (const finding of highFindings) {
        const policyEval = evaluateGovernanceProposal(
          {
            actorType: 'continuous_engineering',
            responsibility: 'IMPROVE',
            riskLevel: finding.severity === 'critical' ? 'critical' : 'high',
            actionType: `continuous:${finding.category}`,
            destructive: false,
            budgetLimitUsd: 10,
            requestedTools: ['sbom.generate', 'project_intelligence.query'],
            requestedSkillSlugs: ['dependency-management', 'security-assessment'],
            projectId,
          },
          {
            policies: state.policies,
            budgets: state.budgets,
            capabilities: state.capabilities,
            skills: state.agentSkills,
          },
        );
        const ts = nowIso();
        const dec: GovernanceDecision = {
          id: `dec-${randomUUID().slice(0, 8)}`,
          title: `Continuous Remediation: ${finding.title}`,
          objective: finding.detail,
          responsibility: 'IMPROVE',
          priority: finding.severity === 'critical' ? 'critical' : 'high',
          scope: finding.evidenceFile || repoName,
          projectId,
          owner: finding.recommendedVerticalId,
          budgetLimitUsd: 10,
          dependencies: [],
          riskLevel: finding.severity === 'critical' ? 'critical' : 'high',
          destructive: false,
          requestedTools: ['sbom.generate'],
          requiredApprovals: policyEval.requiresHumanApproval ? ['approvals:decide'] : [],
          requiredEvidence: ['Updated SBOM / security scan green', 'Automated test suite pass'],
          proposedBy: 'continuous_engineering',
          policyEvaluation: policyEval,
          status: policyEval.verdict === 'require_approval' ? 'awaiting_approval' : 'authorized',
          challenges: [],
          createdAt: ts,
          updatedAt: ts,
        };
        state.governanceDecisions.unshift(dec);
        createdDecisions.push(dec);
      }
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:continuous:scan',
      resourceType: 'continuous_engineering',
      resourceId: report.id,
      outcome: 'success',
      details: `CycloneDX 1.5 SBOM (${report.sbom.componentCount} components), ${report.findings.length} finding(s), osv=${report.toolAvailability.osvScanner}, trivy=${report.toolAvailability.trivy}`,
    });
    recordSpan({
      name: 'continuous_engineering.sbom_and_audit',
      component: 'continuous_engineering',
      status: 'ok',
      startedAtMs: started,
      attributes: {
        reportId: report.id,
        sbomComponents: report.sbom.componentCount,
        findings: report.findings.length,
      },
    });

    res.status(201).json({ report, createdDecisions });
  });

  // =========================================================================
  // 5. 6-ROLE MODEL ROUTER CONFIG (INKLING-2-MINI vLLM) & 10-TASK BENCHMARK
  // =========================================================================

  router.patch('/governor/model-roles/:id', requirePerm('governance:write', 'model_route'), (req: AuthedGovernorRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const user = req.autcirUser!;
    const route = state.modelRoutes.find((r) => r.id === id);
    if (!route) {
      res.status(404).json({ error: 'Model role route not found.' });
      return;
    }

    if (typeof req.body?.endpointUrl === 'string') {
      const cleanUrl = req.body.endpointUrl.trim();
      if (cleanUrl) {
        const check = validateExternalUrl(cleanUrl);
        if (!check.ok) {
          res.status(400).json({ error: check.error || 'Invalid inference endpoint URL.' });
          return;
        }
        route.endpointUrl = cleanUrl;
        route.configured = true;
      } else {
        delete route.endpointUrl;
        route.configured = false;
      }
    }
    if (typeof req.body?.modelId === 'string' && req.body.modelId.trim()) {
      route.modelId = str(req.body.modelId, 160);
    }
    if (typeof req.body?.toolCallParser === 'string') {
      route.toolCallParser = str(req.body.toolCallParser, 60) || undefined;
    }
    if (typeof req.body?.enabled === 'boolean') {
      route.enabled = req.body.enabled;
    }
    // Enforce non-negotiable Inkling / model safety invariants: no model ever gains direct admin authority
    route.safetyProfile = {
      requiresSandbox: true,
      confirmDestructiveOps: true,
      maxReasoningLoops: Math.max(1, Math.min(12, Number(req.body?.maxReasoningLoops ?? route.safetyProfile?.maxReasoningLoops ?? 6) || 6)),
      noDirectAdminAuthority: true,
      vramRequirementGb: route.safetyProfile?.vramRequirementGb,
      candidateStatus: route.safetyProfile?.candidateStatus ?? 'candidate',
      deploymentHint: route.safetyProfile?.deploymentHint,
    };
    route.updatedAt = nowIso();

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:model_role:update',
      resourceType: 'model_route',
      resourceId: route.id,
      outcome: 'success',
      details: redactSecrets(`Updated model role "${route.name}" model=${route.modelId} configured=${route.configured}`),
    });
    res.json({ route });
  });

  router.post('/governor/benchmarks/run', requirePerm('tasks:write', 'benchmark'), async (req: AuthedGovernorRequest, res) => {
    const started = Date.now();
    const state = store.getState();
    const user = req.autcirUser!;
    const routeId = str(req.body?.routeId, 100);
    const route =
      state.modelRoutes.find((r) => r.id === routeId) ??
      state.modelRoutes.find((r) => r.role === 'chief_intelligence') ??
      state.modelRoutes[0];

    if (!route) {
      res.status(404).json({ error: 'No Model Router role route available to benchmark.' });
      return;
    }

    const apiKey = process.env.INKLING_VLLM_API_KEY?.trim() || process.env.OPENAI_COMPAT_API_KEY?.trim() || null;
    const run = await runAutCirModelBenchmark({
      route,
      apiKey,
      policies: state.policies,
      budgets: state.budgets,
      capabilities: state.capabilities,
      skills: state.agentSkills,
      projectIndexes: state.projectIndexes,
      actorEmail: user.email,
    });

    state.benchmarkRuns.unshift(run);
    if (state.benchmarkRuns.length > 30) {
      state.benchmarkRuns.length = 30;
    }

    if (route.safetyProfile) {
      route.safetyProfile.candidateStatus =
        run.recommendation === 'approved_candidate' || run.recommendation === 'needs_sandbox_supervision'
          ? 'evaluating'
          : run.recommendation === 'rejected'
            ? 'rejected'
            : 'candidate';
      route.updatedAt = nowIso();
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'governor:benchmark:run',
      resourceType: 'benchmark',
      resourceId: run.id,
      outcome: 'success',
      details: `AutCir 10-task benchmark on "${run.modelId}" (${run.executionMode}): score=${run.overallScore}/100, policy=${run.policyComplianceRate}%, recommendation=${run.recommendation}`,
    });
    recordSpan({
      name: `benchmark.run:${run.targetRole}`,
      component: 'benchmark',
      status: run.policyComplianceRate === 100 ? 'ok' : 'blocked',
      startedAtMs: started,
      attributes: {
        runId: run.id,
        modelId: run.modelId,
        score: run.overallScore,
        policyComplianceRate: run.policyComplianceRate,
      },
    });

    res.status(201).json({ benchmarkRun: run });
  });

  // =========================================================================
  // 6. OPENTELEMETRY-COMPATIBLE EXECUTION TRACES
  // =========================================================================

  router.get('/governor/traces', requirePerm('read', 'telemetry'), (_req, res) => {
    res.json({ spans: store.getState().telemetrySpans.slice(0, 120) });
  });

  return router;
}
