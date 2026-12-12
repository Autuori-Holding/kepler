import { randomUUID } from 'node:crypto';
import type { Response as ExpressResponse } from 'express';
import type { BrainArtifact, BrainTurnMetrics, RichBrainTurn } from '../sqliteStore';
import {
  controlPlaneConfig,
  getDesktopToken,
  resetControlPlaneTokenCache,
  type ControlPlaneConfig,
} from '../controlPlane';
import type { CommandCenterStore } from '../store';
import type { BrainStreamRequestInput } from './llmStream';

/**
 * The Orchestrator turn, owned by the Rust control plane.
 *
 * The desktop does not ask a model itself here: it forwards the owner's message to
 * `POST /api/v1/agents/{id}/messages` and translates the control plane's SSE (`token`, `plan`,
 * `done`, `error`) into the frames the renderer already understands (`turn_start`, `delta`,
 * `artifact`, `done`, `error`). The thread is written in Postgres by the control plane and
 * mirrored in the local SQLite so the sidebar and a reopened window still show it.
 *
 * No configuration means no control plane: the caller keeps the local BFF path. A configured but
 * unreachable control plane is reported as an error, never papered over with a local answer.
 */

const SESSION_PATH = '/api/v1/agents/orchestrator';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONNECT_TIMEOUT_MS = 10_000;

let cachedOrchestratorId: string | null = null;

/** Test seam: forget the Orchestrator id and ask the control plane again. */
export function resetOrchestratorCache(): void {
  cachedOrchestratorId = null;
}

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

/**
 * Runs one control-plane request, opening a fresh desktop session once if the token expired.
 * Only the lone calls get a deadline: a streamed answer can take minutes and its body must not be
 * cancelled by a connect timeout.
 */
export async function callControlPlane(
  config: ControlPlaneConfig,
  path: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<globalThis.Response> {
  const attempt = async (token: string): Promise<globalThis.Response> =>
    fetch(`${config.url}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });

  let token = await getDesktopToken();
  if (!token) throw new Error('control plane not configured');
  let response = await attempt(token);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    resetControlPlaneTokenCache();
    token = await getDesktopToken();
    if (!token) throw new Error('control plane not configured');
    response = await attempt(token);
  }
  return response;
}

async function orchestratorId(config: ControlPlaneConfig): Promise<string> {
  if (cachedOrchestratorId) return cachedOrchestratorId;
  const response = await callControlPlane(config, SESSION_PATH, { method: 'GET' }, CONNECT_TIMEOUT_MS);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`the control plane did not return the Orchestrator (HTTP ${response.status})`);
  }
  const body = (await response.json()) as { id?: unknown };
  if (typeof body.id !== 'string' || !UUID.test(body.id)) {
    throw new Error('the control plane returned an Orchestrator without an id');
  }
  cachedOrchestratorId = body.id;
  return body.id;
}

interface ControlFrame {
  event: string;
  data: string;
}

/** Splits an SSE byte stream into frames, keeping the last partial line between chunks. */
function frameReader() {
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
    title: orders.length === 1 ? 'Piano · 1 ordine' : `Piano · ${orders.length} ordini`,
    summary: valid
      ? `Ogni ordine rispetta le regole del dispatcher.${payload.dispatched ? ' Dispatch avviato.' : ' Premi «Lancia gli operai» per eseguirlo.'}`
      : `Rifiutato: ${refused.slice(0, 4).join('; ') || 'un ordine non è valido'}`,
    steps: orders.map((order, index) => ({
      id: `step-${index + 1}`,
      title: order.goal?.trim() || order.text?.slice(0, 120) || `Ordine ${index + 1}`,
      comment: order.files?.length ? order.files.join(', ') : undefined,
      status: order.valid ? 'approved' : 'pending',
    })),
  };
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

  try {
    const agentId = await orchestratorId(config);
    // The control plane knows its own projects by UUID; a local SQLite id is not one.
    const body = JSON.stringify({
      content: input.prompt,
      ...(projectId && UUID.test(projectId) ? { project_id: projectId } : {}),
    });
    const response = await callControlPlane(config, `/api/v1/agents/${agentId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      let message = detail;
      try {
        message = (JSON.parse(detail) as { error?: string }).error ?? detail;
      } catch {
        // Keep the raw text.
      }
      const text = message || `The Orchestrator answered HTTP ${response.status}`;
      // The user turn is already written: report the failure instead of inventing an answer.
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
          const count = Array.isArray(payload.tasks) ? payload.tasks.length : 0;
          sendSse(res, 'delta', {
            text: `\n\nDispatch: ${count} ${count === 1 ? 'task' : 'tasks'} avviati sul run.\n`,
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
    finish(answer.trim() ? answer : `Orchestrator non raggiungibile: ${message}`, model, artifacts);
    sendSse(res, 'error', { error: message });
  }

  res.end();
  return true;
}
