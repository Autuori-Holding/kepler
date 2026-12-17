import { ConvexError, v, type Infer } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { countsUnread, LIVE_CHECK, TURN_LIMIT } from '../src/shared/agents';
import { callName } from '../src/shared/profile';
import { labelLead, newReactions, reactorLabel, reactors } from '../src/shared/inboxReactions';
import { UPLOAD_MAX, withFiles } from '../src/shared/uploads';
import { wavPeaks } from '../src/shared/waveform';
import { canvasFields, canvasSendFile, inboxComment, inboxImage, inboxKind, inboxReaction, provider, queueOp } from './integrationsSchema';
import { internal } from './_generated/api';
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import { accessToken } from './integrations';
import { imageSigner, lifetimeFor, signer, type Lifetime } from './fileProxy';
import { runOp, userAction, userMutation, userQuery } from './lib';
import { nudgePush } from './push';
import { markSource } from './inboxSource';
import { reconcileStarts } from './canvasStart';
import { mirrorCanvasChats, mirrorCanvasOutbox, mirrorCanvasRows } from './agentTables';
import { unreadRows } from './attention';
import { canvasAgent, asana, slack } from './providers';
import type { AsanaMeta } from './providers/asana';
import { clip, compact, ProviderError } from './providers/shared';
import type { SlackMeta } from './providers/slack';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';
import type { Channel, ChannelList } from '../src/shared/channelTags';
import { OUTBOX, LANDED, PEAKS } from './integrationsSchema';

/** How many items the inbox shows; archived items are kept only so they never come back. */
const LIMIT = 300;

/**
 * Rows as the apps get them: each image is a signed, expiring /inbox/image link in place of its storage id and of the
 * permanent storage URL older rows kept. Without a FILE_PROXY_SECRET to sign with, images are left out rather than failing the list.
 */
async function withSignedImages(rows: Doc<'inbox'>[], lifetime: Lifetime): Promise<(Omit<Doc<'inbox'>, 'images'> & { images?: { fileId: string; url: string; width?: number; height?: number }[] })[]> {
  const any = rows.some((r) => r.images?.length), sign = any ? imageSigner(lifetime) : null;
  if (any && !sign) console.warn('inbox images: FILE_PROXY_SECRET is not set or is shorter than 32 characters, so images are left out');
  return Promise.all(rows.map(async ({ images, ...r }) => (images?.length && sign ? { ...r, images: await Promise.all(images.map(async (i) => compact({ fileId: i.fileId, url: await sign(i.storageId), width: i.width, height: i.height }))) } : r)));
}

/**
 * `window` on the inbox queries and thread reads: the app's link window (@shared/fileLinks). It's there so the query
 * runs again, and signs again, each window, since a query doesn't rerun as time passes. A call without it is an app
 * build from before re-signing and gets legacy links; drop that path once every build sends a window.
 */
const linkWindow = { window: v.optional(v.number()) };

/** Everything not archived, newest first: the Inbox, and Later's snoozed items however old they are. */
export const list = userQuery({
  args: linkWindow,
  handler: async (ctx, { window }) => {
    const rows = await ctx.db.query('inbox').withIndex('by_created').order('desc').filter((q) => q.eq(q.field('archived'), false)).take(LIMIT);
    const later = await ctx.db.query('inbox').withIndex('by_snoozed', (q) => q.gt('snoozedUntil', 0)).collect();
    return withSignedImages([...rows, ...later.filter((r) => !r.archived && !rows.some((x) => x._id === r._id))], lifetimeFor(window));
  },
});

/** How many items the Archived tab lists. */
const ARCHIVED_LIMIT = 100;

/** The Archived tab: the Slack and Asana items you archived, the most recently archived first. The agent’s live in Agents. */
export const archived = userQuery({
  args: linkWindow,
  handler: async (ctx, { window }) => {
    const rows = [];
    for (const p of ['slack', 'asana'] as const) rows.push(...(await ctx.db.query('inbox').withIndex('by_archived', (q) => q.eq('archived', true).eq('provider', p)).order('desc').take(ARCHIVED_LIMIT)));
    return withSignedImages(rows.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || b.createdAt - a.createdAt).slice(0, ARCHIVED_LIMIT), lifetimeFor(window));
  },
});

/** Unread rows the Inbox shows: the agent’s working and finished turns live in Agents and don't count. */
export const unreadCount = userQuery({
  args: {},
  handler: async (ctx) => {
    return (await unreadRows(ctx)).filter(countsUnread).length;
  },
});

/** Patches each item and returns them as they were, so callers can tell what changed. */
async function each(ctx: MutationCtx, ids: string[], patch: Partial<Pick<Doc<'inbox'>, 'read' | 'archived' | 'pinnedAt' | 'archivedAt' | 'snoozedUntil'>>): Promise<Doc<'inbox'>[]> {
  const touched = [];
  for (const id of ids) {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (!item) continue;
    await ctx.db.patch(item._id, patch);
    touched.push(item);
  }
  await mirrorCanvasRows(ctx, touched);
  return touched;
}

/** Pins items to the top of the Inbox, or unpins them. */
export const pin = userMutation({
  args: { ids: v.array(v.string()), pinned: v.boolean() },
  handler: async (ctx, { ids, pinned }) => {
    await each(ctx, ids, { pinnedAt: pinned ? Date.now() : undefined });
    return null;
  },
});

export const setRead = userMutation({
  args: { ids: v.array(v.string()), read: v.boolean() },
  handler: async (ctx, { ids, read }) => {
    await markSource(ctx, await each(ctx, ids, { read }), read);
    await nudgePush(ctx);
    return null;
  },
});

/** Archiving also marks items read, unpins them and takes them out of Later; unarchiving puts them back in the Inbox, read. */
export const archive = userMutation({
  args: { ids: v.array(v.string()), archived: v.boolean() },
  handler: async (ctx, { ids, archived }) => {
    const touched = await each(ctx, ids, archived ? { archived, read: true, pinnedAt: undefined, snoozedUntil: undefined, archivedAt: Date.now() } : { archived, archivedAt: undefined });
    if (archived) await markSource(ctx, touched, true);
    await nudgePush(ctx);
    return null;
  },
});

/**
 * Moves items to Later until `until`: read, unpinned and out of the Inbox until then, when they come back on top,
 * unread (wake). A time that has passed, or null, brings them back now, as they are. Slack and Asana are left as they
 * are, so a snoozed item stays unread there.
 */
export const snooze = userMutation({
  args: { ids: v.array(v.string()), until: v.union(v.number(), v.null()) },
  handler: async (ctx, { ids, until }) => {
    if (until === null || until <= Date.now()) {
      await each(ctx, ids, { snoozedUntil: undefined });
      return null;
    }
    const touched = await each(ctx, ids, { snoozedUntil: until, read: true, pinnedAt: undefined });
    for (const item of touched) await ctx.scheduler.runAt(until, internal.inbox.wake, { id: item._id, until });
    await nudgePush(ctx);
    return null;
  },
});

/** A snooze coming due: the item is back on top of the Inbox, unread. One snoozed again, brought back or archived since is left alone. */
export const wake = internalMutation({
  args: { id: v.id('inbox'), until: v.number() },
  handler: async (ctx, { id, until }) => {
    const item = await ctx.db.get(id);
    if (!item || item.archived || item.snoozedUntil !== until) return;
    await ctx.db.patch(id, { snoozedUntil: undefined, read: false, createdAt: Math.max(item.createdAt, Date.now()) });
    await nudgePush(ctx);
  },
});

/** Turns an item into a todo task linking back to it. Calling it again returns the same task. */
export const toTask = userMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && await ctx.db.get(iid);
    if (!item) throw new ConvexError('This inbox item no longer exists');
    const existing = item.taskId && ctx.db.normalizeId('tasks', item.taskId);
    if (existing && (await ctx.db.get(existing))) return { taskId: existing as string };
    const { taskId } = await runOp(ctx, {
      kind: 'createTask',
      task: { title: item.title, status: 'todo', priority: 0, tags: [], length: 60, notes: item.body, link: item.url },
    });
    await ctx.db.patch(item._id, { taskId, read: true });
    await mirrorCanvasRows(ctx, [item]);
    await nudgePush(ctx);
    return { taskId: taskId! };
  },
});

/**
 * Upserts what a provider reported, keyed by provider + "<accountId>:<externalId>". Content is
 * refreshed; read, archived, taskId and createdAt are left alone, and archived items stay archived.
 */
export const upsert = internalMutation({
  args: {
    provider,
    connectionId: v.id('connections'),
    accountId: v.string(),
    items: v.array(v.object({
      externalId: v.string(),
      kind: inboxKind,
      title: v.string(),
      body: v.string(),
      author: v.string(),
      authorAvatar: v.optional(v.string()),
      context: v.string(),
      url: v.string(),
      createdAt: v.number(),
      images: v.optional(v.array(inboxImage)),
      due: v.optional(v.string()),
      section: v.optional(v.string()),
      comments: v.optional(v.array(inboxComment)),
    })),
  },
  handler: async (ctx, { provider: p, connectionId, accountId, items }): Promise<number> => {
    if (!(await ctx.db.get(connectionId))) return 0;
    let added = 0;
    for (const item of items) {
      const externalId = `${accountId}:${item.externalId}`;
      const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', p).eq('externalId', externalId)).unique();
      if (!old) {
        await ctx.db.insert('inbox', { ...item, provider: p, connectionId, externalId, read: false, archived: false });
        await nudgePush(ctx);
        added++;
        continue;
      }
      if (old.archived) continue;
      const { createdAt: _, externalId: __, ...content } = item;
      const changed = Object.entries(content).some(([k, val]) => JSON.stringify(old[k as keyof typeof old]) !== JSON.stringify(val));
      if (changed || (old.authorAvatar && !content.authorAvatar) || (old.images && !content.images)) {
        for (const img of old.images ?? []) if (!content.images?.some((i) => i.storageId === img.storageId)) await ctx.storage.delete(img.storageId);
        await ctx.db.patch(old._id, { ...content, authorAvatar: content.authorAvatar, images: content.images });
      }
    }
    return added;
  },
});

/**
 * One item per message or comment of yours that others reacted to. A reaction the item doesn't have yet
 * brings it back unread, on top, led by whoever added it; removed reactions and edits update it quietly,
 * and archived items stay archived. `quiet` (the first sync that looks at reactions) records what is
 * already there as read, at the message's own time, so turning this on doesn't flood the Inbox.
 */
export const upsertReactions = internalMutation({
  args: {
    provider,
    connectionId: v.id('connections'),
    accountId: v.string(),
    quiet: v.boolean(),
    items: v.array(v.object({ externalId: v.string(), title: v.string(), body: v.string(), context: v.string(), url: v.string(), postedAt: v.number(), reactions: v.array(inboxReaction) })),
  },
  handler: async (ctx, { provider: p, connectionId, accountId, quiet, items }): Promise<number> => {
    if (!(await ctx.db.get(connectionId))) return 0;
    let changed = 0;
    for (const { postedAt, reactions, externalId: id, ...item } of items) {
      if (!reactions.some((r) => r.by.length)) continue;
      const externalId = `${accountId}:${id}`;
      const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', p).eq('externalId', externalId)).unique();
      if (old?.archived) continue;
      const fresh = newReactions(old?.reactions ?? [], reactions), people = reactors(reactions);
      const lead = fresh[fresh.length - 1]?.person ?? (old ? labelLead(old.author, reactions) : undefined) ?? people[people.length - 1]?.name;
      const content = { ...item, kind: 'reaction' as const, reactions, author: reactorLabel(reactions, lead), authorAvatar: people.find((r) => r.name === lead)?.avatar };
      if (!old) {
        await ctx.db.insert('inbox', { ...content, provider: p, connectionId, externalId, createdAt: quiet ? postedAt : Date.now(), read: quiet, archived: false });
        if (!quiet) await nudgePush(ctx);
        changed++;
        continue;
      }
      if (fresh.length && !quiet) {
        await ctx.db.patch(old._id, { ...content, read: false, createdAt: Date.now(), snoozedUntil: undefined });
        await nudgePush(ctx);
        changed++;
        continue;
      }
      if (Object.entries(content).some(([k, val]) => JSON.stringify(old[k as keyof typeof old]) !== JSON.stringify(val))) await ctx.db.patch(old._id, content);
    }
    return changed;
  },
});

/** What sync already holds for these items, so it copies each Slack image into storage once. */
const dmInput = v.object({
  externalId: v.string(),
  kind: inboxKind,
  title: v.string(),
  body: v.string(),
  author: v.string(),
  authorAvatar: v.optional(v.string()),
  context: v.string(),
  url: v.string(),
  createdAt: v.number(),
  images: v.optional(v.array(inboxImage)),
});

/** Just before `ts`, so the message at `ts` and everything after it count as new. */
const justBefore = (ts: string) => (Number(ts) - 0.000001).toFixed(6);

/**
 * A DM conversation is one item that each new message from someone else brings back: unread, unarchived,
 * on top, showing that message. Messages already shown (by time) change nothing, so the live event and the
 * fallback sync can both deliver the same one.
 */
export const upsertDm = internalMutation({
  args: { connectionId: v.id('connections'), accountId: v.string(), dms: v.array(v.object({ ts: v.string(), item: dmInput })) },
  handler: async (ctx, { connectionId, accountId, dms }): Promise<number> => {
    if (!(await ctx.db.get(connectionId))) return 0;
    let changed = 0;
    for (const { ts, item } of dms) {
      const externalId = `${accountId}:${item.externalId}`;
      const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').eq('externalId', externalId)).unique();
      if (!old) {
        await ctx.db.insert('inbox', { ...item, provider: 'slack', connectionId, externalId, read: false, archived: false, threadSeen: justBefore(ts) });
        await nudgePush(ctx);
        changed++;
        continue;
      }
      if (item.createdAt <= old.createdAt || (old.threadSeen && Number(old.threadSeen) >= Number(ts))) continue;
      for (const img of old.images ?? []) if (!item.images?.some((i) => i.storageId === img.storageId)) await ctx.storage.delete(img.storageId);
      const caughtUp = old.read || old.archived;
      await ctx.db.patch(old._id, { ...item, externalId, authorAvatar: item.authorAvatar, images: item.images, read: false, archived: false, snoozedUntil: undefined, threadSeen: caughtUp ? justBefore(ts) : old.threadSeen ?? justBefore(ts) });
      await nudgePush(ctx);
      changed++;
    }
    return changed;
  },
});

/** You wrote in a DM conversation (in Slack or Kepler), so everything before it is read. */
export const dmAnswered = internalMutation({
  args: { accountId: v.string(), channel: v.string(), ts: v.string() },
  handler: async (ctx, { accountId, channel, ts }) => {
    const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').eq('externalId', `${accountId}:${channel}:${slack.DM}`)).unique();
    if (!old || old.createdAt > Number(ts) * 1000) return;
    await ctx.db.patch(old._id, { read: true, ...(old.threadSeen && Number(old.threadSeen) >= Number(ts) ? {} : { threadSeen: ts }) });
    await nudgePush(ctx);
  },
});

export const stored = internalQuery({
  args: { provider, externalIds: v.array(v.string()) },
  handler: async (ctx, { provider: p, externalIds }): Promise<Pick<Doc<'inbox'>, 'externalId' | 'archived' | 'images'>[]> => {
    const out = [];
    for (const externalId of externalIds) {
      const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', p).eq('externalId', externalId)).unique();
      if (old) out.push({ externalId, archived: old.archived, images: old.images });
    }
    return out;
  },
});

export const get = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<Doc<'inbox'> | null> => {
    const iid = ctx.db.normalizeId('inbox', id);
    return iid && ctx.db.get(iid);
  },
});

async function itemAndToken(ctx: ActionCtx, id: string) {
  const item = await ctx.runQuery(internal.inbox.get, { id });
  if (!item) throw new ConvexError('This inbox item no longer exists');
  const c = await ctx.runQuery(internal.integrations.getConnection, { id: item.connectionId });
  if (!c) throw new ConvexError('This account is no longer connected');
  return { item, c, token: await accessToken(ctx, c) };
}

/** A refusal that carries a provider code (the agent's chat_not_found…) reaches the apps as { code, message }, so they can act on the code. */
const asConvexError = (e: unknown) =>
  e instanceof ConvexError ? e : e instanceof ProviderError && e.code ? new ConvexError({ code: e.code, message: e.message }) : new ConvexError(e instanceof Error ? e.message : String(e));
const person = v.object({ id: v.string(), name: v.string() });

/**
 * Replies as the user: in the Slack message's thread, or as a comment on the Asana task. "@Name" for each of `mentions` becomes a real mention.
 * Slack returns the thread as it now stands so the reply shows at once; an Asana comment is added to the item's comments.
 */
/** Where reply attachments wait between the app's upload and the provider's; `reply` deletes them either way. */
export const uploadUrl = userMutation({
  args: {},
  handler: async (ctx) => ctx.storage.generateUploadUrl(),
});

const MAX_FILE = 25 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Slack shares an upload into the conversation a moment after it completes, so the reply looks for it this many times, a second apart. */
const UPLOAD_POLLS = 8;

export const reply = userAction({
  args: { id: v.string(), text: v.string(), mentions: v.optional(v.array(person)), files: v.optional(v.array(v.object({ storageId: v.id('_storage'), name: v.string() }))), requestId: v.optional(v.string()), attachments: v.optional(v.array(v.object({ uploadId: v.string() }))), quick: v.optional(v.boolean()), ...linkWindow },
  handler: async (ctx, { id, text, mentions = [], files = [], requestId, attachments = [], quick, window }): Promise<slack.ThreadMessage[] | null> => {
    const body = text.trim();
    if (!body && !files.length && !attachments.length) return null;
    try {
      const blobs: { name: string; blob: Blob }[] = [];
      for (const f of files.slice(0, 10)) {
        const blob = await ctx.storage.get(f.storageId);
        if (!blob) throw new Error(`${f.name} didn’t upload. Try attaching it again.`);
        if (blob.size > MAX_FILE) throw new Error(`${f.name} is over 25 MB`);
        blobs.push({ name: f.name, blob });
      }
      const { item, c, token } = await itemAndToken(ctx, id);
      await ctx.runMutation(internal.inbox.markRead, { id });
      if (item.provider === 'slack') {
        const to = slack.replyTarget(item.externalId, item.url);
        if (!to) throw new Error('Can’t tell which Slack thread this came from');
        const meta = c.meta as SlackMeta | undefined;
        if (blobs.length) {
          const since = Date.now() / 1000 - 10;
          await slack.upload(slack.direct(token), to, body, blobs, mentions);
          let messages: slack.ThreadMessage[] = [];
          for (let i = 0; i < UPLOAD_POLLS; i++) {
            if (i) await new Promise((r) => setTimeout(r, 1000));
            messages = await conversation(ctx, token, item, c, lifetimeFor(window)).catch(() => messages);
            if (messages.some((m) => m.mine && m.files && Number(m.ts) > since)) break;
          }
          const mine = messages.filter((m) => m.mine).pop();
          if (mine) await ctx.runMutation(internal.inbox.markSeen, { id, ts: mine.ts });
          return messages;
        }
        const ts = await slack.reply(slack.direct(token), to, body, mentions);
        const me = slack.selfOf(meta);
        const posted: slack.ThreadMessage = { ts, author: me?.name || 'You', ...(me?.avatar ? { authorAvatar: me.avatar } : {}), text: body, files: 0, mine: true, ...(slack.canEdit(c.scope) ? { editable: true } : {}) };
        if (quick) {
          await ctx.runMutation(internal.inbox.markSeen, { id, ts });
          return [posted];
        }
        const messages = await conversation(ctx, token, item, c, lifetimeFor(window), to.threadTs ?? (item.kind === 'dm' ? undefined : ts)).catch(() => [] as slack.ThreadMessage[]);
        if (!messages.some((m) => m.ts === ts)) messages.push(posted);
        await ctx.runMutation(internal.inbox.markSeen, { id, ts });
        return messages;
      }
      if (item.provider === CANVAS) {
        if (!item[CANVAS]) throw new Error(`Can’t tell which ${CANVAS_NAME} chat this came from`);
        if (blobs.length) throw new Error(`${CANVAS_NAME} replies take attachments uploaded to ${CANVAS_NAME}, not through kepler`);
        const problem = sendProblem(body, attachments);
        if (problem) throw new Error(problem);
        const saved = await ctx.runMutation(internal.inbox.saveCanvasSend, { id, requestId: requestId ?? crypto.randomUUID(), text: body, files: attachments });
        if (!saved) return null;
        const outcome = await attemptCanvasSend(ctx, saved.id, saved.attempt);
        if (outcome?.kind !== 'failed') return null;
        await ctx.runMutation(internal.inbox.dropSend, { id: saved.id });
        throw new ProviderError(outcome.error, 400, outcome.code);
      }
      if (item.provider === 'asana') {
        const gid = asana.taskGid(item.externalId, item.url);
        if (!gid) throw new Error('Can’t tell which Asana task this came from');
        for (const f of blobs) await asana.attach(token, gid, f.name, f.blob);
        if (body) await ctx.runMutation(internal.inbox.addComment, { id, comment: await asana.reply(asana.direct(token), gid, body, mentions) });
      }
      return null;
    } catch (e) {
      throw asConvexError(e);
    } finally {
      for (const f of files) await ctx.storage.delete(f.storageId).catch(() => undefined);
    }
  },
});

export const addComment = internalMutation({
  args: { id: v.string(), comment: inboxComment },
  handler: async (ctx, { id, comment }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (item) await ctx.db.patch(item._id, { comments: [...(item.comments ?? []), comment].slice(-5) });
  },
});

async function seen(ctx: MutationCtx, id: string, ts: string) {
  const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
  if (item && !(item.threadSeen && Number(item.threadSeen) >= Number(ts))) await ctx.db.patch(item._id, { threadSeen: ts });
}

/** Replying to or reacting on an item means you've seen it. */
export const markRead = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (item && !item.read) {
      await ctx.db.patch(item._id, { read: true });
      await nudgePush(ctx);
    }
    return null;
  },
});

/** Records the newest thread message the user has seen; it only moves forward. */
export const seeThread = userMutation({
  args: { id: v.string(), ts: v.string() },
  handler: async (ctx, { id, ts }) => {
    await seen(ctx, id, ts);
    return null;
  },
});

/** The Slack connection a Kepler Agent message goes out on, with Kepler's own token for it; one without a token can't send. */
export async function ownSlack(ctx: ActionCtx): Promise<{ c: Doc<'connections'>; token: string }> {
  const rows = await ctx.runQuery(internal.inbox.slackConnections, {});
  const c = rows.find((r) => r.accessToken) ?? rows[0];
  if (!c) throw new ConvexError('Connect Slack in Settings → Integrations first');
  if (!c.accessToken) throw new ConvexError('Connect your Slack app in Settings → Integrations to send from kepler');
  return { c, token: await accessToken(ctx, c) };
}

export const markSeen = internalMutation({
  args: { id: v.string(), ts: v.string() },
  handler: async (ctx, { id, ts }) => seen(ctx, id, ts),
});

/**
 * The Slack channels you're in, for the composers' # picker (src/shared/channelTags.ts): the same list sendSlack
 * resolves a tagged channel in, on the connection it sends from. Private ones need groups:read; a connection granted
 * without it, or one Slack refuses it for, lists public channels only and says so with `noPrivate`. No Slack
 * connection with a token of its own lists nothing. The apps keep the list (src/shared/slackChannels.ts), so typing
 * after # never calls this.
 */
export const slackChannels = userAction({
  args: {},
  handler: async (ctx): Promise<ChannelList> => {
    const c = (await ctx.runQuery(internal.inbox.slackConnections, {})).find((r) => r.accessToken);
    if (!c) return { channels: [] };
    try {
      const s = slack.direct(await accessToken(ctx, c));
      const granted = c.scope ? c.scope.split(/[ ,]+/) : null;
      let withPrivate = !granted || granted.includes('groups:read');
      const list = await slack.channels(s, withPrivate).catch((e: unknown) => {
        if (!withPrivate || !(e instanceof ProviderError) || !/missing_scope/.test(e.message)) throw e;
        withPrivate = false;
        return slack.channels(s, false);
      });
      return compact({ channels: list.map((t): Channel => compact({ id: t.id, name: t.name, private: t.private })), noPrivate: withPrivate ? undefined : true });
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/** Who can be @mentioned in a reply to this item: the Slack workspace's people and bots, or the Asana workspaces' members. */
export const people = userAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<{ id: string; name: string; avatar?: string }[]> => {
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      if (item.provider === 'slack') return await slack.people(slack.direct(token), true);
      if (item.provider === 'asana') return await asana.people(asana.direct(token), (c.meta as AsanaMeta | undefined)?.workspaces ?? []);
      return [];
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/** Who a task can be given to: everyone in the connected Slack workspace and its shared channels, each workspace once. */
export const owners = userAction({
  args: {},
  handler: async (ctx): Promise<{ id: string; name: string; avatar?: string }[]> => {
    try {
      const out = new Map<string, { id: string; name: string; avatar?: string }>();
      for (const c of await ctx.runQuery(internal.inbox.slackConnections, {})) for (const p of await slack.everyone(slack.direct(await accessToken(ctx, c)))) if (!out.has(p.id)) out.set(p.id, p);
      return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/** How a Slack item's messages link out and load files. */
function context(item: Doc<'inbox'>, c: Doc<'connections'>, channel: string, lifetime: Lifetime): slack.MessageContext {
  let base = '';
  try {
    base = new URL(item.url).origin;
  } catch {
    base = '';
  }
  return { base, channel, sign: signer(c._id, lifetime), emoji: slack.customEmojiOf(c.meta as SlackMeta | undefined), canEdit: slack.canEdit(c.scope) };
}

/** The conversation around a Slack item: the thread (just the message when it has no replies), or a DM's latest messages unless its newest message was in a thread. */
async function conversation(ctx: ActionCtx, token: string, item: Doc<'inbox'>, c: Doc<'connections'>, lifetime: Lifetime, threadTs?: string): Promise<slack.ThreadMessage[]> {
  const to = slack.replyTarget(item.externalId, item.url);
  if (!to) return [];
  const meta = c.meta as SlackMeta | undefined;
  const cx = context(item, c, to.channel, lifetime);
  const s = slack.direct(token);
  const value = item.kind === 'dm' && !(threadTs ?? to.threadTs)
    ? await slack.history(s, to.channel, meta?.users ?? {}, meta?.userId, cx)
    : await slack.thread(s, { channel: to.channel, threadTs: threadTs ?? to.threadTs ?? '' }, meta?.users ?? {}, meta?.userId, cx);
  const learned = Object.fromEntries(Object.entries(value.users).filter(([id]) => !meta?.users?.[id]));
  if (Object.keys(learned).length) await ctx.runMutation(internal.integrations.rememberSlackUsers, { id: c._id, users: learned });
  return value.messages;
}

/** The last messages of an item's Slack conversation as short lines for Kepler Agent; empty when it isn't Slack or Slack won't say. */
export async function threadLines(ctx: ActionCtx, id: string, me?: string): Promise<string[]> {
  try {
    const { item, c, token } = await itemAndToken(ctx, id);
    if (item.provider !== 'slack') return [];
    return (await conversation(ctx, token, item, c, 'window')).slice(-12).map((m) => `${m.mine ? callName(me) : m.author}: ${m.text.replace(/\s+/g, ' ').slice(0, 400)}`);
  } catch {
    return [];
  }
}

/** The Slack conversation an item sits in, oldest first, or null when it isn't Slack or Slack lacks the history scopes. */
export const thread = userAction({
  args: { id: v.string(), ...linkWindow },
  handler: async (ctx, { id, window }): Promise<slack.ThreadMessage[] | null> => {
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      if (item.provider !== 'slack') return null;
      const messages = await conversation(ctx, token, item, c, lifetimeFor(window));
      return messages.length ? messages : null;
    } catch (e) {
      if (e instanceof Error && /missing_scope|not_in_channel|channel_not_found/.test(e.message)) return null;
      throw asConvexError(e);
    }
  },
});

/** The Slack DM rows that don't picture who they're from, for backfillDmAuthors. */
export const unnamedDms = internalQuery({
  args: {},
  handler: async (ctx): Promise<Id<'inbox'>[]> =>
    (await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack')).collect()).filter((r) => r.kind === 'dm' && !r.authorAvatar).map((r) => r._id),
});

/**
 * Names the person on each Slack DM row stored before Kepler could (a Slack Connect user users.info can't read showed as
 * "Slack"): one conversation read per row, no text kept. Run once with `npx convex run inbox:backfillDmAuthors`.
 */
export const backfillDmAuthors = internalAction({
  args: {},
  handler: async (ctx): Promise<{ id: string; was: string; now: string | null }[]> => {
    const out = [];
    for (const id of await ctx.runQuery(internal.inbox.unnamedDms, {})) {
      const { item, c, token } = await itemAndToken(ctx, id);
      const to = slack.replyTarget(item.externalId, item.url);
      const meta = c.meta as SlackMeta | undefined;
      const found = to && meta?.userId ? await slack.dmAuthor(slack.direct(token), meta, to.channel, to.threadTs).catch(() => null) : null;
      const better = found && found.author !== 'Slack' && (found.author !== item.author || found.authorAvatar);
      if (better) await ctx.runMutation(internal.inbox.threadAuthor, { id, author: found.author, authorAvatar: found.authorAvatar });
      out.push({ id, was: item.author, now: better ? found.author : null });
    }
    return out;
  },
});

/** Adds or removes your reaction on one message of the item's conversation and returns the conversation. */
export const react = userAction({
  args: { id: v.string(), ts: v.string(), name: v.string(), on: v.boolean(), ...linkWindow },
  handler: async (ctx, { id, ts, name, on, window }): Promise<slack.ThreadMessage[]> => {
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      const to = item.provider === 'slack' && slack.replyTarget(item.externalId, item.url);
      if (!to) throw new Error('Reactions work on Slack messages');
      await slack.react(slack.direct(token), to.channel, ts, name, on);
      await ctx.runMutation(internal.inbox.markRead, { id });
      return await conversation(ctx, token, item, c, lifetimeFor(window));
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/**
 * Checks that `message` (a Slack ts or an Asana comment's story gid) is the connected account's own: posted by its
 * Slack user, or written by its Asana user. Returns what an edit needs to keep the message's existing @mentions.
 */
async function ownMessage(token: string, item: Doc<'inbox'>, c: Doc<'connections'>, message: string): Promise<{ channel?: string; mentions: { id: string; name: string }[] }> {
  if (item.provider === 'slack') {
    const to = slack.replyTarget(item.externalId, item.url);
    if (!to) throw new Error('Can’t tell which Slack conversation this came from');
    if (!slack.canEdit(c.scope)) throw new Error(slack.EDIT_SCOPE_HINT);
    const meta = c.meta as SlackMeta | undefined;
    const raw = await slack.message(slack.direct(token), to.channel, message);
    if (!raw) throw new Error('That message is already gone from Slack');
    if (!slack.ownMessage(raw, meta?.userId)) throw new Error('You can only change your own messages');
    return { channel: to.channel, mentions: slack.mentionsIn(raw.text, meta?.users ?? {}) };
  }
  if (item.provider === 'asana') {
    const s = await asana.story(token, message);
    if (!asana.ownComment(s, (c.meta as AsanaMeta | undefined)?.userGid)) throw new Error('You can only change your own comments');
    return { mentions: asana.mentionsIn(s.html_text) };
  }
  throw new Error('Only Slack messages and Asana comments can be changed');
}

/**
 * Edits one of your own messages: a Slack message of the item's conversation (chat.update) or your comment on the
 * Asana task (its story). Existing @mentions stay mentions, `mentions` adds any you picked. Slack returns the
 * conversation as it now stands; Asana's comment is updated on the item.
 */
export const editMessage = userAction({
  args: { id: v.string(), message: v.string(), text: v.string(), mentions: v.optional(v.array(person)), ...linkWindow },
  handler: async (ctx, { id, message, text, mentions = [], window }): Promise<slack.ThreadMessage[] | null> => {
    const body = text.trim();
    try {
      if (!body) throw new Error('A message can’t be empty. Delete it instead.');
      const { item, c, token } = await itemAndToken(ctx, id);
      const own = await ownMessage(token, item, c, message);
      if (item.provider === 'slack') {
        await slack.update(slack.direct(token), own.channel!, message, body, [...own.mentions, ...mentions]);
        await ctx.runMutation(internal.inbox.messageChanged, { id, ts: message, text: body });
        return await conversation(ctx, token, item, c, lifetimeFor(window)).catch(() => null);
      }
      const now = await asana.editComment(token, message, body, [...own.mentions, ...mentions]);
      await ctx.runMutation(internal.inbox.commentChanged, { id, gid: message, text: now });
      return null;
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/** Deletes one of your own messages (Slack chat.delete) or comments (the Asana story), after the same check as editMessage. */
export const deleteMessage = userAction({
  args: { id: v.string(), message: v.string(), ...linkWindow },
  handler: async (ctx, { id, message, window }): Promise<slack.ThreadMessage[] | null> => {
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      const own = await ownMessage(token, item, c, message);
      if (item.provider === 'slack') {
        await slack.remove(slack.direct(token), own.channel!, message);
        await ctx.runMutation(internal.inbox.messageChanged, { id, ts: message });
        return await conversation(ctx, token, item, c, lifetimeFor(window)).catch(() => null);
      }
      await asana.deleteComment(token, message);
      await ctx.runMutation(internal.inbox.commentChanged, { id, gid: message });
      return null;
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/**
 * Keeps the item in step with an edited (`text`) or deleted Slack message straight away; the next sync reconciles it
 * with Slack anyway. An item about that message (a reaction to yours) takes the new text, or is archived with it.
 */
export const messageChanged = internalMutation({
  args: { id: v.string(), ts: v.string(), text: v.optional(v.string()) },
  handler: async (ctx, { id, ts, text }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (!item) return null;
    if (slack.messageTs(item.externalId) === ts) await ctx.db.patch(item._id, text === undefined ? { archived: true } : { body: text, title: clip(text, 140) || item.title });
    else if (item.latest?.ts === ts && text !== undefined) await ctx.db.patch(item._id, { latest: { ...item.latest, text } });
    return null;
  },
});

/** The same for an Asana comment on the item: new text marked edited, or gone. */
export const commentChanged = internalMutation({
  args: { id: v.string(), gid: v.string(), text: v.optional(v.string()) },
  handler: async (ctx, { id, gid, text }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (!item?.comments?.some((cm) => cm.gid === gid)) return null;
    await ctx.db.patch(item._id, { comments: text === undefined ? item.comments.filter((cm) => cm.gid !== gid) : item.comments.map((cm) => (cm.gid === gid ? { ...cm, text, edited: true } : cm)) });
    return null;
  },
});

/** The workspace's custom emoji as [name, image] pairs, for the reaction picker and :name: codes in messages. */
export const emojiList = userAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<slack.EmojiPairs> => {
    const { c } = await itemAndToken(ctx, id);
    return [...slack.customEmojiOf(c.meta as SlackMeta | undefined)];
  },
});

/** emojiList as a name → image record, for app builds from before it; a name a Convex object key can't hold (such as "jä") is left out. */
export const emoji = userAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<Record<string, string>> => {
    const { c } = await itemAndToken(ctx, id);
    return Object.fromEntries([...slack.customEmojiOf(c.meta as SlackMeta | undefined)].filter(([name]) => slack.storableKey(name)));
  },
});

/** Links a task made from this item (in the task composer) and marks the item read. */
export const setTask = userMutation({
  args: { id: v.string(), taskId: v.string() },
  handler: async (ctx, { id, taskId }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (item) await ctx.db.patch(item._id, { taskId, read: true });
    await mirrorCanvasRows(ctx, [item]);
    await nudgePush(ctx);
    return null;
  },
});
export const slackConnections = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', 'slack')).collect(),
});

/**
 * The item through which Kepler follows a Slack thread, the way the sync's followThreads does: the newest unarchived
 * mention or thread item of the last FOLLOW_FOR in that thread, or null when Kepler doesn't follow it.
 */
export async function followedThread(ctx: QueryCtx, accountId: string, channel: string, threadTs: string): Promise<Id<'inbox'> | null> {
  const prefix = `${accountId}:${channel}:`, since = Date.now() - slack.FOLLOW_FOR;
  const rows = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').gte('externalId', prefix).lt('externalId', `${accountId}:${channel};`)).collect();
  const hits = rows.filter((i) => (i.kind === 'mention' || i.kind === 'thread') && !i.archived && i.createdAt >= since && slack.replyTarget(i.externalId, i.url)?.threadTs === threadTs);
  return hits.sort((a, b) => Number(slack.messageTs(b.externalId)) - Number(slack.messageTs(a.externalId)))[0]?._id ?? null;
}

/** Recent Slack mentions, newest first; the sync follows each thread once, through its newest mention. */
export const followed = internalQuery({
  args: { connectionId: v.id('connections'), since: v.number() },
  handler: async (ctx, { connectionId, since }) =>
    (await ctx.db.query('inbox').withIndex('by_connection', (q) => q.eq('connectionId', connectionId)).collect())
      .filter((i) => (i.kind === 'mention' || i.kind === 'thread') && !i.archived && i.createdAt >= since)
      .sort((a, b) => Number(b.externalId.split(':').pop()) - Number(a.externalId.split(':').pop()))
      .slice(0, 25),
});

/** Whether the item's pane already showed you the thread reply at `ts` (seeThread), so it isn't news. */
const seenReply = (item: Doc<'inbox'>, ts: string) => !!item.threadSeen && Number(item.threadSeen) >= Number(ts);

/**
 * Someone else replied in a thread you were mentioned in: the item comes back as unread, moved up to the reply's
 * time, with the reply as its preview. A reply that is itself a mention of you is already its own item, so it's skipped.
 * A reply you've already seen (the open item showed it while the sync was reading Slack) only updates the preview.
 */
export const threadReply = internalMutation({
  args: { id: v.id('inbox'), latest: v.object({ ts: v.string(), author: v.string(), authorAvatar: v.optional(v.string()), text: v.string() }) },
  handler: async (ctx, { id, latest }) => {
    const item = await ctx.db.get(id);
    if (!item || item.archived) return null;
    const at = Math.round(Number(latest.ts) * 1000);
    const own = (await ctx.db.query('inbox').withIndex('by_created', (q) => q.gte('createdAt', at - 60_000)).collect()).some((i) => i._id !== id && i.externalId.endsWith(`:${latest.ts}`));
    // Replies from before Kepler followed this thread are recorded quietly, so turning this on doesn't resurface old threads.
    const stale = at < Date.now() - 20 * 60_000;
    if (own || stale || seenReply(item, latest.ts)) return ctx.db.patch(id, { latest: { ...latest, text: latest.text.slice(0, 500) } });
    await ctx.db.patch(id, { latest: { ...latest, text: latest.text.slice(0, 500) }, read: false, createdAt: Math.max(item.createdAt, at), snoozedUntil: undefined });
    await nudgePush(ctx);
    return null;
  },
});

export const threadAuthor = internalMutation({
  args: { id: v.id('inbox'), author: v.string(), authorAvatar: v.optional(v.string()) },
  handler: async (ctx, { id, author, authorAvatar }) => {
    const item = await ctx.db.get(id);
    if ((item?.kind === 'thread' || item?.kind === 'dm') && !item.archived && (item.author !== author || item.authorAvatar !== authorAvatar)) {
      await ctx.db.patch(id, { author, authorAvatar });
    }
    return null;
  },
});

/** A thread you've participated in enters the Inbox only after someone else replies; one you've already seen stays read. */
export const authoredThreadReply = internalMutation({
  args: {
    connectionId: v.id('connections'), accountId: v.string(), channel: v.string(), ts: v.string(),
    title: v.string(), author: v.string(), authorAvatar: v.optional(v.string()), context: v.string(), url: v.string(),
    latest: v.object({ ts: v.string(), author: v.string(), authorAvatar: v.optional(v.string()), text: v.string() }),
  },
  handler: async (ctx, { connectionId, accountId, channel, ts, title, author, authorAvatar, context, url, latest }) => {
    const externalId = `${accountId}:${channel}:${ts}`;
    const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').eq('externalId', externalId)).unique();
    if (old?.archived) return null;
    if (old) {
      if (old.author !== author || old.authorAvatar !== authorAvatar) await ctx.db.patch(old._id, { author, authorAvatar });
      if (Number(latest.ts) * 1000 < Date.now() - 20 * 60_000) return null;
      if (Number(latest.ts) <= Math.max(Number(ts), Number(old.latest?.ts ?? 0))) return null;
      if (seenReply(old, latest.ts)) return ctx.db.patch(old._id, { latest }).then(() => null);
      await ctx.db.patch(old._id, { latest, read: false, createdAt: Math.max(old.createdAt, Math.round(Number(latest.ts) * 1000)) });
      await nudgePush(ctx);
      return null;
    }
    if (Number(latest.ts) * 1000 < Date.now() - 20 * 60_000) return null;
    const duplicate = (await ctx.db.query('inbox').withIndex('by_created', (q) => q.gte('createdAt', Math.round(Number(latest.ts) * 1000) - 60_000)).collect())
      .some((i) => i.connectionId === connectionId && i.externalId.endsWith(`:${latest.ts}`));
    if (duplicate) return null;
    await ctx.db.insert('inbox', {
      provider: 'slack', connectionId, externalId, kind: 'thread', title: title.slice(0, 140), body: title,
      author, authorAvatar, context, url, latest, createdAt: Math.round(Number(latest.ts) * 1000), read: false, archived: false,
    });
    await nudgePush(ctx);
    return null;
  },
});

/**
 * Sync polls every 30 s for a turn's first five minutes; a longer run's end arrives with the regular 2-minute sync,
 * or within seconds while an Agents screen is open (it polls on its own).
 */
const FAST_POLL_WINDOW = 5 * 60_000;

/**
 * Upserts agent turns, one item per turn. A newer event (a different eventId) replaces the item and
 * brings it back unread and unarchived, except a stale "started" never replaces a finished turn.
 * Working items arrive read, so a running turn doesn't count toward the badge until it ends.
 * The agent runs one session per teammate, so a turn still working in an older session than the newest event's
 * was cut off by that session's stop, which sends no terminal event: it ends here and the drift is logged.
 * Returns the turns still running, so sync knows to poll quickly and which to check against the agent's sessions
 * (`check`: no event or session check has confirmed it running for LIVE_CHECK).
 */
export const upsertCanvas = internalMutation({
  args: {
    connectionId: v.id('connections'),
    accountId: v.string(),
    items: v.array(v.object({
      externalId: v.string(),
      kind: inboxKind,
      title: v.string(),
      body: v.string(),
      author: v.string(),
      context: v.string(),
      url: v.string(),
      createdAt: v.number(),
      [CANVAS]: canvasFields,
    })),
    queue: v.optional(v.array(queueOp)),
    /** The requestIds of the `user` events this read saw, so the outbox can settle the replies they confirm. */
    sent: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { connectionId, accountId, items, queue = [], sent = [] }): Promise<{ id: Id<'inbox'>; recent: boolean; check: boolean }[]> => {
    if (!(await ctx.db.get(connectionId))) return [];
    const fresh = new Set<string>(), queued: (Doc<'inbox'> | undefined)[] = [];
    for (const item of items) {
      const externalId = `${accountId}:${item.externalId}`;
      const old = await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS).eq('externalId', externalId)).unique();
      if (!old) fresh.add(item[CANVAS].turnId);
      if (!old) {
        await ctx.db.insert('inbox', { ...item, provider: CANVAS, connectionId, externalId, read: item.kind === 'working', archived: false });
        if (item.kind !== 'working') await nudgePush(ctx);
        continue;
      }
      const attachments = canvasAgent.mergeAttachments(old[CANVAS]?.attachments, item[CANVAS].attachments);
      const more = attachments.length > (old[CANVAS]?.attachments?.length ?? 0);
      if (old[CANVAS]?.eventId === item[CANVAS].eventId || (item.kind === 'working' && old.kind !== 'working')) {
        if (more && old[CANVAS]) await ctx.db.patch(old._id, { [CANVAS]: { ...old[CANVAS], attachments } });
        continue;
      }
      await ctx.db.patch(old._id, {
        ...item,
        externalId,
        [CANVAS]: { ...item[CANVAS], ...(attachments.length ? { attachments } : {}), answeredAt: item[CANVAS].answeredAt ?? old[CANVAS]?.answeredAt, startedAt: old[CANVAS]?.startedAt ?? (old.kind === 'working' ? old.createdAt : undefined) ?? item[CANVAS].startedAt, answers: old[CANVAS]?.answers },
        read: item.kind === 'working' ? old.read : false,
        archived: false,
      });
      if (item.kind !== 'working') await nudgePush(ctx);
    }
    await reconcileOutbox(ctx, connectionId, new Set(queue.flatMap((op) => (op.kind === 'queued' ? [op.requestId] : []))), sent);
    if (queue.some((op) => op.kind === 'queued' || fresh.has(op.turnId))) {
      const rows = await queueRows(ctx, connectionId, queue);
      for (const [rowId, comments] of canvasAgent.applyQueue(rows, queue, fresh)) {
        await ctx.db.patch(rowId, { comments });
        queued.push(rows.find((r) => r._id === rowId));
      }
    }
    await reconcileStarts(ctx, accountId);
    const now = Date.now();
    const recent = await ctx.db.query('inbox').withIndex('by_connection', (q) => q.eq('connectionId', connectionId).gt('createdAt', now - TURN_LIMIT)).collect();
    const latest = recent.reduce<(typeof recent)[number] | undefined>((a, i) => (i[CANVAS]?.sessionId && (!a || i.createdAt > a.createdAt) ? i : a), undefined);
    const session = latest?.[CANVAS]?.sessionId;
    const since = Math.min(...recent.filter((i) => i[CANVAS]?.sessionId === session).map((i) => i[CANVAS]?.startedAt ?? i.createdAt));
    const running = [], drifted: Doc<'inbox'>[] = [];
    for (const i of recent) {
      if (i.kind !== 'working' || !i[CANVAS] || i[CANVAS].endedAt || i[CANVAS].start?.reconciledAt) continue;
      if (session && i[CANVAS].sessionId && i[CANVAS].sessionId !== session && i.createdAt < since) {
        console.warn(`agent drift: turn ${i[CANVAS].turnId} in "${i.context}" was working by its events, but session ${i[CANVAS].sessionId} was replaced by ${session} at ${new Date(since).toISOString()}`);
        await ctx.db.patch(i._id, { [CANVAS]: { ...i[CANVAS], endedAt: since, endReason: 'session_replaced' } });
        drifted.push(i);
        continue;
      }
      running.push({ id: i._id, recent: (i[CANVAS].startedAt ?? i.createdAt) > now - FAST_POLL_WINDOW, check: now - Math.max(i.createdAt, i[CANVAS].liveAt ?? 0) > LIVE_CHECK });
    }
    for (const canvasId of new Set(items.map((i) => i[CANVAS].canvasId))) await mirrorCanvasChats(ctx, connectionId, canvasId);
    await mirrorCanvasRows(ctx, [...drifted, ...queued]);
    await mirrorCanvasOutbox(ctx, connectionId);
    return running;
  },
});

/** Session states that end every turn running in them; `ready` and `stop_blocked` still run, and the rest haven't started. */
const ENDED_SESSION = new Set(['stopping', 'stopped', 'failed']);
const LIVE_SESSION = new Set(['ready', 'stop_blocked']);

/**
 * Checks working turns against the agent's own session states (session_list), because a stopped or failed session
 * sends no terminal event for the turns it cut off. A turn whose session still runs is stamped liveAt; one whose
 * session ended ends with it (endedAt, and the agent's state_reason) and the drift is logged; one whose session isn't
 * listed stays as it is, and the apps call it stale once nothing has confirmed it for LIVE_LIMIT. Returns the turns it ended.
 */
export const canvasSessions = internalMutation({
  args: { ids: v.array(v.id('inbox')), sessions: v.array(v.object({ id: v.string(), state: v.string(), reason: v.optional(v.string()), stoppedAt: v.optional(v.number()) })) },
  handler: async (ctx, { ids, sessions }): Promise<Id<'inbox'>[]> => {
    const now = Date.now(), by = new Map(sessions.map((s) => [s.id, s])), ended: Id<'inbox'>[] = [], touched: Doc<'inbox'>[] = [];
    for (const id of ids) {
      const i = await ctx.db.get(id), a = i?.[CANVAS];
      const s = a?.sessionId ? by.get(a.sessionId) : undefined;
      if (!i || !a || !s || i.kind !== 'working' || a.endedAt) continue;
      if (LIVE_SESSION.has(s.state)) {
        await ctx.db.patch(i._id, { [CANVAS]: { ...a, liveAt: now } });
        touched.push(i);
      } else if (ENDED_SESSION.has(s.state)) {
        console.warn(`agent drift: turn ${a.turnId} in "${i.context}" was working by its events, but its session ${s.id} is ${s.state}${s.reason ? ` (${s.reason})` : ''}`);
        await ctx.db.patch(i._id, { [CANVAS]: { ...a, endedAt: Math.min(s.stoppedAt ?? now, now), endReason: s.reason ?? `session_${s.state}` } });
        ended.push(i._id);
        touched.push(i);
      }
    }
    await mirrorCanvasRows(ctx, touched);
    return ended;
  },
});

/**
 * After a message to the agent, the item shows it as yours until the agent's next turn replaces it. A message the agent queued may
 * already be in the chat from its `user` event (a sync ran first), so one with the same requestId isn't added again.
 */
export const canvasSent = internalMutation({
  args: { id: v.string(), text: v.string(), requestId: v.optional(v.string()) },
  handler: async (ctx, { id, text, requestId }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (item) await addSent(ctx, item, text, requestId, false);
  },
});

/** Every turn row of one agent chat, however old. */
const chatRows = (ctx: MutationCtx, connectionId: Id<'connections'>, ref: { canvasId: string; chatId: string }) =>
  ctx.db.query('inbox').withIndex('by_chat', (q) => q.eq('connectionId', connectionId).eq(`${CANVAS}.canvasId` as const, ref.canvasId).eq(`${CANVAS}.chatId` as const, ref.chatId)).collect();

/** Whether the chat shows your message with this requestId on any of its turns, however long ago it was sent. */
const hasSent = async (ctx: MutationCtx, item: Doc<'inbox'>, requestId: string) =>
  !!item[CANVAS] && (await chatRows(ctx, item.connectionId, item[CANVAS])).some((r) => r.comments?.some((c) => c.requestId === requestId));

/** Whether a reply with this requestId already landed with the agent (canvasLanded), so it must never go again. */
const hasLanded = async (ctx: MutationCtx, requestId: string) => !!(await ctx.db.query(LANDED).withIndex('by_request', (q) => q.eq('requestId', requestId)).first());

/** Your message on the item, once; `queued` when the agent's server holds it while the workspace wakes, so it reads Queued until a turn starts it. */
async function addSent(ctx: MutationCtx, item: Doc<'inbox'>, text: string, requestId: string | undefined, queued: boolean) {
  if (requestId && (await hasSent(ctx, item, requestId))) await ctx.db.patch(item._id, { read: true });
  else await ctx.db.patch(item._id, { read: true, comments: canvasAgent.keepComments([...(item.comments ?? []), compact({ author: 'You', text, createdAt: Date.now(), requestId, ...(queued ? { queued } : {}) })]) });
  await mirrorCanvasRows(ctx, [item]);
  await nudgePush(ctx);
}

/* ---------- agent outbox: a reply is saved before it's sent, and retried while the workspace wakes ---------- */

/** How long a send refused for now (the workspace starting, a 503, a timeout) is tried again before it reads Not sent. */
export const SEND_WINDOW = 5 * 60_000;
/** A try that hasn't finished this long after it was due never ran to the end (one waits up to 60 s on a waking workspace), so the sync sends it again. */
export const SEND_STUCK = 3 * 60_000;
/** The wait before the next try: 5 s at first, growing with the time already spent, at most a minute, or longer when the agent's server asks. */
const retryWait = (spent: number, after = 0) => Math.max(Math.min(Math.max(5_000, spent / 2), 60_000), Math.min(after * 1000, 2 * 60_000));

/** Why an agent reply can't go as it is, or null. */
function sendProblem(text: string, files: readonly { uploadId: string }[]): string | null {
  if (!text) return 'Write a message to go with the attachments';
  if (files.length > UPLOAD_MAX) return `${CANVAS_NAME} takes at most ${UPLOAD_MAX} attachments`;
  if (files.some((a) => !UUID.test(a.uploadId))) return 'An attachment didn’t finish uploading. Remove it and attach it again.';
  return null;
}

/**
 * Saves a reply to its chat's outbox under its requestId and returns the try to run, or null when there's nothing to
 * send: the same requestId is already on its way, already landed, or the chat already shows it. A failed one goes again with a new window,
 * under the same requestId (the agent's dedupe answers its real state) unless the agent failed it for good, which needs a new one.
 */
async function saveSend(ctx: MutationCtx, item: Doc<'inbox'>, a: { requestId: string; text: string; files: Infer<typeof canvasSendFile>[] }): Promise<{ id: Id<typeof OUTBOX>; attempt: number } | null> {
  const now = Date.now();
  const old = await ctx.db.query(OUTBOX).withIndex('by_request', (q) => q.eq('requestId', a.requestId)).unique();
  if (old?.state === 'sending') return null;
  if (old) {
    const requestId = old.code === canvasAgent.SEND_FAILED ? crypto.randomUUID() : old.requestId;
    await ctx.db.patch(old._id, { requestId, state: 'sending', error: undefined, code: undefined, since: now, dueAt: now, attempt: old.attempt + 1 });
    await mirrorCanvasOutbox(ctx, old.connectionId);
    return { id: old._id, attempt: old.attempt + 1 };
  }
  if (!item[CANVAS] || (await hasLanded(ctx, a.requestId)) || (await hasSent(ctx, item, a.requestId))) return null;
  const id = await ctx.db.insert(OUTBOX, { itemId: item._id, connectionId: item.connectionId, canvasId: item[CANVAS].canvasId, chatId: item[CANVAS].chatId, requestId: a.requestId, text: a.text, ...(a.files.length ? { files: a.files } : {}), state: 'sending', createdAt: now, since: now, attempt: 1, dueAt: now });
  await ctx.db.patch(item._id, { read: true });
  await mirrorCanvasRows(ctx, [item]);
  await mirrorCanvasOutbox(ctx, item.connectionId);
  return { id, attempt: 1 };
}

/**
 * The reply landed (sent, or queued while the workspace wakes): it leaves the outbox, is recorded in canvasLanded, and the
 * chat shows it as yours, once. A second word that it landed (the sync read its user event, then its slow try answered)
 * changes nothing.
 */
async function settleSend(ctx: MutationCtx, s: { itemId: Id<'inbox'>; text: string; requestId: string }, queued: boolean) {
  const row = await ctx.db.query(OUTBOX).withIndex('by_request', (q) => q.eq('requestId', s.requestId)).unique();
  if (row) {
    await ctx.db.delete(row._id);
    await mirrorCanvasOutbox(ctx, row.connectionId);
  }
  if (await hasLanded(ctx, s.requestId)) return;
  await ctx.db.insert(LANDED, { requestId: s.requestId, at: Date.now() });
  const item = await ctx.db.get(s.itemId);
  if (item) await addSent(ctx, item, s.text, s.requestId, queued);
}

const sendText = (row: Pick<Doc<typeof OUTBOX>, 'text' | 'files'>) => withFiles(row.text, row.files?.length ?? 0);

/**
 * Saves a reply to an agent chat and sends it from the server, so it survives the app closing, and a refusal while the
 * workspace wakes is tried again under the same requestId (deliverCanvas). Calling it again with the same requestId
 * never sends twice. Both apps draw the outbox (canvasOutbox) as your message until it lands.
 */
export const sendCanvas = userMutation({
  args: { id: v.string(), text: v.string(), requestId: v.string(), files: v.optional(v.array(canvasSendFile)) },
  handler: async (ctx, { id, text, requestId, files = [] }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (!item || item.provider !== CANVAS || !item[CANVAS]) throw new ConvexError(`Can’t tell which ${CANVAS_NAME} chat this came from`);
    const problem = sendProblem(text.trim(), files);
    if (problem) throw new ConvexError(problem);
    const saved = await saveSend(ctx, item, { requestId, text: text.trim(), files });
    if (saved) await ctx.scheduler.runAfter(0, internal.inbox.deliverCanvas, saved);
    await nudgePush(ctx);
    return null;
  },
});

/** Internal twin of the save in sendCanvas, for inbox:reply (apps built before the outbox), which then tries once itself. */
export const saveCanvasSend = internalMutation({
  args: { id: v.string(), requestId: v.string(), text: v.string(), files: v.array(canvasSendFile) },
  handler: async (ctx, { id, ...a }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    return item ? saveSend(ctx, item, a) : null;
  },
});

/** Sends a reply that reads Not sent again, with a fresh 5-minute window. */
export const retryCanvasSend = userMutation({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    const row = await ctx.db.query(OUTBOX).withIndex('by_request', (q) => q.eq('requestId', requestId)).unique();
    const item = row && (await ctx.db.get(row.itemId));
    if (!row || !item) return null;
    const saved = await saveSend(ctx, item, { requestId, text: row.text, files: row.files ?? [] });
    if (saved) await ctx.scheduler.runAfter(0, internal.inbox.deliverCanvas, saved);
    return null;
  },
});

/** Takes a reply out of the outbox (Edit, or you deleted it). One already with the agent can't be taken back, and still shows once it lands. */
export const dropCanvasSend = userMutation({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    const row = await ctx.db.query(OUTBOX).withIndex('by_request', (q) => q.eq('requestId', requestId)).unique();
    if (!row) return null;
    await ctx.db.delete(row._id);
    await mirrorCanvasOutbox(ctx, row.connectionId);
    return null;
  },
});

export const dropSend = internalMutation({
  args: { id: v.id(OUTBOX) },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row) return;
    await ctx.db.delete(id);
    await mirrorCanvasOutbox(ctx, row.connectionId);
  },
});

/** Every agent reply on its way or not sent, oldest first; the apps draw each in its chat. */
export const canvasOutbox = userQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query(OUTBOX).collect()).sort((a, b) => a.createdAt - b.createdAt),
});

export const canvasSend = internalQuery({
  args: { id: v.id(OUTBOX) },
  handler: async (ctx, { id }) => ctx.db.get(id),
});

/** One try of an outboxed reply; a stale try (the reply was retried, dropped or landed since) does nothing. */
export const deliverCanvas = internalAction({
  args: { id: v.id(OUTBOX), attempt: v.number() },
  handler: async (ctx, { id, attempt }): Promise<null> => {
    await attemptCanvasSend(ctx, id, attempt);
    return null;
  },
});

async function attemptCanvasSend(ctx: ActionCtx, id: Id<typeof OUTBOX>, attempt: number): Promise<canvasAgent.SendOutcome | null> {
  const row = await ctx.runQuery(internal.inbox.canvasSend, { id });
  if (!row || row.state !== 'sending' || row.attempt !== attempt) return null;
  const c = await ctx.runQuery(internal.integrations.getConnection, { id: row.connectionId });
  let outcome: canvasAgent.SendOutcome;
  if (!c) outcome = { kind: 'failed', error: `${CANVAS_NAME} isn’t connected any more` };
  else {
    const token = await accessToken(ctx, c).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const files = row.files?.map((f) => ({ uploadId: f.uploadId }));
    outcome = token instanceof Error ? canvasAgent.sendRefusal(token) : await canvasAgent.deliver(canvasAgent.agentOf(c, token), { canvasId: row.canvasId, chatId: row.chatId, text: row.text, requestId: row.requestId, ...(files?.length ? { attachments: files } : {}) });
  }
  await ctx.runMutation(internal.inbox.canvasSendDone, { id, attempt, itemId: row.itemId, text: sendText(row), requestId: row.requestId, outcome });
  if (outcome.kind === 'sent' || outcome.kind === 'queued') await ctx.scheduler.runAfter(3000, internal.integrations.syncConnection, { id: row.connectionId });
  return outcome;
}

/**
 * Records one try: a landed reply settles (whatever happened to its row meanwhile); a refusal for now is tried again
 * with backoff while SEND_WINDOW lasts, then reads Not sent; any other refusal reads Not sent at once, with the agent's reason.
 */
export const canvasSendDone = internalMutation({
  args: {
    id: v.id(OUTBOX),
    attempt: v.number(),
    itemId: v.id('inbox'),
    text: v.string(),
    requestId: v.string(),
    outcome: v.object({ kind: v.union(v.literal('sent'), v.literal('queued'), v.literal('retry'), v.literal('failed')), error: v.optional(v.string()), code: v.optional(v.string()), after: v.optional(v.number()) }),
  },
  handler: async (ctx, { id, attempt, itemId, text, requestId, outcome }) => {
    if (outcome.kind === 'sent' || outcome.kind === 'queued') return settleSend(ctx, { itemId, text, requestId }, outcome.kind === 'queued');
    const row = await ctx.db.get(id);
    if (!row || row.state !== 'sending' || row.attempt !== attempt) return;
    const now = Date.now(), error = outcome.error ?? `${CANVAS_NAME} didn’t take the message`;
    if (outcome.kind === 'retry') {
      const wait = retryWait(now - row.since, outcome.after);
      if (now + wait - row.since <= SEND_WINDOW) {
        console.log(`${CANVAS}: send ${requestId} refused for now (${clip(error, 120)}), trying again in ${Math.round(wait / 1000)} s`);
        await ctx.db.patch(id, { attempt: attempt + 1, dueAt: now + wait });
        await ctx.scheduler.runAfter(wait, internal.inbox.deliverCanvas, { id, attempt: attempt + 1 });
      } else await ctx.db.patch(id, { state: 'failed', error: `${CANVAS_NAME} didn’t take it in 5 minutes (${clip(error, 120)}).`, code: undefined });
    } else await ctx.db.patch(id, { state: 'failed', error, code: outcome.code });
    await mirrorCanvasOutbox(ctx, row.connectionId);
  },
});

/**
 * During the agent sync: a reply whose `user` event arrived (queued or not) has landed, whatever its own try said, so it
 * settles; one whose try was due SEND_STUCK ago and never finished (an action that died) goes again, or reads Not sent
 * once its window is over. Both are logged as drift.
 */
async function reconcileOutbox(ctx: MutationCtx, connectionId: Id<'connections'>, queued: ReadonlySet<string>, sent: readonly string[]) {
  const rows = await ctx.db.query(OUTBOX).withIndex('by_connection', (q) => q.eq('connectionId', connectionId)).collect();
  const now = Date.now();
  for (const row of rows) {
    if (queued.has(row.requestId) || sent.includes(row.requestId)) {
      if (row.state === 'failed') console.warn(`agent drift: send ${row.requestId} read Not sent, but ${CANVAS_NAME} has it`);
      await settleSend(ctx, { itemId: row.itemId, text: sendText(row), requestId: row.requestId }, queued.has(row.requestId));
      continue;
    }
    if (row.state !== 'sending' || now - row.dueAt <= SEND_STUCK) continue;
    const over = now - row.since > SEND_WINDOW;
    console.warn(`agent drift: send ${row.requestId} was due ${Math.round((now - row.dueAt) / 1000)} s ago and never finished, so it ${over ? 'reads Not sent' : 'goes again'}`);
    if (over) await ctx.db.patch(row._id, { state: 'failed', error: 'Couldn’t confirm it sent. Retry sends it once.' });
    else {
      await ctx.db.patch(row._id, { attempt: row.attempt + 1, dueAt: now });
      await ctx.scheduler.runAfter(0, internal.inbox.deliverCanvas, { id: row._id, attempt: row.attempt + 1 });
    }
  }
}

/** A queued message waits behind at most a few turns, so its chat's rows are among the connection's recent ones. */
const QUEUE_WINDOW = 2 * TURN_LIMIT;

/**
 * The rows applyQueue works on: the connection's recent ones, plus any older row of a queued message's chat that already
 * shows that message (you replied to a chat idle for hours just as a turn Kepler hasn't read yet started), so it's marked
 * Queued where it is instead of drawn a second time.
 */
async function queueRows(ctx: MutationCtx, connectionId: Id<'connections'>, queue: readonly Infer<typeof queueOp>[]) {
  const rows = await ctx.db.query('inbox').withIndex('by_connection', (q) => q.eq('connectionId', connectionId).gt('createdAt', Date.now() - QUEUE_WINDOW)).collect();
  const shows = (r: Doc<'inbox'>, requestId: string) => !!r.comments?.some((c) => c.requestId === requestId);
  for (const op of queue) {
    if (op.kind !== 'queued' || rows.some((r) => shows(r, op.requestId))) continue;
    rows.push(...(await chatRows(ctx, connectionId, op)).filter((r) => shows(r, op.requestId) && !rows.some((x) => x._id === r._id)));
  }
  return rows;
}

export const canvasAnswered = internalMutation({
  args: { id: v.string(), answers: v.record(v.string(), v.array(v.string())) },
  handler: async (ctx, { id, answers }) => {
    const iid = ctx.db.normalizeId('inbox', id), item = iid && (await ctx.db.get(iid));
    if (item?.[CANVAS]) await ctx.db.patch(item._id, { read: true, [CANVAS]: { ...item[CANVAS], answeredAt: Date.now(), answers } });
    await mirrorCanvasRows(ctx, [item]);
    await nudgePush(ctx);
  },
});

/** Whether an agent's link to a file is https, the only kind the apps load: never a file: URL or a local one. */
const httpsLink = (url: unknown): url is string => {
  try {
    return new URL(String(url)).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * A short-lived signed URL for one agent output or one file you attached (and a video's poster), fetched when the app
 * shows it. A link that isn't https is refused, and a poster that isn't is left out.
 */
export const canvasMedia = userAction({
  args: { id: v.string(), fileId: v.string() },
  handler: async (ctx, { id, fileId }): Promise<{ url: string; expiresAt: number; posterUrl?: string }> => {
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      const eventId = item[CANVAS]?.outputs.some((o) => o.fileId === fileId)
        ? item[CANVAS].eventId
        : (item[CANVAS]?.attachments ?? []).concat((item.comments ?? []).flatMap((c) => c.files ?? [])).find((a) => a.fileId === fileId)?.eventId;
      if (!eventId) throw new Error('That output isn’t part of this item');
      const r = await canvasAgent.mediaUrl(canvasAgent.agentOf(c, token), eventId, fileId);
      if (!httpsLink(r.url)) throw new Error(`${CANVAS_NAME} sent a link to that file that isn’t https`);
      const expiresAt = typeof r.expiresAt === 'number' ? r.expiresAt : Date.parse(r.expiresAt) || Date.now() + 10 * 60_000;
      return httpsLink(r.posterUrl) ? { url: r.url, expiresAt, posterUrl: r.posterUrl } : { url: r.url, expiresAt };
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

/** Audio files past this size get no waveform, so one action never pulls a whole album through Convex. */
const PEAKS_MAX_BYTES = 40 * 1024 * 1024;

/**
 * An agent audio output's waveform: read once from the file through its signed URL, stored per file, and served from
 * the store after that, to every device. Null when the file isn't a WAV it can decode (the player keeps a plain bar).
 */
export const canvasPeaks = userAction({
  args: { id: v.string(), fileId: v.string() },
  handler: async (ctx, { id, fileId }): Promise<number[] | null> => {
    const stored = await ctx.runQuery(internal.inbox.storedPeaks, { fileId });
    if (stored) return stored.length ? stored : null;
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      const out = item[CANVAS]?.outputs.find((o) => o.fileId === fileId);
      if (out?.kind !== 'audio') throw new Error('That audio isn’t part of this item');
      if ((out.bytes ?? 0) > PEAKS_MAX_BYTES) return null;
      const res = await fetch((await canvasAgent.mediaUrl(canvasAgent.agentOf(c, token), item[CANVAS]!.eventId, fileId)).url);
      if (!res.ok) throw new Error(`Couldn’t read the audio (${res.status})`);
      if (Number(res.headers.get('content-length') ?? 0) > PEAKS_MAX_BYTES) return null;
      const peaks = wavPeaks(new Uint8Array(await res.arrayBuffer()));
      await ctx.runMutation(internal.inbox.storePeaks, { fileId, peaks: peaks ?? [] });
      return peaks;
    } catch (e) {
      throw asConvexError(e);
    }
  },
});

export const storedPeaks = internalQuery({
  args: { fileId: v.string() },
  handler: async (ctx, { fileId }) => (await ctx.db.query(PEAKS).withIndex('by_file', (q) => q.eq('fileId', fileId)).first())?.peaks ?? null,
});

export const storePeaks = internalMutation({
  args: { fileId: v.string(), peaks: v.array(v.number()) },
  handler: async (ctx, { fileId, peaks }) => {
    if (!(await ctx.db.query(PEAKS).withIndex('by_file', (q) => q.eq('fileId', fileId)).first())) await ctx.db.insert(PEAKS, { fileId, peaks });
  },
});

/** A UUID derived from `key`, so every attempt at the same answer carries the same agent request id. */
async function stableId(key: string): Promise<string> {
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))].slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Answers the agent's question as you; this wakes your workspace if it stopped. Secret answers are sent but never stored. */
export const canvasAnswer = userAction({
  args: { id: v.string(), answers: v.record(v.string(), v.array(v.string())) },
  handler: async (ctx, { id, answers }): Promise<null> => {
    try {
      const { item, c, token } = await itemAndToken(ctx, id);
      const q = item[CANVAS]?.question;
      if (!item[CANVAS] || !q) throw new Error('This item has no question to answer');
      if (item[CANVAS].answeredAt) throw new Error('This question was already answered');
      await canvasAgent.answer(canvasAgent.agentOf(c, token), { canvasId: item[CANVAS].canvasId, chatId: item[CANVAS].chatId, itemId: q.itemId, requestId: await stableId(`answer:${item._id}:${q.itemId}`), answers });
      const secret = new Set(q.questions.filter((x) => x.isSecret).map((x) => x.id));
      await ctx.runMutation(internal.inbox.canvasAnswered, { id, answers: Object.fromEntries(Object.entries(answers).filter(([k]) => !secret.has(k))) });
      await ctx.scheduler.runAfter(3000, internal.integrations.syncConnection, { id: c._id });
      return null;
    } catch (e) {
      throw asConvexError(e);
    }
  },
});
