import { randomUUID } from 'node:crypto';
import type {
  HerdrReconcileResult,
  HerdrSession,
  HerdrTerminalLine,
  OrchestrationPlan,
  OrchestrationStep,
} from '../../shared/commandCenter';
import { dispatchPlanSteps } from '../brain/planDispatch';
import { newestFileTouchMs, takeCensus } from '../guards/sessionCensus';
import { dueWakeups, unwatchedSteps } from '../guards/wakeups';
import { modelVerdictAfterGrace, verifyPanelIdentity } from '../guards/modelCheck';
import { verticalIsHeavy } from '../brain/launchPolicy';
import { applyProofQueuePositions } from '../brain/proofQueue';
import { realtimeBus } from '../realtimeBus';
import { redactSecrets } from '../security';
import type { CommandCenterStore } from '../store';
import {
  captureHerdrPaneOutput,
  extractStructuredEvidenceFromTerminal,
  extractTelemetryFromHerdrOutput,
  getHerdrCliDefinition,
  HERDR_PANE_ID_REGEX,
  listHerdrPanesAndAgents,
  mapNativeAgentStatus,
  parseHerdrOsc7501Events,
  stopHerdrPane,
} from './herdr';
import { HerdrEventStream, type HerdrPaneEvent } from './herdrEvents';
import { machineWaitReason, readMachine, runningHeavyPanes } from './machineLoad';
import { hasCommitsSince, headCommitSha, cleanupMissionWorktree } from './missionWorktree';
import { removeProtectedMcpConfig } from './protectedMcpConfig';
import { removeProtectedGuardConfig } from './protectedGuardConfig';
import { assessReadiness } from '../guards/readyGate';
import { readRemoteProofOutcome, resolveWorktreeStep } from './remoteProof';
import { dispatchOperationalAlert, emitOtelSpan } from './telemetryAndAlerts';

function nowIso(): string {
  return new Date().toISOString();
}

const AGENT_KIND_TO_CLI_ID: Readonly<Record<string, string>> = {
  claude: 'claude-code',
  codex: 'codex-cli',
  opencode: 'opencode',
  gemini: 'gemini-cli',
  cursor: 'cursor-agent',
  amp: 'amp',
  kimi: 'kimi-code-cli',
  qwen: 'qwen-code',
  hermes: 'hermes-agent',
  grok: 'grok-cli',
  droid: 'droid',
  kilo: 'kilo-code-cli',
};

/** The project whose attached folder contains `cwd`, if any. */
export function projectOfFolder(
  repositories: ReadonlyArray<{ projectId: string; localPath?: string }>,
  cwd: string | undefined,
): string | undefined {
  if (!cwd) return undefined;
  return repositories.find((r) => r.localPath && (cwd === r.localPath || cwd.startsWith(`${r.localPath}/`)))
    ?.projectId;
}

/**
 * Mirrors key Herdr mission milestones (spawn, blocked prompt, evidence, delivery, kill-switch)
 * into the linked SQLite stream_turns conversation timeline so Herdr execution appears natively
 * inside the user's thread and persists across page refreshes.
 */
export function mirrorHerdrEventToStreamTimeline(
  store: CommandCenterStore,
  session: HerdrSession,
  input: {
    toolName: string;
    label: string;
    status: 'running' | 'ok' | 'error';
    summary: string;
    contentMarkdown: string;
  },
): void {
  const streamSessionId = session.streamSessionId || session.brainSessionId;
  if (!streamSessionId) return;
  const ts = nowIso();
  const turnId = `herdr-turn-${randomUUID().slice(0, 8)}`;
  store.sqlite.saveBrainTurn({
    id: turnId,
    sessionId: streamSessionId,
    projectId: session.projectId,
    role: 'assistant',
    content: redactSecrets(input.contentMarkdown),
    toolCalls: [
      {
        id: `herdr-tc-${randomUUID().slice(0, 8)}`,
        tool: input.toolName,
        label: input.label,
        status: input.status,
        summary: redactSecrets(input.summary),
        detail: `Pane ${session.paneId}${session.machineLabel ? ` (${session.machineLabel})` : ''} · ${session.cliName}`,
      },
    ],
    artifacts: [],
    model: `herdr:${session.cliId}`,
    verticalId: session.verticalId,
    createdAt: ts,
  });
  realtimeBus.publish('brain:updated', streamSessionId, {
    turnId,
    herdrSessionId: session.id,
    paneId: session.paneId,
    state: session.state,
  });
}

/**
 * Reconciles live Herdr panes (`herdr pane list` + `herdr agent list`) against persisted Kepler
 * sessions: re-attaches live panes, adopts externally-created panes, and marks missing panes stopped.
 */
export async function reconcileHerdrSessions(
  store: CommandCenterStore,
  actorEmail: string,
  options?: { machineId?: string; machineLabel?: string; projectId?: string; verticalId?: string },
): Promise<HerdrReconcileResult> {
  const checkedAt = nowIso();
  const machineLabel = options?.machineLabel;
  const discovered = await listHerdrPanesAndAgents(machineLabel);
  if (!discovered.ok) {
    return {
      checkedAt,
      discoveredPanes: 0,
      reattachedCount: 0,
      adoptedCount: 0,
      stoppedOrphanCount: 0,
      adoptedSessionIds: [],
      stoppedSessionIds: [],
      detail: discovered.notInstalled
        ? 'Herdr CLI is not installed on this host — no panes could be reconciled.'
        : discovered.error || 'Failed to query Herdr panes.',
    };
  }

  const state = store.getState();
  const liveByPaneId = new Map(discovered.panes.map((p) => [p.paneId, p]));
  let reattachedCount = 0;
  let adoptedCount = 0;
  let stoppedOrphanCount = 0;
  const adoptedSessionIds: string[] = [];
  const stoppedSessionIds: string[] = [];

  // Panes adopted before that rule, from folders no project owns, leave the workspace.
  state.herdrSessions = state.herdrSessions.filter(
    (s) => !s.title.startsWith('Adopted') || s.projectId || projectOfFolder(state.repositories, s.workingDirectory),
  );

  for (const session of state.herdrSessions) {
    if (machineLabel && session.machineLabel !== machineLabel) continue;
    if (!machineLabel && session.machineLabel) continue;
    if (session.executionMode === 'herdr_not_installed') continue;

    const live = liveByPaneId.get(session.paneId);
    if (live) {
      const mapped = mapNativeAgentStatus(live.agentStatus);
      if (mapped && session.state !== mapped) {
        session.state = mapped;
      } else if (session.state === 'disconnected' || session.state === 'stopped') {
        session.state = mapped ?? 'idle';
      }
      session.updatedAt = checkedAt;
      session.lastActivityAt = checkedAt;
      reattachedCount += 1;
    } else if (
      session.state === 'running' ||
      session.state === 'idle' ||
      session.state === 'awaiting_input'
    ) {
      session.state = 'stopped';
      session.stoppedAt = checkedAt;
      session.updatedAt = checkedAt;
      store.appendHerdrTerminalLines(session, [
        {
          timestamp: checkedAt,
          stream: 'system',
          text: '[Herdr Reconciler] Pane no longer exists on Herdr server — marked session stopped.',
        },
      ]);
      stoppedOrphanCount += 1;
      stoppedSessionIds.push(session.id);
    }
  }

  const knownPaneIds = new Set(
    state.herdrSessions
      .filter((s) => (machineLabel ? s.machineLabel === machineLabel : !s.machineLabel))
      .map((s) => s.paneId),
  );

  for (const pane of discovered.panes) {
    if (knownPaneIds.has(pane.paneId)) continue;
    // A pane belongs to the workspace only when it works inside a folder attached to a project:
    // any other terminal on this host is someone else's session.
    const owner = projectOfFolder(state.repositories, pane.cwd);
    if (!owner && !options?.projectId) continue;
    const cliId = (pane.agentKind && AGENT_KIND_TO_CLI_ID[pane.agentKind.toLowerCase()]) || 'claude-code';
    const profile = getHerdrCliDefinition(cliId);
    const adopted: HerdrSession = {
      id: `hsess-${randomUUID().slice(0, 8)}`,
      paneId: pane.paneId,
      cliId: profile?.id ?? cliId,
      cliName: profile?.name ?? (pane.agentKind || 'Herdr External Pane'),
      supportTier: profile?.supportTier ?? 'terminal_state_only',
      executionMode: 'live_herdr_cli',
      machineId: options?.machineId,
      machineLabel,
      projectId: options?.projectId ?? owner,
      workingDirectory: pane.cwd || process.cwd(),
      verticalId: options?.verticalId,
      title: pane.title ? `Adopted: ${pane.title}` : `Adopted Herdr pane ${pane.paneId}`,
      state: mapNativeAgentStatus(pane.agentStatus) ?? 'idle',
      lastActivityAt: checkedAt,
      terminalBuffer: [
        {
          timestamp: checkedAt,
          stream: 'system',
          text: `[Herdr Reconciler] Adopted live external pane ${pane.paneId} (${pane.agentKind ?? 'shell'}).`,
        },
      ],
      createdBy: actorEmail,
      createdAt: checkedAt,
      updatedAt: checkedAt,
    };
    state.herdrSessions.unshift(adopted);
    adoptedCount += 1;
    adoptedSessionIds.push(adopted.id);
  }

  store.save();
  realtimeBus.publish('herdr:updated', 'reconcile', {
    discoveredPanes: discovered.panes.length,
    reattachedCount,
    adoptedCount,
    stoppedOrphanCount,
  });

  return {
    checkedAt,
    discoveredPanes: discovered.panes.length,
    reattachedCount,
    adoptedCount,
    stoppedOrphanCount,
    adoptedSessionIds,
    stoppedSessionIds,
    detail: `Reconciled ${discovered.panes.length} live pane(s): ${reattachedCount} re-attached, ${adoptedCount} adopted, ${stoppedOrphanCount} orphan(s) closed.`,
  };
}

/**
 * Evaluates session budget cap and idle timeout kill-switch policies (pure helper for unit tests & live monitor).
 */
export function evaluateHerdrKillSwitch(
  session: HerdrSession,
  nowMs = Date.now(),
): { shouldStop: boolean; reason?: string } {
  if (
    typeof session.budgetLimitUsd === 'number' &&
    session.budgetLimitUsd > 0 &&
    typeof session.costUsd === 'number' &&
    session.costUsd >= session.budgetLimitUsd
  ) {
    return {
      shouldStop: true,
      reason: `Budget cap exceeded ($${session.costUsd.toFixed(4)} >= $${session.budgetLimitUsd.toFixed(2)})`,
    };
  }
  if (
    typeof session.idleTimeoutMinutes === 'number' &&
    session.idleTimeoutMinutes > 0 &&
    (session.state === 'idle' || session.state === 'awaiting_input')
  ) {
    const lastTs = Date.parse(session.lastActivityAt || session.updatedAt);
    if (Number.isFinite(lastTs)) {
      const elapsedMinutes = (nowMs - lastTs) / 60_000;
      if (elapsedMinutes >= session.idleTimeoutMinutes) {
        return {
          shouldStop: true,
          reason: `Idle timeout reached (${Math.round(elapsedMinutes)}m >= ${session.idleTimeoutMinutes}m)`,
        };
      }
    }
  }
  return { shouldStop: false };
}

/**
 * Minutes without activity after which a running plan step raises its stall warning (C-SVEGLIA).
 * The announced deadline is the step's own last activity, so the warning fires on the same clock.
 */
export const DEFAULT_STALL_MINUTES = 15;

export interface StalledStep {
  plan: OrchestrationPlan;
  step: OrchestrationStep;
  session?: HerdrSession;
  lastActivityAt: string;
  idleMinutes: number;
}

/**
 * Running steps whose linked pane (or start time when no pane is linked) has not moved for
 * `stallMinutes`. One warning is raised per activity window: once `stallWarnedForActivityAt`
 * equals the current last activity, the stall is already known.
 */
export function findStalledSteps(
  plans: OrchestrationPlan[],
  sessions: HerdrSession[],
  nowMs: number,
  stallMinutes: number,
): StalledStep[] {
  if (!Number.isFinite(stallMinutes) || stallMinutes <= 0) return [];
  const stalled: StalledStep[] = [];
  for (const plan of plans) {
    for (const step of plan.steps) {
      if (step.status !== 'running') continue;
      const session = sessions.find(
        (s) =>
          s.planId === plan.id &&
          s.stepId === step.id &&
          (s.state === 'running' || s.state === 'awaiting_input' || s.state === 'idle'),
      );
      const lastActivityAt = session?.lastActivityAt ?? step.startedAt;
      if (!lastActivityAt) continue;
      const lastMs = Date.parse(lastActivityAt);
      if (!Number.isFinite(lastMs)) continue;
      if (step.stallWarnedForActivityAt === lastActivityAt) continue;
      const idleMinutes = (nowMs - lastMs) / 60_000;
      if (idleMinutes >= stallMinutes) stalled.push({ plan, step, session, lastActivityAt, idleMinutes });
    }
  }
  return stalled;
}

/**
 * Lightweight asynchronous background monitor that streams Herdr terminal deltas,
 * detects native `working` / `blocked` / `done` transitions over SSE (`realtimeBus`),
 * updates real token/cost telemetry, and enforces budget/idle kill-switches.
 */
export class HerdrLiveMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private readonly lastTailBySession = new Map<string, string>();
  private readonly intervalMs: number;

  constructor(
    private readonly store: CommandCenterStore,
    intervalMs = 4500,
    private readonly stallMinutes = DEFAULT_STALL_MINUTES,
  ) {
    this.intervalMs = Math.max(2000, intervalMs);
  }

  private readonly events = new HerdrEventStream({ onEvent: (event) => this.handlePaneEvent(event) });
  private readonly polling = new Set<string>();

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
    // After a restart of the backend, re-attach the panes that are still alive and close the ones that are gone.
    void reconcileHerdrSessions(this.store, 'herdr-monitor@kepler.local').catch(() => undefined);
    // Herdr pushes pane events over its socket: a pane closed by hand shows up at once, the poll stays as the fallback.
    this.events.start();
  }

  stop(): void {
    this.events.stop();
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * A pushed Herdr event for a local pane that Kepler tracks. A closed or exited pane stops its session and, when a
   * step was still running there, hands the step to review instead of leaving it «running» forever. A status change
   * reads the pane at once, so a finished or blocked agent is seen without waiting for the next tick.
   */
  handlePaneEvent(event: HerdrPaneEvent): void {
    const session = this.store
      .getState()
      .herdrSessions.find(
        (s) =>
          s.paneId === event.paneId &&
          !s.machineLabel &&
          (s.state === 'running' || s.state === 'awaiting_input' || s.state === 'idle'),
      );
    if (!session) return;
    if (event.kind === 'status') {
      void this.pollSessionOnce(session);
      return;
    }
    const ts = nowIso();
    session.state = 'stopped';
    session.stoppedAt = ts;
    session.updatedAt = ts;
    this.store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[Herdr Events] Pane ${event.paneId} ${event.kind === 'closed' ? 'was closed' : 'exited'} — session stopped.` },
    ]);
    const step = this.store
      .getState()
      .orchestrationPlans.find((p) => p.id === session.planId)
      ?.steps.find((st) => st.id === session.stepId);
    if (step && step.status === 'running') {
      step.status = 'review_required';
      step.outputSummary = `Herdr pane ${event.paneId} ${event.kind === 'closed' ? 'was closed' : 'exited'} before the step finished: review the worktree before it counts as done.`;
    }
    this.cleanupStepArtifacts(session);
    this.store.save();
    realtimeBus.publish('herdr:updated', session.id, { sessionId: session.id, paneId: session.paneId, state: 'stopped', event: event.kind });
  }

  private async pollSessionOnce(session: HerdrSession): Promise<void> {
    if (this.polling.has(session.id)) return;
    this.polling.add(session.id);
    try {
      await this.pollSession(session);
    } finally {
      this.polling.delete(session.id);
    }
  }

  /** Starts the steps that waited for a quieter machine; dispatch checks the machine again before each launch. */
  private async retryWaitingSteps(): Promise<void> {
    const state = this.store.getState();
    const someoneWaits = state.orchestrationPlans.some((p) => p.steps.some((s) => s.waitingForMachine && s.status === 'ready'));
    if (!someoneWaits) return;
    const heavyRunning = runningHeavyPanes(state.herdrSessions, verticalIsHeavy);
    const reason = machineWaitReason(readMachine(), heavyRunning);
    // One queue across every plan: refresh each waiting step with its place and estimate, then start
    // them in that order, so a release passes corrections and normal work wherever they are.
    const positions = applyProofQueuePositions(state.orchestrationPlans, { proofsRunning: heavyRunning, reason });
    const rank = new Map(positions.map((p) => [p.stepId, p.position]));
    const byPlan = state.orchestrationPlans
      .map((plan) => ({
        plan,
        waiting: plan.steps
          .filter((s) => s.waitingForMachine && s.status === 'ready')
          .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)),
      }))
      .filter((entry) => entry.waiting.length > 0)
      .sort((a, b) => (rank.get(a.waiting[0]!.id) ?? 0) - (rank.get(b.waiting[0]!.id) ?? 0));
    for (const { plan, waiting } of byPlan) {
      try {
        await dispatchPlanSteps(this.store, plan, waiting, { email: 'herdr-monitor@kepler.local' });
      } catch {
        // Stays waiting; the next tick tries again.
      }
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.retryWaitingSteps();
      const activeSessions = this.store
        .getState()
        .herdrSessions.filter(
          (s) =>
            s.executionMode !== 'herdr_not_installed' &&
            HERDR_PANE_ID_REGEX.test(s.paneId) &&
            (s.state === 'running' || s.state === 'awaiting_input' || s.state === 'idle'),
        );
      await Promise.all(activeSessions.slice(0, 8).map((session) => this.pollSessionOnce(session)));
      this.warnStalledSteps();
      await this.warnSessionCensus();
      this.raiseWakeups();
    } finally {
      this.ticking = false;
    }
  }

  /** Starts at construction: the first count comes after one interval, not in the first tick. */
  private lastCensusAtMs = Date.now();
  private readonly unwatchedWarned = new Set<string>();

  /**
   * G-SVEGLIA: wakeups created for announced times fire once, and a running step with no pane and no run behind it
   * (delegated work nobody watches) raises one warning.
   */
  raiseWakeups(nowMs = Date.now()): void {
    const state = this.store.getState();
    let changed = false;
    for (const session of state.brainSessions) {
      for (const wake of dueWakeups(session.wakeups ?? [], nowMs)) {
        wake.firedAt = new Date(nowMs).toISOString();
        changed = true;
        this.store.addNotification({
          source: 'agent',
          severity: 'warning',
          title: `Sveglia: ${session.title}`.slice(0, 160),
          body: `${wake.note}. L'ora annunciata è arrivata: controlla lo stato del lavoro.`,
          projectId: session.projectId,
          mentionedUserIds: [],
        });
      }
    }
    for (const plan of state.orchestrationPlans) {
      for (const step of unwatchedSteps(plan.steps, state.herdrSessions)) {
        const key = `${plan.id}:${step.id}`;
        if (this.unwatchedWarned.has(key)) continue;
        this.unwatchedWarned.add(key);
        changed = true;
        this.store.addNotification({
          source: 'agent',
          severity: 'warning',
          title: `Passo senza sorveglianza: ${step.title}`.slice(0, 160),
          body: `Il passo "${step.title}" del piano ${plan.id} risulta in corso, ma non ha un pannello vivo né un'esecuzione collegata.`,
          projectId: plan.projectId,
          entityType: 'run',
          mentionedUserIds: [],
        });
      }
    }
    if (changed) this.store.save();
  }
  private readonly censusWarned = new Set<string>();

  /**
   * G-SESSIONI: every few minutes the live panes are counted at the source (Herdr), compared with Kepler's list, and
   * each difference or idle session raises one warning. A session is idle after 20 minutes without a touched file.
   */
  private async warnSessionCensus(nowMs = Date.now()): Promise<void> {
    if (nowMs - this.lastCensusAtMs < 5 * 60 * 1000) return;
    this.lastCensusAtMs = nowMs;
    const native = await listHerdrPanesAndAgents();
    if (!native.ok) return;
    const state = this.store.getState();
    const census = takeCensus({
      stored: state.herdrSessions
        .filter((s) => s.executionMode !== 'herdr_not_installed' && HERDR_PANE_ID_REGEX.test(s.paneId) && !s.machineLabel)
        .map((s) => ({ id: s.id, paneId: s.paneId, state: s.state, workingDirectory: s.workingDirectory, createdAt: s.createdAt })),
      native: native.panes.map((pane) => ({ paneId: pane.paneId })),
      nowMs,
      lastTouchMs: newestFileTouchMs,
    });
    for (const issue of census.issues) {
      const key = `${issue.kind}:${issue.paneId}`;
      if (this.censusWarned.has(key)) continue;
      this.censusWarned.add(key);
      this.store.addNotification({
        source: 'agent',
        severity: 'warning',
        title: `Sessions: ${issue.kind.replace(/_/g, ' ')}`,
        body: `${issue.message} Alive at the source: ${census.liveAtSource}; Kepler lists ${census.liveInStore}.`,
        entityType: 'run',
        entityId: issue.sessionId,
        mentionedUserIds: [],
      });
    }
    if (census.issues.length > 0) this.store.save();
  }

  /**
   * C-SVEGLIA + C-VISTA-SESSIONI: a running step with no activity for N minutes raises one visible
   * warning per activity window, recorded on the plan, the pane terminal and the session list.
   */
  private warnStalledSteps(nowMs = Date.now()): void {
    const state = this.store.getState();
    const stalled = findStalledSteps(state.orchestrationPlans, state.herdrSessions, nowMs, this.stallMinutes);
    if (stalled.length === 0) return;
    for (const { plan, step, session, idleMinutes, lastActivityAt } of stalled) {
      const ts = nowIso();
      const minutes = Math.round(idleMinutes);
      step.stallWarnedForActivityAt = lastActivityAt;
      this.store.addNotification({
        source: 'agent',
        severity: 'warning',
        title: `Passo fermo da ${minutes} minuti: ${step.title}`.slice(0, 160),
        body: `Il passo "${step.title}" del piano ${plan.id} non si muove da ${minutes} minuti (soglia ${this.stallMinutes}). ${
          session ? `Pannello ${session.paneId} (${session.cliName}), stato ${session.state}.` : 'Nessun pannello collegato.'
        }`,
        projectId: plan.projectId,
        entityType: 'run',
        entityId: session?.id,
        mentionedUserIds: [],
      });
      if (session) {
        this.store.appendHerdrTerminalLines(session, [
          {
            timestamp: ts,
            stream: 'system',
            text: `[Stall Watch] Step "${step.title}" has not moved for ${minutes}m (limit ${this.stallMinutes}m); a warning was raised.`,
          },
        ]);
        realtimeBus.publish('herdr:updated', session.id, {
          sessionId: session.id,
          state: session.state,
          stalled: true,
        });
      }
      realtimeBus.publish('brain:updated', plan.sessionId, {
        planId: plan.id,
        stalledStepId: step.id,
        idleMinutes: minutes,
      });
    }
    this.store.save();
  }

  /** Compares the panel with the chosen model; on a mismatch stops the pane and sends the step to review. True when the session changed. */
  private async verifyLaunchedModel(session: HerdrSession, lines: string[], ts: string): Promise<boolean> {
    if (!session.expectedLaunch || session.modelVerifiedAt || session.modelMismatch) return false;
    if (session.state === 'stopped' || session.state === 'completed' || session.state === 'failed') return false;
    const raw = verifyPanelIdentity(session.expectedLaunch, lines);
    const verdict = modelVerdictAfterGrace(raw, Date.parse(session.createdAt || ts), Date.now());
    if (verdict.status === 'unknown') return false;
    if (verdict.status === 'match') {
      session.modelVerifiedAt = ts;
      session.updatedAt = ts;
      this.store.appendHerdrTerminalLines(session, [{ timestamp: ts, stream: 'system', text: `[Kepler] Model check passed: ${verdict.detail}.` }]);
      return true;
    }
    session.modelMismatch = verdict.detail;
    await stopHerdrPane(session.paneId, session.machineLabel);
    session.state = 'stopped';
    session.stoppedAt = ts;
    session.updatedAt = ts;
    this.store.appendHerdrTerminalLines(session, [
      { timestamp: ts, stream: 'system', text: `[Kepler] Wrong model, pane stopped: chose ${session.expectedLaunch.model}, ${verdict.detail}.` },
    ]);
    const plan = session.planId ? this.store.getState().orchestrationPlans.find((p) => p.id === session.planId) : undefined;
    const step = plan?.steps.find((candidate) => candidate.id === session.stepId);
    if (step && step.status !== 'completed') {
      step.status = 'review_required';
      step.outputSummary = `Pane stopped: it did not start on the chosen model (${session.expectedLaunch.model}): ${verdict.detail}.`;
    }
    this.store.addNotification({
      source: 'agent',
      severity: 'critical',
      title: `Wrong model: ${session.title}`,
      body: `Chose ${session.expectedLaunch.model}; ${verdict.detail}. The pane was stopped.`,
      projectId: session.projectId,
      entityType: 'run',
      entityId: session.id,
      mentionedUserIds: [],
    });
    return true;
  }

  private async pollSession(session: HerdrSession): Promise<void> {
    const capture = await captureHerdrPaneOutput(session.paneId, session.machineLabel);
    if (!capture.ok) {
      if (capture.notInstalled) return;
      return;
    }

    const ts = nowIso();
    let changed = false;

    // 1. Compute incremental terminal deltas
    const prevTail = this.lastTailBySession.get(session.id) ?? '';
    const nextTail = capture.lines.slice(-5).join('\n');
    let deltaLines: HerdrTerminalLine[] = [];
    if (capture.lines.length > 0 && nextTail !== prevTail) {
      this.lastTailBySession.set(session.id, nextTail);
      const existingRecent = new Set(session.terminalBuffer.slice(-30).map((l) => l.text));
      const newTextLines = capture.lines.filter((line) => !existingRecent.has(redactSecrets(line)));
      if (newTextLines.length > 0) {
        deltaLines = newTextLines.slice(-60).map((text) => ({
          timestamp: ts,
          stream: 'stdout',
          text,
        }));
        this.store.appendHerdrTerminalLines(session, deltaLines);
        session.lastActivityAt = ts;
        session.updatedAt = ts;
        changed = true;

        realtimeBus.publish('herdr:pty', session.id, {
          sessionId: session.id,
          paneId: session.paneId,
          lines: deltaLines,
          state: capture.stateHint ?? session.state,
        });
      }
    }

    // 1b. G-MODELLO: the panel must show the model and agent that were chosen, not only what the launch printed.
    if (await this.verifyLaunchedModel(session, capture.lines, ts)) changed = true;

    // 2. Track real token/cost telemetry
    const telemetry = extractTelemetryFromHerdrOutput(capture.lines);
    if (telemetry) {
      const prevCost = session.costUsd ?? 0;
      const costDelta = Math.max(0, telemetry.estimatedCostUsd - prevCost);
      session.usage = telemetry;
      session.costUsd = Math.max(prevCost, telemetry.estimatedCostUsd);
      if (costDelta > 0 && session.agentId) {
        const agent = this.store.getState().agents.find((a) => a.id === session.agentId);
        if (agent) {
          agent.totalCostUsd = Number((agent.totalCostUsd + costDelta).toFixed(4));
          agent.usage.totalTokens = Math.max(agent.usage.totalTokens, telemetry.totalTokens);
          agent.usage.totalInputTokens = Math.max(agent.usage.totalInputTokens, telemetry.inputTokens);
          agent.usage.totalOutputTokens = Math.max(agent.usage.totalOutputTokens, telemetry.outputTokens);
          agent.lastActivityAt = ts;
          agent.updatedAt = ts;
        }
      }
      changed = true;
    }

    // 3. Detect native Herdr state transitions (including OSC 7501 escape sequences)
    const oscEvents = parseHerdrOsc7501Events(capture.lines.join('\n'));
    const latestOscState = oscEvents.length > 0 ? oscEvents[oscEvents.length - 1].mappedState : undefined;
    const effectiveStateHint = latestOscState ?? capture.stateHint;

    const prevState = session.state;
    if (effectiveStateHint && effectiveStateHint !== prevState) {
      session.state = effectiveStateHint;
      session.updatedAt = ts;
      changed = true;

      realtimeBus.publish('herdr:updated', session.id, {
        sessionId: session.id,
        paneId: session.paneId,
        previousState: prevState,
        state: session.state,
      });

      if (session.state === 'awaiting_input') {
        this.store.addNotification({
          source: 'agent',
          severity: 'warning',
          title: `Herdr pane blocked: ${session.title}`,
          body: `${session.cliName} (${session.paneId}) is waiting for interactive confirmation or control keys.`,
          projectId: session.projectId,
          entityType: 'run',
          entityId: session.id,
          mentionedUserIds: [],
        });
        mirrorHerdrEventToStreamTimeline(this.store, session, {
          toolName: 'herdr_pane_blocked',
          label: `Blocked: ${session.cliName} (${session.paneId})`,
          status: 'error',
          summary: 'Agent paused awaiting interactive confirmation or keystrokes.',
          contentMarkdown: `**Herdr Pane Blocked** — \`${session.cliName}\` in pane \`${session.paneId}\` is waiting for confirmation. Use the interactive keybar (\`Enter\`, \`Y\`, \`N\`, \`Esc\`, \`Ctrl+C\`) or send a follow-up prompt.`,
        });
        void dispatchOperationalAlert(this.store, {
          severity: 'warning',
          category: 'herdr_blocked',
          title: `Herdr pane blocked: ${session.title}`,
          message: `${session.cliName} (${session.paneId}) paused awaiting interactive confirmation.`,
          projectId: session.projectId,
          sessionId: session.id,
        });
      } else if (session.state === 'completed' || (prevState === 'running' && session.state === 'idle')) {
        const durationMs = Math.max(1000, Date.now() - Date.parse(session.createdAt || ts));
        void emitOtelSpan(this.store, {
          name: `herdr.session.${session.state}`,
          operation: 'agent_run',
          projectId: session.projectId,
          verticalId: session.verticalId,
          agentId: session.agentId,
          status: 'ok',
          durationMs,
          attributes: {
            'herdr.pane_id': session.paneId,
            'herdr.cli_id': session.cliId,
            'herdr.cost_usd': session.costUsd ?? 0,
            'herdr.total_tokens': session.usage?.totalTokens ?? 0,
          },
        });
        mirrorHerdrEventToStreamTimeline(this.store, session, {
          toolName: 'herdr_pane_ready',
          label: `Completed step: ${session.cliName} (${session.paneId})`,
          status: 'ok',
          summary: `Pane transitioned ${prevState} -> ${session.state}${session.costUsd ? ` ($${session.costUsd.toFixed(4)})` : ''}.`,
          contentMarkdown: `**Herdr Pane Update** — \`${session.cliName}\` (\`${session.paneId}\`) finished its turn (\`${session.state}\`).`,
        });

        // Auto-advance linked Brain DAG step & record auto-learned memory lesson
        if (session.state === 'completed') {
          await this.advanceLinkedPlanStepAndAutoLearn(session, ts);
        }
      }
    }

    // 4. Enforce budget cap & idle timeout kill-switch
    const killCheck = evaluateHerdrKillSwitch(session);
    if (killCheck.shouldStop && killCheck.reason) {
      await stopHerdrPane(session.paneId, session.machineLabel);
      session.state = 'stopped';
      session.stoppedAt = ts;
      session.updatedAt = ts;
      this.store.appendHerdrTerminalLines(session, [
        {
          timestamp: ts,
          stream: 'system',
          text: `[Herdr Governance Kill-Switch] Auto-stopped pane ${session.paneId}: ${killCheck.reason}`,
        },
      ]);
      this.store.addNotification({
        source: 'agent',
        severity: 'critical',
        title: `Herdr Kill-Switch triggered: ${session.title}`,
        body: killCheck.reason,
        projectId: session.projectId,
        entityType: 'run',
        entityId: session.id,
        mentionedUserIds: [],
      });
      void dispatchOperationalAlert(this.store, {
        severity: 'critical',
        category: 'herdr_kill_switch',
        title: `Herdr Kill-Switch: ${session.title}`,
        message: killCheck.reason,
        projectId: session.projectId,
        sessionId: session.id,
      });
      void emitOtelSpan(this.store, {
        name: 'herdr.session.kill_switch',
        operation: 'agent_run',
        projectId: session.projectId,
        verticalId: session.verticalId,
        agentId: session.agentId,
        status: 'error',
        durationMs: Math.max(1000, Date.now() - Date.parse(session.createdAt || ts)),
        errorMessage: killCheck.reason,
        attributes: {
          'herdr.pane_id': session.paneId,
          'herdr.cli_id': session.cliId,
          'herdr.cost_usd': session.costUsd ?? 0,
        },
      });
      mirrorHerdrEventToStreamTimeline(this.store, session, {
        toolName: 'herdr_kill_switch',
        label: `Kill-Switch: ${session.paneId}`,
        status: 'error',
        summary: killCheck.reason,
        contentMarkdown: `**Governance Kill-Switch** stopped pane \`${session.paneId}\`: ${killCheck.reason}.`,
      });
      this.store.appendAudit({
        actorUserId: 'system',
        actorEmail: 'herdr-monitor@kepler.local',
        actorRole: 'system',
        action: 'herdr:kill_switch',
        resourceType: 'herdr_session',
        resourceId: session.id,
        outcome: 'success',
        details: `Auto-stopped pane ${session.paneId}: ${killCheck.reason}`,
      });
      realtimeBus.publish('herdr:updated', session.id, {
        sessionId: session.id,
        paneId: session.paneId,
        state: 'stopped',
        reason: killCheck.reason,
      });
      return;
    }

    if (changed) {
      this.store.save();
    }
  }

  private async advanceLinkedPlanStepAndAutoLearn(session: HerdrSession, ts: string): Promise<void> {
    const state = this.store.getState();
    const evidence = extractStructuredEvidenceFromTerminal(session.terminalBuffer);

    // Auto-learning loop: record structured Brain lesson on errors or verified test completions
    if (evidence.errorsDetected.length > 0 || evidence.testsMentioned) {
      const hasErrors = evidence.errorsDetected.length > 0;
      state.memoryEntries.unshift({
        id: `mem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        scope: session.projectId ? 'project' : 'organization',
        projectId: session.projectId,
        verticalId: session.verticalId,
        type: 'lesson_learned',
        title: `${hasErrors ? 'Failure Lesson' : 'Verified Run'}: ${session.title}`.slice(0, 120),
        content: hasErrors
          ? `Herdr agent ${session.cliName} encountered ${evidence.errorsDetected.length} error(s): ${evidence.errorsDetected.slice(0, 2).join(' | ')}. Files touched: ${evidence.detectedFiles.slice(0, 5).join(', ') || 'none'}.`
          : `Herdr agent ${session.cliName} completed with tests mentioned. Files touched: ${evidence.detectedFiles.slice(0, 6).join(', ') || 'none'}. ${evidence.summary}`,
        confidence: hasErrors ? 0.88 : 0.9,
        source: `herdr:${session.id}`,
        author: 'herdr-monitor@kepler.local',
        version: 1,
        status: 'active',
        evidenceRefs: evidence.detectedFiles.slice(0, 8),
        createdAt: ts,
        updatedAt: ts,
      });
    }

    // Advance linked Brain OrchestrationPlan DAG step and mark downstream dependent steps ready
    if (!session.planId || !session.stepId) return;
    const plan = state.orchestrationPlans.find((p) => p.id === session.planId);
    if (!plan) return;
    const step = plan.steps.find((s) => s.id === session.stepId);
    if (!step || step.status === 'completed') return;

    // Words like "failed" in the terminal (a broken user hook, a quoted log line) prove nothing either way.
    // With a mission worktree the commit decides; without one the old text heuristic still applies.
    const hasWorktree = Boolean(session.baseCommitSha && session.branchName);
    const committed = hasWorktree && hasCommitsSince(session.workingDirectory, session.baseCommitSha ?? '');
    const errorsInText = evidence.errorsDetected.length;
    // A vertical that proves on soliso closes only with a commit and a green proof on that exact commit.
    const headSha = committed && session.remoteProofLabel ? headCommitSha(session.workingDirectory) : undefined;
    // G-PRONTO-FILE: a committed branch is ready only with the tests of the files it touches seen green, and a new
    // route with its tool and its roles row. The proof log of the exact commit counts as one of the sources.
    const proofLabel = session.remoteProofLabel;
    const readiness =
      committed && hasWorktree
        ? assessReadiness({
            workingDirectory: session.workingDirectory,
            baseCommitSha: session.baseCommitSha ?? '',
            terminalText: session.terminalBuffer.map((line) => line.text).join('\n'),
            proofLogPath: proofLabel && headSha ? readRemoteProofOutcome(proofLabel, headSha).logPath : undefined,
          })
        : undefined;
    const resolved = resolveWorktreeStep({ committed, errorsInText, proofLabel, headSha, readiness, baseCommitSha: session.baseCommitSha });
    const proof = resolved.proof;
    if (hasWorktree) {
      step.status = resolved.status;
    } else {
      step.status = errorsInText > 0 ? 'failed' : 'completed';
    }
    step.completedAt = step.status === 'completed' ? ts : undefined;
    step.stallWarnedForActivityAt = undefined;
    step.outputSummary = resolved.baseComparison?.baseRan && proof?.state === 'red'
      ? `Herdr ${session.cliName} (${session.paneId}) committed; the proof is red, compared with the base: ${resolved.baseComparison.summary}. ${resolved.baseComparison.introduced.length === 0 ? 'Nothing is charged to this branch: review the environment.' : ''}`.trim()
      : resolved.notReady
      ? `Herdr ${session.cliName} (${session.paneId}) committed, but the step is not done: ${resolved.notReady}.`
      : proof && step.status !== 'completed'
      ? `Herdr ${session.cliName} (${session.paneId}) committed, but the step is not done: ${proof.summary}`
      : proof
        ? `Herdr ${session.cliName} (${session.paneId}) finished with a commit and ${proof.summary}`
        : step.status === 'review_required'
        ? `Herdr ${session.cliName} (${session.paneId}) finished but the worktree has no commit since ${session.baseCommitSha?.slice(0, 12)}: review before the step counts as done.`
        : `Herdr ${session.cliName} (${session.paneId}) finished${committed ? ' with a commit in the worktree' : ''}: ${evidence.summary}`;

    this.cleanupStepArtifacts(session);

    if (step.status === 'completed') {
      const completedIds = new Set(plan.steps.filter((s) => s.status === 'completed').map((s) => s.id));
      const nowReady: OrchestrationStep[] = [];
      for (const candidate of plan.steps) {
        if (candidate.status === 'pending' && candidate.dependsOnStepIds.every((depId) => completedIds.has(depId))) {
          candidate.status = 'ready';
          nowReady.push(candidate);
        }
      }
      if (plan.steps.every((s) => s.status === 'completed')) {
        plan.stage = 'review';
      }
      if (nowReady.length > 0) {
        try {
          await dispatchPlanSteps(this.store, plan, nowReady, { email: 'herdr-monitor@kepler.local' }, session.machineLabel);
        } catch (error) {
          for (const candidate of nowReady) {
            if (candidate.status === 'ready') {
              candidate.outputSummary = redactSecrets(
                `Ready, but the automatic start failed: ${error instanceof Error ? error.message : 'unknown error'}.`,
              );
            }
          }
        }
      }
    }
    plan.updatedAt = ts;
    realtimeBus.publish('brain:updated', plan.sessionId, {
      planId: plan.id,
      completedStepId: step.id,
      stepStatus: step.status,
    });
  }

  /**
   * End-of-step cleanup (roadmap Fase 1, punto 5). The pane is gone, so its per-session MCP and guard
   * folders go at once; a step closed with a commit also releases its mission worktree. The commit
   * stays on its branch, and a worktree with uncommitted files is kept for review.
   */
  private cleanupStepArtifacts(session: HerdrSession): void {
    try {
      removeProtectedMcpConfig(session.id);
    } catch {
      /* The folder was never written or is already gone. */
    }
    try {
      removeProtectedGuardConfig(session.id);
    } catch {
      /* Same. */
    }
    if (!session.baseCommitSha || !session.branchName) return;
    const result = cleanupMissionWorktree(session.workingDirectory);
    if (result.removed) session.worktreeClosedAt = nowIso();
    this.store.appendHerdrTerminalLines(session, [
      { timestamp: nowIso(), stream: 'system', text: `[Cleanup] ${result.detail}` },
    ]);
    this.store.save();
  }
}
