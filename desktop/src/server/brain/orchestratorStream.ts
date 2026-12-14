import { randomUUID } from 'node:crypto';
import type { Response as ExpressResponse } from 'express';
import type { BrainArtifact, BrainTurnMetrics, RichBrainTurn } from '../sqliteStore';
import {
  controlPlaneConfig,
  getDesktopToken,
  resetControlPlaneTokenCache,
  type ControlPlaneConfig,
} from '../controlPlane';
import { controlPlaneClient } from '../controlPlaneClient';
import type { CommandCenterStore } from '../store';
import type { BrainStreamRequestInput } from './llmStream';
import { ensureControlPlaneProject, type PlanRunInput } from './runPlan';

/**
 * The Orchestrator turn, owned by the Rust control plane.
 *
 * The desktop does not ask a model itself here: it forwards the owner's message to
 * `POST /api/v1/agents/{id}/messages` and translates the control plane's SSE (`token`, `plan`,
 * `dispatch`, `done`, `error`) into the frames the renderer already understands (`turn_start`,
 * `delta`, `artifact`, `done`, `error`). The thread is written in Postgres by the control plane and
 * mirrored in the local SQLite so the sidebar and a reopened window still show it.
 *
 * No configuration means no control plane: the caller keeps the local BFF path. A configured but
 * unreachable control plane is reported as an error, never papered over with a local answer.
 */

function sendSse(res: ExpressResponse, event: string, payload: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function openStream(res: ExpressResponse): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

interface ControlFrame {
  event: string;
  data: string;
}

/** Splits an SSE byte stream into frames, keeping the last partial line between chunks. */
export function frameReader() {
  let buffer = '';
  return (chunk: string): ControlFrame[] => {
    buffer += chunk;
    const frames: ControlFrame[] = [];
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) break;
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length > 0) frames.push({ event, data: data.join('\n') });
    }
    return frames;
  };
}

interface PlannedOrder {
  index?: number;
  valid?: boolean;
  goal?: string;
  text?: string;
  files?: string[];
  violations?: Array<{ code?: string; message?: string }>;
}

function planArtifact(payload: Record<string, unknown>): BrainArtifact {
  const orders = Array.isArray(payload.orders) ? (payload.orders as PlannedOrder[]) : [];
  const valid = payload.valid === true;
  const refused = orders.flatMap((order) =>
    (order.violations ?? []).map((violation) => violation.message ?? violation.code ?? 'rule broken'),
  );
  return {
    id: `art-${randomUUID().slice(0, 8)}`,
    kind: 'plan',
    ...(valid ? { orders: orders.map((order) => order.text ?? '').filter(Boolean) } : {}),
    title: orders.length === 1 ? 'Plan · 1 order' : `Plan · ${orders.length} orders`,
    summary: valid
      ? `Every order respects the dispatcher rules.${payload.dispatched ? ' Dispatch started.' : ' Nothing runs until you launch it.'}`
      : `Rejected: ${refused.slice(0, 4).join('; ') || 'an order is not valid'}`,
    steps: orders.map((order, index) => ({
      id: `step-${index + 1}`,
      title: order.goal?.trim() || order.text?.slice(0, 120) || `Order ${index + 1}`,
      comment: order.files?.length ? order.files.join(', ') : undefined,
      status: order.valid ? 'approved' : 'pending',
    })),
  };
}

/** The control plane refuses a longer message. */
const MAX_MESSAGE_CHARS = 32_000;
const TEXT_TYPES = /^(text\/|application\/(json|javascript|typescript|xml|x-yaml|toml))/;
const TEXT_NAMES = /\.(c|cpp|css|csv|go|h|html|java|js|json|jsx|md|py|rb|rs|sh|sql|svg|toml|ts|tsx|txt|xml|yaml|yml)$/i;

/** The message the model reads: what was typed, then the attached files it can read. */
export function withAttachedFiles(prompt: string, attachments: BrainStreamRequestInput['attachments'] = []): string {
  let message = prompt;
  for (const file of attachments) {
    const readable = TEXT_TYPES.test(file.mimeType) || TEXT_NAMES.test(file.name);
    const block = readable
      ? `\n\nAttached file ${file.name}:\n~~~~\n${Buffer.from(file.dataBase64, 'base64').toString('utf8')}\n~~~~`
      : `\n\nAttached file ${file.name}: not text, so you cannot read it. Say so if it matters.`;
    const room = MAX_MESSAGE_CHARS - message.length;
    if (room <= 0) break;
    message += block.length > room ? `${block.slice(0, Math.max(0, room - 20))}\n[cut here]` : block;
  }
  return message;
}

/**
 * Streams one Orchestrator turn. Returns `false` when no control plane is configured, so the
 * caller falls back to the local BFF; returns `true` once it has taken over the response.
 */
export async function streamOrchestratorTurn(
  store: CommandCenterStore,
  res: ExpressResponse,
  input: BrainStreamRequestInput,
  actorEmail: string,
): Promise<boolean> {
  const config = controlPlaneConfig();
  if (!config) return false;

  openStream(res);

  const userTurnId = `turn-${randomUUID().slice(0, 10)}`;
  const assistantTurnId = `turn-${randomUUID().slice(0, 10)}`;
  const startedAt = Date.now();
  const now = new Date().toISOString();
  const projectId = input.projectId;

  // Resolve the project name from the store (desktop project id is not a control plane UUID)
  const state = store.getState();
  const project = state.projects.find((p) => p.id === projectId);
  const projectName = project?.name;
  // Resolve rootPath from repositories linked to the project
  const rootPath = state.repositories.find((r) => r.projectId === projectId && r.localPath)?.localPath;

  // The control plane keeps one thread per project, so it needs its own project id, not ours.
  // A run is what lets it start workers on its own: only an explicit "execute" turn gets one.
  // In plan mode the owner launches the plan from its card.
  let controlPlaneProjectId: string | undefined;
  let runId: string | undefined;
  let setupError: string | undefined;
  if (projectName) {
    try {
      controlPlaneProjectId = await ensureControlPlaneProject(config, projectName, rootPath);
      if (input.mode === 'execute' && rootPath) {
        runId = (await controlPlaneClient.createRun(controlPlaneProjectId, input.prompt)).id;
      }
    } catch (err) {
      // Going on without the project would answer with another thread's memory: stop and say so.
      setupError = `The project could not be prepared: ${err instanceof Error ? err.message : 'control plane unreachable'}`;
    }
  }

  store.sqlite.saveBrainTurn({
    id: userTurnId,
    sessionId: input.sessionId,
    projectId,
    role: 'user',
    content: input.prompt,
    toolCalls: [],
    artifacts: [],
    attachments: (input.attachments ?? []).map((a) => ({
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
    })),
    createdAt: now,
  });
  sendSse(res, 'turn_start', { userTurnId, assistantTurnId, sessionId: input.sessionId });

  const finish = (content: string, model: string | undefined, artifacts: BrainArtifact[]): RichBrainTurn => {
    const metrics: BrainTurnMetrics = {
      durationMs: Math.max(1, Date.now() - startedAt),
      provider: 'control-plane',
    };
    const turn: RichBrainTurn = {
      id: assistantTurnId,
      sessionId: input.sessionId,
      projectId,
      role: 'assistant',
      content,
      toolCalls: [],
      artifacts,
      model,
      metrics,
      createdAt: new Date().toISOString(),
    };
    store.sqlite.saveBrainTurn(turn);

    const state = store.getState();
    let session = state.brainSessions.find((s) => s.id === input.sessionId);
    if (!session) {
      session = {
        id: input.sessionId,
        projectId,
        title: input.prompt.slice(0, 72),
        createdByUserId: actorEmail,
        createdByName: actorEmail,
        status: 'active' as const,
        messages: [],
        createdAt: now,
        updatedAt: turn.createdAt,
      };
      state.brainSessions.unshift(session);
    }
    session.updatedAt = turn.createdAt;
    session.messages.push(
      { id: userTurnId, role: 'user', authorName: actorEmail, content: input.prompt, createdAt: now },
      {
        id: assistantTurnId,
        role: 'brain',
        authorName: model ? `Orchestrator (${model})` : 'Orchestrator',
        content: turn.content,
        createdAt: turn.createdAt,
      },
    );
    store.save();
    return turn;
  };

  let answer = '';
  const artifacts: BrainArtifact[] = [];
  let model: string | undefined;

  if (setupError) {
    finish(setupError, undefined, []);
    sendSse(res, 'error', { error: setupError });
    res.end();
    return true;
  }

  try {
    const agentId = await controlPlaneClient.getOrchestratorId();

    // Send message and get SSE stream
    const response = await controlPlaneClient.sendMessageStream(
      agentId,
      withAttachedFiles(input.prompt, input.attachments),
      controlPlaneProjectId,
      runId,
      { conversationId: input.sessionId, model: input.modelId, effort: input.effort, asAgent: input.agentId },
    );

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      let message = detail;
      try {
        message = (JSON.parse(detail) as { error?: string }).error ?? detail;
      } catch {
        // Keep the raw text.
      }
      const text = message || `The Orchestrator answered HTTP ${response.status}`;
      finish(text, undefined, []);
      sendSse(res, 'error', { error: text });
      res.end();
      return true;
    }

    const read = frameReader();
    const decoder = new TextDecoder();
    let failed = false;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      for (const frame of read(decoder.decode(chunk, { stream: true }))) {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (frame.event === 'token' && typeof payload.text === 'string') {
          answer += payload.text;
          sendSse(res, 'delta', { text: payload.text });
        } else if (frame.event === 'plan') {
          const artifact = planArtifact(payload);
          artifacts.push(artifact);
          sendSse(res, 'artifact', artifact);

        } else if (frame.event === 'dispatch') {
          const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
          // The plan's card must say it started, or its button would start the same work twice.
          const started = artifacts.find((artifact) => artifact.kind === 'plan' && artifact.orders?.length);
          if (started) {
            started.tasks = tasks.map((task: Record<string, unknown>) => ({ taskId: String(task.task_id ?? task.id), title: String(task.title ?? '') }));
            // The run id is what the thread follows once the turn is over.
            const dispatchedRun = typeof payload.run_id === 'string' ? payload.run_id : runId;
            if (dispatchedRun) started.runId = dispatchedRun;
            sendSse(res, 'artifact', started);
          }
          // Emit a structured dispatch event instead of a delta line
          sendSse(res, 'dispatch', {
            turn_id: assistantTurnId,
            run_id: runId,
            tasks: tasks.map((task: Record<string, unknown>) => ({
              taskId: task.task_id ?? task.id,
              title: task.title,
              agent: task.agent,
            })),
          });
        } else if (frame.event === 'done') {
          if (typeof payload.model === 'string') model = payload.model;
        } else if (frame.event === 'error') {
          const message = typeof payload.message === 'string' ? payload.message : 'The turn failed';
          failed = true;
          finish(answer.trim() ? answer : message, model, artifacts);
          sendSse(res, 'error', { error: message });
        }
      }
    }

    if (!failed) {
      const content = answer.trim();
      if (!content) {
        const message = 'The Orchestrator ended the turn without any text.';
        finish(message, model, artifacts);
        sendSse(res, 'error', { error: message });
      } else {
        const turn = finish(content, model, artifacts);
        sendSse(res, 'done', { turn, metrics: turn.metrics });
      }
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The control plane could not be reached';
    finish(answer.trim() ? answer : `Orchestrator unreachable: ${message}`, model, artifacts);
    sendSse(res, 'error', { error: message });
  }

  res.end();
  return true;
}
