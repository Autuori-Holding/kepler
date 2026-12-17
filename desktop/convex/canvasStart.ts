// New agent chat from Kepler. start calls chat_start with the draft's requestId, so a double tap or a
// retry reaches the agent as one start, then inserts a provisional row for the chat: it carries your brief
// and shows Working… at once. The agent’s events stay the truth: each sync reconciles the provisional row
// with the chat's first real turn, and calls out a start the agent never reported.
import { v } from 'convex/values';
import type { Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { internalMutation, internalQuery, type MutationCtx } from './_generated/server';
import { accessToken } from './integrations';
import { userAction } from './lib';
import { canvasAgent } from './providers';
import { canvasUrl } from './providers/canvas';
import { ProviderError } from './providers/shared';
import { nudgePush } from './push';
import { mirrorCanvasChats, mirrorCanvasRows } from './agentTables';
import { ATTACH_MAX, ATTACH_TYPES, attachType, BRIEF_MAX, startedChatKey, startFailure, TITLE_MAX, type CanvasRow, type StartResult, type UploadResult } from '../src/shared/newChat';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

/** A start the agent hasn't reported within this long is marked failed; its first event still heals it later. */
export const START_SILENCE = 15 * 60_000;

const startPrefix = (accountId: string) => `${accountId}:start:`;

/** The hosted session Kepler last saw a turn from; the agent's canvas list needs it. */
export const latestSession = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = ctx.db.query('inbox').withIndex('by_created').order('desc');
    for await (const r of rows) if (r.provider === CANVAS && r[CANVAS]?.sessionId) return r[CANVAS].sessionId;
    return null;
  },
});

/**
 * The agent’s own canvas list (names, projects, archived), for the New chat picker. Read once when the sheet
 * opens, never polled. null when the agent is stopped or refuses; the picker then uses the synced canvases.
 */
export const places = userAction({
  args: {},
  handler: async (ctx): Promise<CanvasRow[] | null> => {
    const c = await ctx.runQuery(internal.ai.canvasConnection, {});
    const sessionId = c && (await ctx.runQuery(internal.canvasStart.latestSession, {}));
    if (!c || !sessionId) return null;
    try {
      return (await canvasAgent.canvases(canvasAgent.agentOf(c, await accessToken(ctx, c)), sessionId)).canvases.map((x) => ({ id: x.id, name: x.name, project_id: x.project_id, archived: x.archived, updated_at: x.updated_at }));
    } catch (e) {
      console.warn(`canvasStart.places: ${CANVAS_NAME} canvas list unavailable`, e instanceof Error ? e.message : e);
      return null;
    }
  },
});

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reserves one attachment for a new chat. The app PUTs the bytes straight to putUrl, so files never pass
 * through Convex; the uploadId then goes with the start. A retry with the same requestId gets the same uploadId.
 */
export const upload = userAction({
  args: { requestId: v.string(), name: v.string(), mimeType: v.string(), bytes: v.number() },
  handler: async (ctx, a): Promise<UploadResult> => {
    const bad = (message: string): UploadResult => ({ ok: false, failure: { kind: 'other', message } });
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(a.requestId)) return bad('This attachment’s request id is malformed. Attach it again.');
    const name = a.name.replace(/[\\/\x00-\x1f\x7f]/g, '_').slice(0, 255);
    if (!name || name === '.' || name === '..') return bad('That file has no usable name.');
    if (!(ATTACH_TYPES as readonly string[]).includes(a.mimeType)) return bad(`${name} can’t go to ${CANVAS_NAME}: it takes only PDFs, images and MP4 or MOV videos.`);
    const checked = attachType({ name, type: a.mimeType, size: a.bytes });
    if ('error' in checked) return bad(checked.error);
    const c = await ctx.runQuery(internal.ai.canvasConnection, {});
    if (!c) return { ok: false, failure: { kind: 'signin', message: `Connect ${CANVAS_NAME} in Kepler settings first.` } };
    try {
      const r = await canvasAgent.uploadCreate(canvasAgent.agentOf(c, await accessToken(ctx, c)), { requestId: a.requestId, name, mimeType: checked.type, bytes: Math.round(a.bytes) });
      return { ok: true, uploadId: r.uploadId, putUrl: r.putUrl, expiresAt: r.expiresAt };
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      console.warn(`canvasStart.upload ${a.requestId} refused: ${raw}`);
      return { ok: false, failure: startFailure(raw, e instanceof ProviderError ? e.code : undefined) };
    }
  },
});

export const start = userAction({
  args: { requestId: v.string(), brief: v.string(), title: v.optional(v.string()), canvasId: v.optional(v.string()), projectId: v.optional(v.string()), attachments: v.optional(v.array(v.object({ uploadId: v.string() }))) },
  handler: async (ctx, a): Promise<StartResult> => {
    const brief = a.brief.trim(), title = a.title?.trim() || undefined;
    const bad = (message: string): StartResult => ({ ok: false, failure: { kind: 'other', message } });
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(a.requestId)) return bad('This draft’s request id is malformed. Close the sheet and open it again.');
    if (!brief || brief.length > BRIEF_MAX) return bad(brief ? `Briefs are at most ${BRIEF_MAX} characters.` : `Write a brief for ${CANVAS_NAME}.`);
    if (title && title.length > TITLE_MAX) return bad(`Titles are at most ${TITLE_MAX} characters.`);
    if (a.canvasId && a.projectId) return bad('Pick a canvas or a project, not both.');
    if ((a.canvasId && !ID.test(a.canvasId)) || (a.projectId && !ID.test(a.projectId))) return bad(`That canvas or project id isn’t one ${CANVAS_NAME} uses.`);
    const attachments = a.attachments ?? [];
    if (attachments.length > ATTACH_MAX) return bad(`${CANVAS_NAME} takes at most ${ATTACH_MAX} attachments.`);
    if (attachments.some((x) => !UUID.test(x.uploadId))) return bad('An attachment didn’t finish uploading. Remove it and attach it again.');
    const c = await ctx.runQuery(internal.ai.canvasConnection, {});
    if (!c) return { ok: false, failure: { kind: 'signin', message: `Connect ${CANVAS_NAME} in Kepler settings first.` } };
    let r: { canvasId: string; chatId: string; sessionId: string; url: string };
    try {
      r = await canvasAgent.startChat(canvasAgent.agentOf(c, await accessToken(ctx, c)), { requestId: a.requestId, brief, ...(title ? { title } : {}), ...(a.canvasId ? { canvasId: a.canvasId } : {}), ...(a.projectId ? { projectId: a.projectId } : {}), ...(attachments.length ? { attachments } : {}) });
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      console.warn(`canvasStart.start ${a.requestId} refused: ${raw}`);
      return { ok: false, failure: startFailure(raw, e instanceof ProviderError ? e.code : undefined) };
    }
    await ctx.runMutation(internal.canvasStart.provisional, { connectionId: c._id, accountId: c.accountId, requestId: a.requestId, canvasId: r.canvasId, chatId: r.chatId, sessionId: r.sessionId, brief, ...(title ? { title } : {}), ...(attachments.length ? { files: attachments.length } : {}) });
    await ctx.scheduler.runAfter(3000, internal.integrations.syncConnection, { id: c._id });
    return { ok: true, canvasId: r.canvasId, chatId: r.chatId, url: r.url || canvasUrl(r.canvasId), key: startedChatKey(r) };
  },
});

/** The chat's real turns, oldest first (any row that isn't a provisional start). */
async function realTurns(ctx: MutationCtx, canvasId: string, chatId: string) {
  const rows = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS)).collect();
  return rows.filter((i) => i[CANVAS]?.canvasId === canvasId && i[CANVAS].chatId === chatId && !i[CANVAS].start).sort((x, y) => x.createdAt - y.createdAt);
}

/**
 * Inserts the start's row once per requestId: a Working… turn carrying your brief, read and unarchived.
 * If the agent's first event beat it here, the row slots in before that turn already reconciled.
 */
export const provisional = internalMutation({
  args: { connectionId: v.id('connections'), accountId: v.string(), requestId: v.string(), canvasId: v.string(), chatId: v.string(), sessionId: v.string(), brief: v.string(), title: v.optional(v.string()), files: v.optional(v.number()) },
  handler: async (ctx, a): Promise<Id<'inbox'>> => {
    const externalId = startPrefix(a.accountId) + a.requestId;
    const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS).eq('externalId', externalId)).unique();
    if (old) return old._id;
    const now = Date.now();
    const turns = await realTurns(ctx, a.canvasId, a.chatId);
    const canvas = a.title ?? turns[0]?.context ?? (await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS)).collect()).find((i) => i[CANVAS]?.canvasId === a.canvasId)?.context ?? 'Untitled canvas';
    const at = turns[0] ? Math.min(now, turns[0].createdAt - 1) : now;
    const id = await ctx.db.insert('inbox', {
      provider: CANVAS, connectionId: a.connectionId, externalId, kind: turns[0] ? 'ready' : 'working', title: turns[0] ? SETTLED.title : 'Working…', body: '', author: CANVAS_NAME, context: canvas,
      url: canvasUrl(a.canvasId), createdAt: at, read: true, archived: false,
      comments: [{ author: 'You', text: a.files ? `${a.brief}\n\n📎 ${a.files === 1 ? '1 attachment' : `${a.files} attachments`}` : a.brief, createdAt: now }],
      [CANVAS]: { eventId: `start:${a.requestId}`, canvasId: a.canvasId, chatId: a.chatId, turnId: `start:${a.requestId}`, sessionId: a.sessionId, outputs: [], startedAt: now, start: { requestId: a.requestId, ...(turns[0] ? { reconciledAt: now } : {}) } },
    });
    await mirrorCanvasChats(ctx, a.connectionId, a.canvasId);
    await nudgePush(ctx);
    return id;
  },
});

/**
 * Run by every agent sync after its events are stored. A provisional start whose chat now has a real turn
 * moves just before that turn and stops counting as running; one the agent hasn't reported for START_SILENCE
 * turns Failed (logged as drift), and goes back to Working if the turn shows up after all.
 */
/**
 * A reconciled start: it only carries your brief now, and the agent's turns carry the work. Its kind is no longer
 * working, so nothing that reads kinds (the session check, the running count, older apps) takes it for a live turn.
 */
const SETTLED = { kind: 'ready', title: 'Started from kepler', body: '' } as const;

export async function reconcileStarts(ctx: MutationCtx, accountId: string): Promise<void> {
  const prefix = startPrefix(accountId), now = Date.now();
  const touched = [];
  const starts = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS).gte('externalId', prefix).lt('externalId', prefix + '\uffff')).collect();
  for (const s of starts) {
    const a = s[CANVAS];
    if (!a?.start) continue;
    if (a.start.reconciledAt) {
      if (s.kind === 'ready') continue;
      await ctx.db.patch(s._id, { ...SETTLED });
      touched.push(s);
      continue;
    }
    const first = (await realTurns(ctx, a.canvasId, a.chatId))[0];
    if (first) {
      await ctx.db.patch(s._id, { ...SETTLED, read: true, createdAt: Math.min(s.createdAt, first.createdAt - 1), [CANVAS]: { ...a, start: { ...a.start, reconciledAt: now } } });
      touched.push(s);
      continue;
    }
    if (s.kind === 'working' && now - (a.startedAt ?? s.createdAt) > START_SILENCE) {
      console.warn(`canvasStart drift: ${CANVAS_NAME} accepted start ${a.start.requestId} (canvas ${a.canvasId}, chat ${a.chatId}) but has reported no turn for it in ${Math.round((now - (a.startedAt ?? s.createdAt)) / 60_000)} minutes`);
      await ctx.db.patch(s._id, { kind: 'failed', title: `${CANVAS_NAME} hasn’t started this chat`, body: `${CANVAS_NAME} accepted the brief but hasn’t reported a turn for it. Open it in ${CANVAS_NAME} to check.`, read: false });
      touched.push(s);
      await nudgePush(ctx);
    }
  }
  await mirrorCanvasRows(ctx, touched);
}
