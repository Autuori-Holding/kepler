/** Routines over HTTP, plus the clock and the card events that start them. */
import { randomUUID } from 'node:crypto';
import express, { type Router } from 'express';
import type { Task } from '../../shared/commandCenter';
import type { Routine } from '../../shared/routines';
import type { BrainRouterHelpers, AuthedBrainRequest } from '../brain/router';
import { frameReader } from '../brain/orchestratorStream';
import { ensureControlPlaneProject, ensureControlPlaneRun } from '../brain/runPlan';
import { controlPlaneConfig } from '../controlPlane';
import { controlPlaneClient } from '../controlPlaneClient';
import { realtimeBus } from '../realtimeBus';
import { paramStr, str } from '../routerHelpers';
import type { CommandCenterStore } from '../store';
import { launchPlan, runRoutine, type Plan, type RoutineDeps } from './runner';
import { awayReport, isDue, parseTrigger } from './schedule';

async function askOrchestrator(projectName: string, rootPath: string, prompt: string): Promise<Plan> {
  const config = controlPlaneConfig();
  if (!config) throw new Error('The control plane is not configured.');
  const projectId = await ensureControlPlaneProject(config, projectName, rootPath);
  const agentId = await controlPlaneClient.getOrchestratorId();
  const response = await controlPlaneClient.sendMessageStream(agentId, prompt, projectId);
  const body = await response.text();
  if (!response.ok) throw new Error(`The Orchestrator answered HTTP ${response.status}: ${body.slice(0, 200)}`);
  const read = frameReader();
  const plan: Plan = { text: '', orders: [], rejected: [] };
  const seen: string[] = [];
  for (const frame of read(body)) {
    seen.push(frame.event);
    const payload = JSON.parse(frame.data) as Record<string, unknown>;
    if (frame.event === 'token') plan.text += String(payload.text ?? '');
    if (frame.event === 'error') throw new Error(String(payload.message ?? payload.error ?? 'The model failed.'));
    if (frame.event === 'plan' && Array.isArray(payload.orders)) {
      const orders = payload.orders as Array<{ text?: string; violations?: Array<{ message?: string }> }>;
      if (payload.valid === true) plan.orders = orders.map((o) => o.text ?? '').filter(Boolean);
      else plan.rejected = orders.flatMap((o) => (o.violations ?? []).map((v) => v.message ?? '').filter(Boolean));
    }
  }
  if (plan.orders.length === 0 && !plan.text.trim()) {
    throw new Error(`The Orchestrator ended the turn without any text (events: ${seen.join(', ') || 'none'}).`);
  }
  return plan;
}

export const controlPlaneRoutineDeps: RoutineDeps = {
  ask: askOrchestrator,
  async launch(projectName, rootPath, goal, orders) {
    const config = controlPlaneConfig();
    if (!config) throw new Error('The control plane is not configured.');
    const runId = await ensureControlPlaneRun(config, projectName, rootPath, goal);
    const dispatched = await controlPlaneClient.dispatchOrders(runId, orders);
    return { runId, tasks: dispatched.tasks.map((t) => ({ taskId: t.task_id, title: t.title, agent: t.agent })) };
  },
  changed: () => {
    realtimeBus.publish('task:updated', 'routines');
  },
};

/** Cards the workers just moved start the routines that wait for them. */
export function onCardsMoved(store: CommandCenterStore, cards: readonly Task[], deps: RoutineDeps = controlPlaneRoutineDeps): void {
  for (const card of cards) {
    // A routine's own work never starts a routine: that loop would not end.
    if (card.routineId) continue;
    const kind = card.status === 'blocked' ? 'card_failed' : card.status === 'in_review' ? 'card_ready' : null;
    if (!kind) continue;
    const context = `Card ${card.key}: ${card.title}\n${card.blockedReason ?? card.events.slice(-1)[0]?.summary ?? ''}`;
    for (const routine of store.getState().routines) {
      if (!routine.paused && routine.projectId === card.projectId && routine.trigger.kind === kind) {
        void runRoutine(store, deps, routine.id, `${kind === 'card_failed' ? 'failed' : 'ready'}: ${card.key}`, context);
      }
    }
  }
}

export function createRoutineRouter(store: CommandCenterStore, helpers: BrainRouterHelpers): Router {
  const router = express.Router();
  const { requirePerm, canAccessProjectId } = helpers;
  const deps = controlPlaneRoutineDeps;

  const visible = (req: AuthedBrainRequest): Routine[] =>
    store.getState().routines.filter((r) => canAccessProjectId(req.autcirUser!, r.projectId));
  const owned = (req: AuthedBrainRequest): Routine | undefined =>
    visible(req).find((r) => r.id === paramStr(req.params.id));

  router.get('/routines', requirePerm('read', 'workflow'), (req: AuthedBrainRequest, res) => {
    res.json({ routines: visible(req) });
  });

  router.get('/routines/away', requirePerm('read', 'workflow'), (req: AuthedBrainRequest, res) => {
    const tasks = store.getState().tasks.filter((t) => canAccessProjectId(req.autcirUser!, t.projectId));
    const since = str(req.query.since, 40) || new Date(Date.now() - 12 * 60 * 60_000).toISOString();
    res.json(awayReport(visible(req), tasks, since));
  });

  router.post('/routines', requirePerm('runs:manage', 'workflow'), (req: AuthedBrainRequest, res) => {
    const user = req.autcirUser!;
    const projectId = str(req.body?.projectId, 64);
    const name = str(req.body?.name, 80);
    const prompt = str(req.body?.prompt, 4000);
    const trigger = parseTrigger(req.body?.trigger);
    if (!store.getState().projects.some((p) => p.id === projectId) || !canAccessProjectId(user, projectId)) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!name || !prompt || !trigger) {
      res.status(400).json({ error: 'A routine needs a name, a task and a valid trigger (every 15 minutes at least).' });
      return;
    }
    const max = Number(req.body?.maxLaunchesPerDay);
    const routine: Routine = {
      id: `rt-${randomUUID().slice(0, 8)}`,
      projectId,
      name,
      prompt,
      trigger,
      autoLaunch: req.body?.autoLaunch === true,
      maxLaunchesPerDay: Number.isInteger(max) && max >= 1 && max <= 20 ? max : 3,
      paused: false,
      createdBy: user.id,
      createdAt: new Date().toISOString(),
      history: [],
    };
    store.getState().routines.unshift(routine);
    store.save();
    res.status(201).json({ routine });
  });

  router.patch('/routines/:id', requirePerm('runs:manage', 'workflow'), (req: AuthedBrainRequest, res) => {
    const routine = owned(req);
    if (!routine) {
      res.status(404).json({ error: 'Routine not found' });
      return;
    }
    if (typeof req.body?.paused === 'boolean') routine.paused = req.body.paused;
    if (typeof req.body?.autoLaunch === 'boolean') routine.autoLaunch = req.body.autoLaunch;
    store.save();
    res.json({ routine });
  });

  router.delete('/routines/:id', requirePerm('runs:manage', 'workflow'), (req: AuthedBrainRequest, res) => {
    const routine = owned(req);
    if (!routine) {
      res.status(404).json({ error: 'Routine not found' });
      return;
    }
    const state = store.getState();
    state.routines = state.routines.filter((r) => r.id !== routine.id);
    store.save();
    res.json({ ok: true });
  });

  router.post('/routines/:id/run', requirePerm('runs:manage', 'workflow'), (req: AuthedBrainRequest, res) => {
    const routine = owned(req);
    if (!routine) {
      res.status(404).json({ error: 'Routine not found' });
      return;
    }
    // The model can take a minute: answer now, the history shows the outcome.
    void runRoutine(store, deps, routine.id, 'by hand');
    res.status(202).json({ started: true });
  });

  router.post('/routines/:id/runs/:runId/launch', requirePerm('runs:manage', 'workflow'), async (req: AuthedBrainRequest, res) => {
    const routine = owned(req);
    const run = routine?.history.find((r) => r.id === paramStr(req.params.runId));
    if (!routine || !run?.orders?.length) {
      res.status(404).json({ error: 'No plan is waiting here.' });
      return;
    }
    const orders = run.orders;
    delete run.orders;
    try {
      const cards = await launchPlan(store, deps, routine, orders);
      run.outcome = 'launched';
      run.detail = `${cards.length} worker(s) started by you.`;
      run.cardKeys = cards.map((c) => c.key);
      store.save();
      deps.changed();
      res.status(202).json({ run });
    } catch (error) {
      run.orders = orders;
      res.status(502).json({ error: error instanceof Error ? error.message : 'Launch failed' });
    }
  });

  // One clock for every routine. `unref` lets the process exit.
  setInterval(() => {
    const now = new Date();
    for (const routine of store.getState().routines) {
      if (isDue(routine, now)) void runRoutine(store, deps, routine.id, 'on schedule');
    }
  }, 30_000).unref();

  return router;
}
