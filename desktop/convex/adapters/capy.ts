// Capy as an agent adapter: Captains are threads, their crews child threads, issues the work items that feed
// In flight. convex/capy.ts keeps the Captain features both apps use today and reaches Capy only through this file.
import { ConvexError } from 'convex/values';
import type { AgentAdapter, AgentCapabilities, AgentConn, AgentEvent, AgentThreadState, AgentThreadStatus } from '../../src/shared/agentAdapter';
import type { CapyAsk } from '../../src/shared/captains';
import { CAPY_WEB } from '../../src/shared/config';
import type { CapyServer } from '../../src/shared/capyServer';
import { UPLOAD_MAX, uploadType } from '../../src/shared/uploads';
import { capyApi } from '../config';
import { fetchText, MB } from '../net';
import { ProviderError } from '../providers/shared';
import { internal } from '../_generated/api';
import type { ActionCtx, QueryCtx } from '../_generated/server';
import { openToken } from '../tokens';

/** The Capy server the key was saved for (src/shared/capyServer.ts); absent, Capy's own (capyApi, CAPY_WEB). */
export type CapyConfig = { server?: CapyServer };

export type CapyConn = AgentConn<CapyConfig>;

export const capyRowOf = (ctx: QueryCtx) => ctx.db.query('agentConnections').withIndex('by_kind', (q) => q.eq('kind', 'capy')).first();

/** Whether Capy has a key, for queries and mutations, which never open it. */
export async function capyConnected(ctx: QueryCtx): Promise<boolean> {
  return !!(await capyRowOf(ctx))?.secret;
}

/** Capy's row with its sealed key and its Capy server if one is set, as actions read it; null before Capy was ever connected. */
export type CapyRow = { _id: string; secret?: string; server?: CapyServer } | null;

export async function capyRowData(ctx: QueryCtx): Promise<CapyRow> {
  const row = await capyRowOf(ctx);
  return row ? { _id: row._id, ...(row.secret ? { secret: row.secret } : {}), ...(row.server ? { server: row.server } : {}) } : null;
}

/**
 * What Kepler seals for a key: the key alone for Capy's own servers, as it always has, or the Capy server's API address,
 * a newline and the key when one is set. A key has no whitespace (agents:connectCapy), so the two never mix up.
 */
export const capyKeyToSeal = (key: string, server?: CapyServer): string => (server ? `${server.api}\n${key}` : key);

export const CAPY_SERVER_MOVED = 'The Capy server changed after this key was saved. Add the key again in Settings → Agents.';

/**
 * The Capy connection from its row, key opened: the key you saved in Settings → Agents. A key sealed with a Capy server
 * goes only to that server's API: the row's plain server must name the same API, or the key isn't used at all, so a
 * changed row can't send it anywhere else without the key being entered again.
 */
export async function capyConnOf(row: CapyRow): Promise<CapyConn> {
  const opened = row?.secret ? await openToken(row.secret, { table: 'agentConnections', field: 'secret', id: row._id }) : undefined;
  const cut = opened?.indexOf('\n') ?? -1, sealedApi = cut < 0 ? undefined : opened!.slice(0, cut), secret = cut < 0 ? opened : opened!.slice(cut + 1);
  if (opened && sealedApi !== row?.server?.api) throw new ConvexError(CAPY_SERVER_MOVED);
  return { id: 'capy', kind: 'capy', label: 'Capy', config: row?.server ? { server: row.server } : {}, ...(secret ? { secret } : {}) };
}

/** The Capy connection for an internal action, which reads the row itself; a userAction gets it from capy.ts capyAction. */
export const capyConn = async (ctx: Pick<ActionCtx, 'runQuery'>): Promise<CapyConn> => capyConnOf(await ctx.runQuery(internal.agents.capyRow, {}));

/**
 * The Capy API a connection's calls go to: its Capy server's, set in Settings → Agents; else CAPY_API_URL on the
 * deployment; else Capy's own (convex/config.ts capyApi).
 */
export const capyApiOf = (conn: Pick<AgentConn<CapyConfig>, 'config'>): string => conn.config.server?.api ?? capyApi();

/** The Capy web app a connection's Captain avatars come from: its Capy server's, else CAPY_WEB. */
export const capyWebOf = (conn: Pick<AgentConn<CapyConfig>, 'config'>): string => conn.config.server?.web ?? CAPY_WEB;

/**
 * One Capy REST call with the connection's key, within net.ts's limits: a redirect is an error, so the key never follows
 * one. A Capy server set in Settings is a URL a user gave, so it's checked as one too (public and https). Capy's
 * refusals become errors the apps show as they are.
 */
export async function capyRequest<T>(conn: AgentConn<CapyConfig>, path: string, init: RequestInit = {}): Promise<T> {
  if (!conn.secret) throw new ConvexError('Capy isn’t connected yet');
  const { res, text } = await fetchText(`${capyApiOf(conn)}${path}`, { ...init, headers: { Authorization: `Bearer ${conn.secret}`, 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) } }, { name: 'Capy', timeoutMs: 30_000, maxBytes: 16 * MB, ...(conn.config.server ? { userUrl: true } : {}) }).catch((e: unknown) => {
    throw e instanceof ProviderError ? new ConvexError(e.message) : e;
  });
  if (res.status === 401) throw new ConvexError('Capy turned the API key down; add a new one');
  if (!res.ok) throw new ConvexError(`Capy ${res.status}${text ? `: ${(JSON.parse(text) as { _tag?: string })._tag ?? text.slice(0, 80)}` : ''}`);
  return (text ? JSON.parse(text) : null) as T;
}

/** A Captain as GET /captains lists it. */
export type RawCaptain = { id: string; name?: string; title?: string; authorId: string; status: string; archived: boolean; member: boolean; needsYou: boolean; ask?: CapyAsk | null; crewNeedsYou: number; crewCount: number; hasUnreads: boolean; lastActivityAt: string; queuedAt?: string | null; avatar?: { kind?: string; value?: string; background?: string; image?: string } };

/** A transcript row as GET /threads/{id}/messages lists it. */
export type TranscriptItem = { id: string; source: string; tool?: string; text?: string; sender?: { id: string; relation?: string } | null; createdAt: string; clientKey?: string; attachments?: { file?: { fileId?: string; name?: string; mediaType?: string; sourcePath?: string }; title?: string }[]; references?: { location?: string; path?: string; fileId?: string; title?: string }[] };
export type TranscriptPage = { items: TranscriptItem[]; beforeCursor?: string | null };

const STATUSES: AgentThreadStatus[] = ['working', 'waiting', 'idle', 'failed', 'archived'];

export const captainStatus = (c: Pick<RawCaptain, 'archived' | 'status'>): AgentThreadStatus => (c.archived ? 'archived' : STATUSES.includes(c.status as AgentThreadStatus) ? (c.status as AgentThreadStatus) : 'idle');

/** A Captain's face: its own image or emoji, else one of Capy's stock avatars on `web`, the connection's Capy web app (capyWebOf). */
export const captainAvatar = (c: Pick<RawCaptain, 'avatar'>, web = CAPY_WEB): { image: string } | { emoji: string } =>
  c.avatar?.image ? { image: c.avatar.image } : c.avatar?.kind === 'emoji' && c.avatar.value ? { emoji: c.avatar.value } : { image: `${web}/avatars/${/^[\w-]+$/.test(c.avatar?.value ?? '') ? c.avatar!.value : 'capy-avatar-1'}.png` };

export const captainName = (c: Pick<RawCaptain, 'name' | 'title'>): string => c.name || c.title || 'Captain';

/** The largest page Capy's transcript gives (it caps `limit` at 200 events, about 100 rows once tool calls pair up). */
export const PAGE = 200;
const NEWEST = '7ZZZZZZZZZZZZZZZZZZZZZZZZZ';
export const transcript = (conn: AgentConn<CapyConfig>, id: string, before = NEWEST, limit = PAGE) => capyRequest<TranscriptPage>(conn, `/threads/${id}/messages?limit=${limit}&before=${before}`);

const ID = /^[\w-]{1,128}$/;
const ULID = /^[0-9A-Z]{26}$/;

/** A transcript row as an event: yours, the agent's, or another agent's note; tool rows aren't messages. */
function toEvent(m: TranscriptItem): AgentEvent | null {
  if (m.source !== 'user' && m.source !== 'assistant') return null;
  const files = (m.attachments ?? []).flatMap((a) => (a.file?.fileId && a.file.name ? [{ fileId: a.file.fileId, name: a.file.name, ...(a.file.mediaType ? { mediaType: a.file.mediaType } : {}) }] : []));
  return {
    externalId: m.id,
    role: m.source === 'assistant' ? 'agent' : m.sender?.id ? 'other' : 'user',
    text: m.text ?? '',
    at: Date.parse(m.createdAt) || 0,
    ...(files.length ? { files } : {}),
    ...(m.sender?.id ? { senderId: m.sender.id } : {}),
    ...(m.clientKey ? { clientKey: m.clientKey } : {}),
  };
}

const CAPABILITIES: AgentCapabilities = { start: false, attachments: true, media: true, questions: true, needsYou: true, crew: true, workItems: true, cancel: false };

export const capyAdapter: AgentAdapter<CapyConfig> = {
  kind: 'capy',
  capabilities: () => CAPABILITIES,

  /** Your Captains (yours, or shared with you), as Capy lists them now. Crews are read per Captain by the features that need them. */
  async sync(conn) {
    const { items } = await capyRequest<{ items: RawCaptain[] }>(conn, '/captains');
    const threads = items.filter((c) => c.member && !c.archived).map((c): AgentThreadState => ({
      externalId: c.id,
      title: captainName(c),
      status: captainStatus(c),
      needsYou: c.needsYou,
      ...(c.needsYou && c.ask?.text ? { ask: c.ask.text } : {}),
      unread: c.hasUnreads,
      lastActivityAt: Date.parse(c.lastActivityAt) || 0,
      avatar: captainAvatar(c, capyWebOf(conn)),
      color: c.avatar?.background ?? '#5AAB6B',
    }));
    return { threads, events: [] };
  },

  async read(conn, threadId, before) {
    if (before !== undefined && !ULID.test(before)) throw new ConvexError('That isn’t a place in the Captain’s history');
    const page = await transcript(conn, threadId, before);
    return { events: page.items.map(toEvent).filter((e) => e !== null), ...(page.beforeCursor ? { before: page.beforeCursor } : {}) };
  },

  /** A working Captain reads the message at its next step instead of being cut off ('steer'). */
  async send(conn, threadId, { text, files = [], clientKey, model }) {
    if (!text.trim() && !files.length) throw new ConvexError('Write something first');
    if (files.length > UPLOAD_MAX) throw new ConvexError(`Attach at most ${UPLOAD_MAX} files`);
    await capyRequest(conn, `/threads/${threadId}/message`, { method: 'POST', body: JSON.stringify({ text: text.trim(), delivery: 'steer', clientKey: clientKey.slice(0, 64), ...(files.length ? { files } : {}), ...(model ? { model } : {}) }) });
    return { kind: 'sent' };
  },

  /** Reserves one attachment (POST /files); the app PUTs the bytes straight to the returned URL. */
  async upload(conn, f) {
    const name = f.name.replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 1024);
    const checked = uploadType('capy', { name, type: f.mimeType, size: f.bytes });
    if ('error' in checked) throw new ConvexError(checked.error);
    const { targets } = await capyRequest<{ targets: { fileId: string; url: string; expiresAt: string }[] }>(conn, '/files', { method: 'POST', body: JSON.stringify({ files: [{ name, mediaType: checked.type, sizeBytes: Math.round(f.bytes) }] }) });
    if (!targets[0]) throw new ConvexError('Capy didn’t grant an upload for that file');
    return targets[0];
  },

  /** A short-lived link to one file on a message (Capy's presigned GET). */
  async mediaUrl(conn, threadId, fileId) {
    if (!ID.test(threadId) || !ID.test(fileId)) throw new ConvexError('That file isn’t one Capy knows');
    return capyRequest<{ url: string; expiresAt: string }>(conn, `/threads/${threadId}/attachments/${fileId}/download`);
  },

  /** Marks the thread read up to one event, as opening it in Capy would. */
  async markRead(conn, threadId, upTo) {
    await capyRequest(conn, `/threads/${threadId}/read`, { method: 'PUT', body: JSON.stringify({ eventId: upTo }) });
  },
};
