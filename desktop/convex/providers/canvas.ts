// The MCP agent the deployment's overlay names (convex/overlay.ts `agent`), kept on its connection row (provider CANVAS): a public
// OAuth client (PKCE, no secret) and the chat tools on its MCP endpoint. Each canvas chat turn becomes one inbox item,
// keyed by its turn, that moves from Working to Ready, Question or Failed. Items hold text and file ids only; the apps ask for
// short-lived signed media URLs when they show an output.
import { ConvexError } from 'convex/values';
import { convexOverlay, type AgentOverlay } from '../overlay';
import { compact, expiresAt, ProviderError, redirectUri, request, requireCredentials, type Connected, type InboxInput, type Tokens } from './shared';
import type { SendOutcome } from '../../src/shared/agentAdapter';
import { call as mcpCall, UNSURE, type McpAgent, type McpAgentConfig, type ToolCall } from '../adapters/mcpClient';
import { CANVAS, CANVAS_NAME } from '../../src/shared/canvasAgent';

/** The overlay's agent; a deployment without one has nothing to sign in to. */
export function overlayAgent(): AgentOverlay {
  const a = convexOverlay.agent?.();
  if (!a) throw new ConvexError('This deployment has no agent to connect');
  return a;
}
/** Where the agent opens on the web, for the apps' links; absent without one, or when its config can't be read. */
export function agentWeb(): string | undefined {
  try {
    return convexOverlay.agent?.().web;
  } catch {
    return undefined;
  }
}
const SCOPE = 'openid email offline_access mcp:tools';

export interface CanvasOutput { fileId: string; kind: 'image' | 'video' | 'audio'; name: string; bytes?: number; width?: number; height?: number; durationSeconds?: number }
/** Kinds Kepler stores and plays. Anything else is dropped so one new kind never fails the event. */
export const OUTPUT_KINDS = new Set(['image', 'video', 'audio']);
/** A file you attached to a turn, from that turn's `user` event; it is signed with its own event's id, not the turn's. */
export interface CanvasAttachment { eventId: string; fileId: string; kind: CanvasOutput['kind']; name: string; mimeType?: string }
/** A turn keeps at most this many of your files (the agent allows 10 per event and 50 events per turn). */
export const ATTACHMENTS_MAX = 20;
export interface CanvasQuestion { itemId: string; turnId?: string; questions: { id: string; header?: string; question: string; options?: { label: string; description?: string }[]; isSecret?: boolean; isOther?: boolean }[] }
export interface CanvasEvent {
  eventId: string;
  cursor: string;
  sessionId?: string;
  canvasId: string;
  canvasTitle?: string;
  chatId: string;
  turnId: string;
  /** `user` carries only the files you attached to the turn; a kind Kepler doesn't know is skipped. */
  kind: TurnKind | 'user' | (string & {});
  replyText?: string | null;
  question?: CanvasQuestion | null;
  outputs?: CanvasOutput[];
  attachments?: { id: string; kind: string; mimeType?: string; name: string }[];
  /** A `user` event the agent accepted while a turn was running: its turnId is its requestId, and it runs as the chat's next turn. */
  queued?: boolean;
  requestId?: string | null;
  createdAt: string | number;
  answeredAt?: string | number | null;
}
/** `sessionsOffUntil`: the agent refused its sessions tool, so sync doesn't ask again until then (integrations.ts). */
export interface CanvasMeta { cursor?: string; email?: string; name?: string; sessionsOffUntil?: number }
export interface CanvasItem extends InboxInput { [CANVAS]: { eventId: string; canvasId: string; chatId: string; turnId: string; sessionId?: string; outputs: CanvasOutput[]; attachments?: CanvasAttachment[]; question?: { itemId: string; questions: CanvasQuestion['questions'] }; answeredAt?: number; startedAt?: number } }

const form = (body: Record<string, string>): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(body) });

export function authorizeUrl(state: string, clientId: string, challenge?: string): string {
  const { oauth } = overlayAgent();
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri(CANVAS), scope: SCOPE, state, resource: oauth.resource, prompt: 'consent' });
  if (challenge) q.set('code_challenge', challenge), q.set('code_challenge_method', 'S256');
  return `${oauth.authorize}?${q}`;
}

/** The signed-in person from the ID token's claims; the token came straight from the agent's token endpoint over TLS. */
function claims(idToken: unknown): { sub?: string; email?: string; name?: string } {
  try {
    const part = String(idToken).split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
  } catch {
    return {};
  }
}

export async function exchange(code: string, verifier?: string): Promise<Connected> {
  const { clientId } = requireCredentials(CANVAS);
  const { name, oauth } = overlayAgent();
  if (!verifier) throw new Error(`${name} sign-in lost its PKCE verifier. Start again from Kepler settings.`);
  const t = await request(name, oauth.token, form({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(CANVAS), client_id: clientId, code_verifier: verifier, resource: oauth.resource }));
  const who = claims(t.id_token);
  if (!who.sub) throw new Error(`${name} didn’t say who signed in`);
  return compact({
    accountId: who.sub,
    label: who.email ?? who.name ?? name,
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: expiresAt(t.expires_in),
    scope: t.scope,
    meta: compact({ email: who.email, name: who.name }),
  });
}

export async function refresh(refreshToken: string): Promise<Tokens> {
  const { clientId } = requireCredentials(CANVAS);
  const { name, oauth } = overlayAgent();
  const t = await request(name, oauth.token, form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, resource: oauth.resource }));
  return compact({ accessToken: t.access_token, refreshToken: t.refresh_token ?? refreshToken, expiresAt: expiresAt(t.expires_in), scope: t.scope });
}

export { UNSURE };
export type { ToolCall };

/**
 * The MCP agent an agent connection row drives: the config saveConnection (or agents:convertCanvas) wrote onto it from
 * the private overlay (convex/overlay.ts). A build without the overlay has none, so its agent rows can't chat.
 */
export function agentOf(c: { agent?: McpAgentConfig }, token: string): McpAgent {
  if (!c.agent) throw new ConvexError(`This ${CANVAS_NAME} connection has no agent settings. Connect ${CANVAS_NAME} again in Settings → Integrations.`);
  return { ...c.agent, token };
}

/** One chat tool call on an agent, under the name its tool map gives that role. */
const use = <T>(agent: McpAgent, name: string, args: Record<string, unknown>): Promise<T> => mcpCall<T>(agent, agent.token, name, args);

const time = (t: string | number | null | undefined): number | undefined => (t == null ? undefined : typeof t === 'number' ? t : Date.parse(t) || undefined);

/** Where a canvas opens on the web; empty for an agent this deployment's overlay doesn't configure. */
export function canvasUrl(canvasId: string): string {
  try {
    return convexOverlay.agent?.().canvasUrl(canvasId) ?? '';
  } catch {
    return '';
  }
}

const KIND = { started: 'working', ready: 'ready', question: 'question', failed: 'failed' } as const;
type TurnKind = keyof typeof KIND;
const isTurnKind = (k: string): k is TurnKind => k === 'started' || k === 'ready' || k === 'question' || k === 'failed';
const EMPTY = { started: 'Working…', ready: 'Done', question: `${CANVAS_NAME} has a question`, failed: 'The run failed' } as const;

/** One turn's newest event as its inbox item. */
export function toItem(e: CanvasEvent & { kind: TurnKind }): CanvasItem {
  const canvas = e.canvasTitle?.trim() || 'Untitled canvas';
  const question = e.kind === 'question' && e.question ? { itemId: e.question.itemId, questions: e.question.questions.map((q) => compact({ ...q, options: q.options?.map((o) => compact({ ...o })) })) } : undefined;
  const body = question ? question.questions.map((q) => q.question).join('\n') : (e.replyText ?? '').trim().slice(0, 4000);
  const first = body.split('\n').find((l) => l.trim())?.trim() ?? '';
  return compact({
    externalId: `turn:${e.turnId}`,
    kind: KIND[e.kind],
    title: first ? (first.length > 140 ? `${first.slice(0, 139)}…` : first) : EMPTY[e.kind],
    body,
    author: CANVAS_NAME,
    context: canvas,
    url: canvasUrl(e.canvasId),
    createdAt: time(e.createdAt) ?? Date.now(),
    [CANVAS]: compact({
      eventId: e.eventId,
      canvasId: e.canvasId,
      chatId: e.chatId,
      turnId: e.turnId,
      sessionId: e.sessionId,
      outputs: (e.outputs ?? []).flatMap((o) => (OUTPUT_KINDS.has(o.kind) ? [compact({ fileId: o.fileId, kind: o.kind, name: o.name, bytes: o.bytes, width: o.width, height: o.height, durationSeconds: o.durationSeconds })] : [])),
      question,
      answeredAt: time(e.answeredAt),
    }),
  });
}

/** A `user` event's media files, each keeping the event id that signs it. */
const userFiles = (e: CanvasEvent): CanvasAttachment[] =>
  (e.attachments ?? []).flatMap((a) => (OUTPUT_KINDS.has(a.kind) && a.id ? [compact({ eventId: e.eventId, fileId: a.id, kind: a.kind as CanvasOutput['kind'], name: a.name, mimeType: a.mimeType })] : []));

/** Your files on a turn, older ones first, without repeats and capped at ATTACHMENTS_MAX. */
export function mergeAttachments(...lists: (readonly CanvasAttachment[] | undefined)[]): CanvasAttachment[] {
  const out: CanvasAttachment[] = [];
  for (const a of lists.flatMap((l) => l ?? [])) if (!out.some((o) => o.fileId === a.fileId)) out.push(a);
  return out.slice(0, ATTACHMENTS_MAX);
}

/**
 * What a sync tells the chats' queues, in event order: a message the agent queued behind a running turn, or the first event
 * of a turn this read saw, which may be a queued message starting.
 */
export type QueueOp =
  | { kind: 'queued'; canvasId: string; chatId: string; requestId: string; text: string; files: CanvasAttachment[]; at: number }
  | { kind: 'start'; canvasId: string; chatId: string; turnId: string; at: number };

/** A comment as the queue reads and writes it: one of your messages on an agent turn's row. */
export interface QueueComment { author: string; text: string; createdAt: number; requestId?: string; queued?: boolean; ranTurn?: string; files?: CanvasAttachment[] }
type QueueRow<Id> = { _id: Id; createdAt: number; comments?: QueueComment[]; [CANVAS]?: { canvasId: string; chatId: string; turnId: string; startedAt?: number } };

/** A queued message's text as Kepler compares it: without its "📎" line and with spaces collapsed. */
const bareText = (s: string) => s.replace(/\n\n📎 \d+ attachments?$/, '').trim().replace(/\s+/g, ' ');
/** A message of yours sent from Kepler shows up as queued within this long of its send, when the agent's requestId isn't Kepler's. */
const QUEUE_MATCH_MS = 2 * 60_000;
/** A turn row keeps every message of yours up to this many, or this many characters, so it stays far under Convex's 1 MB document limit. */
const COMMENTS_MAX = 100;
const COMMENTS_CHARS = 200_000;

/** The newest comments within COMMENTS_MAX and COMMENTS_CHARS, always keeping the newest one. */
export function keepComments<T extends { text: string }>(list: readonly T[]): T[] {
  let from = list.length, chars = 0;
  while (from > 0 && list.length - from < COMMENTS_MAX && (chars += list[from - 1]!.text.length) <= COMMENTS_CHARS) from--;
  return list.slice(Math.min(from, list.length - 1));
}

/**
 * Applies queue ops to a connection's recent agent rows and returns the rows whose comments changed.
 *
 * A queued message marks your message with its requestId (or, when the agent's requestId isn't Kepler's, the same text sent
 * just before), so Kepler's own send and the agent's event are one message, timed when the agent accepted it. One sent elsewhere
 * is added to the turn that was running.
 *
 * The first event of a turn new to Kepler (`fresh`) clears the chat's oldest queued message: a `started` event carries
 * The agent’s own turn id, never the requestId, but the agent runs its queue in the order it accepted it and sends no second
 * `user` event. The message keeps that turn as `ranTurn` so it shows above it.
 */
export function applyQueue<Id>(rows: QueueRow<Id>[], ops: readonly QueueOp[], fresh: ReadonlySet<string>): Map<Id, QueueComment[]> {
  const changed = new Map<Id, QueueComment[]>();
  const comments = (r: QueueRow<Id>) => changed.get(r._id) ?? r.comments ?? [];
  const write = (r: QueueRow<Id>, list: QueueComment[]) => changed.set(r._id, list);
  for (const op of ops) {
    const chat = rows.filter((r) => r[CANVAS]?.canvasId === op.canvasId && r[CANVAS].chatId === op.chatId);
    const mine = chat.flatMap((r) => comments(r).map((c, i) => ({ r, c, i }))).filter((x) => x.c.author === 'You');
    if (op.kind === 'start') {
      if (!fresh.has(op.turnId)) continue;
      const next = mine.filter((x) => x.c.queued).sort((a, b) => a.c.createdAt - b.c.createdAt)[0];
      if (!next) continue;
      const { queued: _, ...rest } = next.c;
      write(next.r, comments(next.r).map((c, i) => (i === next.i ? { ...rest, ranTurn: op.turnId } : c)));
      continue;
    }
    const same =
      mine.find((x) => x.c.requestId === op.requestId) ??
      mine.find((x) => !x.c.queued && !x.c.ranTurn && Math.abs(x.c.createdAt - op.at) <= QUEUE_MATCH_MS && bareText(x.c.text) === bareText(op.text));
    if (same) {
      if (same.c.ranTurn) continue;
      const text = bareText(same.c.text) === bareText(op.text) ? same.c.text : op.text;
      const marked = compact({ ...same.c, text, createdAt: op.at, queued: true, ...(op.files.length ? { files: op.files } : {}) });
      write(same.r, comments(same.r).map((c, i) => (i === same.i ? marked : c)).sort((a, b) => a.createdAt - b.createdAt));
      continue;
    }
    const started = (r: QueueRow<Id>) => r[CANVAS]?.startedAt ?? r.createdAt;
    const to = chat.filter((r) => started(r) <= op.at).sort((a, b) => started(b) - started(a))[0] ?? chat.sort((a, b) => started(b) - started(a))[0];
    if (!to) {
      console.warn(`agent drift: a queued message in chat ${op.chatId} has no turn Kepler knows, so it isn't shown`);
      continue;
    }
    const added: QueueComment = compact({ author: 'You', text: op.text, createdAt: op.at, requestId: op.requestId, queued: true, ...(op.files.length ? { files: op.files } : {}) });
    write(to, keepComments([...comments(to), added].sort((a, b) => a.createdAt - b.createdAt)));
  }
  return changed;
}

/**
 * Events after `since`, oldest first, as one item per turn (a terminal event supersedes `started`, and a
 * later `started` carrying a mid-turn message supersedes an earlier one while keeping the first start time),
 * plus the cursor to resume from. Reads at most `pages` pages of 100. A `user` event never stands for its turn:
 * its files ride on the turn's item, and a turn known only by its `user` event has started, so it reads as working.
 * Any other kind Kepler doesn't know is skipped (and logged) so one new kind never stops the sync. A queued `user` event
 * isn't a turn: it goes to `queue` with the first event of each turn, in order, for applyQueue.
 */
export async function fetchInbox(agent: McpAgent, meta: Pick<CanvasMeta, 'cursor'> | undefined, pages = 5): Promise<{ items: CanvasItem[]; queue: QueueOp[]; sent: string[]; cursor?: string }> {
  let cursor = meta?.cursor;
  const turns = new Map<string, CanvasEvent & { kind: TurnKind }>(), starts = new Map<string, number>(), users = new Map<string, CanvasEvent[]>(), unknown = new Set<string>();
  const queue: QueueOp[] = [], sent: string[] = [];
  for (let i = 0; i < pages; i++) {
    const r = await use<{ events: CanvasEvent[]; nextCursor?: string | null }>(agent, agent.tools.events, compact({ since: cursor, limit: 100 }));
    for (const e of r.events ?? []) {
      cursor = e.cursor ?? cursor;
      if (e.kind === 'user' && e.queued) {
        queue.push({ kind: 'queued', canvasId: e.canvasId, chatId: e.chatId, requestId: e.requestId || e.turnId, text: (e.replyText ?? '').trim(), files: userFiles(e), at: time(e.createdAt) ?? Date.now() });
        continue;
      }
      if (e.kind === 'user') {
        if (e.requestId) sent.push(e.requestId);
        users.set(e.turnId, [...(users.get(e.turnId) ?? []), e]);
        continue;
      }
      if (!isTurnKind(e.kind)) {
        unknown.add(String(e.kind));
        continue;
      }
      const prev = turns.get(e.turnId);
      if (!prev) queue.push({ kind: 'start', canvasId: e.canvasId, chatId: e.chatId, turnId: e.turnId, at: time(e.createdAt) ?? Date.now() });
      if (e.kind === 'started' && !starts.has(e.turnId)) starts.set(e.turnId, time(e.createdAt) ?? Date.now());
      if (!prev || prev.kind === 'started' || e.kind !== 'started') turns.set(e.turnId, e as CanvasEvent & { kind: TurnKind });
    }
    if (!r.nextCursor || !r.events?.length) break;
    cursor = r.nextCursor;
  }
  if (unknown.size) console.warn(`agent drift: skipped events of kinds Kepler doesn't know: ${[...unknown].join(', ')}`);
  for (const [turnId, list] of users) {
    const first = list[0]!;
    if (!turns.has(turnId)) {
      turns.set(turnId, { ...first, kind: 'started', replyText: undefined, question: undefined, outputs: [] });
      starts.set(turnId, time(first.createdAt) ?? Date.now());
    }
  }
  const items = [...turns.values()].map((e) => {
    const item = toItem(e), at = starts.get(e.turnId), files = mergeAttachments(...(users.get(e.turnId) ?? []).map(userFiles));
    if (at !== undefined) item[CANVAS].startedAt = at;
    if (files.length) item[CANVAS].attachments = files;
    return item;
  });
  return { items, queue, sent, cursor };
}

export const mediaUrl = (agent: McpAgent, eventId: string, fileId: string) =>
  use<{ url: string; expiresAt: string | number; posterUrl?: string }>(agent, agent.tools.mediaUrl, { eventId, fileId });

/**
 * What one chat_send came to. sent: the Studio took it. queued: the agent's server holds it while the workspace wakes, or
 * The agent queued it behind a running turn, and its `user` event says `queued`. retry: refused for now (the workspace is
 * starting or stopping, a rate limit, a 5xx, a timeout), so the same requestId goes again. failed: anything else.
 */
export type { SendOutcome } from '../../src/shared/agentAdapter';

/** Refusals that pass: the workspace waking or stopping (the "<agent> is starting" 503 after the server's 60 s wait). */
const PASSING = new Set(['workspace_starting', 'workspace_stopping', 'rate_limited']);
const WAKING = /\b(starting|asleep|sleeping|waking|wakes up)\b/i;

/** How a refused or lost chat_send reads: a retry when the same requestId may go again later, else a failure. */
export function sendRefusal(e: unknown): SendOutcome {
  const error = e instanceof Error ? e.message : String(e);
  if (!(e instanceof ProviderError)) return { kind: 'retry', error };
  const passing = e.code === UNSURE || e.retryable || PASSING.has(e.code ?? '') || [429, 502, 503, 504].includes(e.status) || WAKING.test(e.message);
  if (passing && e.status !== 401) return { kind: 'retry', error, ...(e.retryAfter ? { after: e.retryAfter } : {}) };
  return { kind: 'failed', error, ...(e.code && e.code !== UNSURE ? { code: e.code } : {}) };
}

/**
 * A send the agent accepted and then failed for good (`{ accepted: false, status: 'failed', reason }`): the workspace
 * never started or the hold expired. Its requestId answers failed for ever, so sending it again needs a new one.
 */
export const SEND_FAILED = `${CANVAS}_send_failed`;

/** Sends a reply; `attachments` (upload_create ids) land on the canvas before the text, and a refused one fails the whole send. */
export const send = (agent: McpAgent, a: { canvasId: string; chatId: string; text: string; requestId: string; attachments?: { uploadId: string }[] }) =>
  use<{ accepted?: boolean; status?: string; reason?: string; sessionId?: string } | null>(agent, agent.tools.send, a);

/**
 * Sends a reply under its requestId (`send`). The server answers `{ accepted, status: 'sent' | 'queued' }` (before that change,
 * `{ accepted }` only), and a repeat of the same requestId answers the first call's state without posting twice, so a
 * retry is always safe. Every answer and refusal is read here.
 */
export async function deliver(agent: McpAgent, a: { canvasId: string; chatId: string; text: string; requestId: string; attachments?: { uploadId: string }[] }): Promise<SendOutcome> {
  try {
    const r = await send(agent, a);
    if (r?.accepted === false || r?.status === 'failed') return { kind: 'failed', error: r?.reason ? `${CANVAS_NAME}: ${r.reason}` : `${CANVAS_NAME} didn’t take the message`, code: SEND_FAILED };
    return r?.status === 'queued' ? { kind: 'queued' } : { kind: 'sent' };
  } catch (e) {
    return sendRefusal(e);
  }
}

export const answer = (agent: McpAgent, a: { canvasId: string; chatId: string; itemId: string; requestId: string; answers: Record<string, string[]> }) =>
  use<{ accepted: boolean; sessionId?: string }>(agent, agent.tools.answer, a);

/** Starts a chat from a brief: on a new canvas, a new canvas in a project, or a new chat on a canvas. The same requestId returns the same ids and never sends twice. */
export const startChat = (agent: McpAgent, a: { requestId: string; brief: string; title?: string; canvasId?: string; projectId?: string; attachments?: { uploadId: string }[] }) =>
  use<{ canvasId: string; chatId: string; sessionId: string; url: string }>(agent, agent.tools.start, a);

/** Reserves one chat attachment: an uploadId and a 15-minute signed PUT URL the app sends the bytes to. The same requestId and input return the same uploadId. */
export const uploadCreate = (agent: McpAgent, a: { requestId: string; name: string; mimeType: string; bytes: number }) =>
  use<{ uploadId: string; putUrl: string; expiresAt: string }>(agent, agent.tools.upload, a);

/** A hosted session's state as session_list reports it: `ready` while it runs, `stopping`, `stopped` or `failed` once it ends. */
export interface CanvasSession { session_id: string; state: string; state_reason: string | null; stopped_at: string | null }

/** Your newest hosted sessions, for checking that the session under a working turn is still running. Read-only. */
export const sessions = async (agent: McpAgent): Promise<CanvasSession[]> => (agent.tools.sessions ? (await use<{ sessions?: CanvasSession[] }>(agent, agent.tools.sessions, { limit: 20 })).sessions ?? [] : []);

/** The canvases in a running hosted session, with each one's project; refused while the session is stopped. */
export const canvases = (agent: McpAgent, sessionId: string) =>
  use<{ canvases: { id: string; name: string; project_id: string | null; archived: boolean; updated_at: number }[] }>(agent, agent.tools.canvases ?? 'canvases_list', { session_id: sessionId });
