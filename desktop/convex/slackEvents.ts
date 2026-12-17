declare const process: { env: Record<string, string | undefined> };
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { httpAction, internalAction, internalQuery, type ActionCtx, type QueryCtx } from './_generated/server';
import { followedThread } from './inbox';
import { accessToken, withImages } from './integrations';
import { slack } from './providers';
import { compact } from './providers/shared';
import type { SlackMeta } from './providers/slack';

/** A signed body as a JSON object, or null when it isn't one. */
function parsed(body: string): any {
  try {
    const p = JSON.parse(body);
    return p && typeof p === 'object' ? p : null;
  } catch {
    return null;
  }
}

/**
 * Slack's Events API, on behalf of the user. DMs (message.im, message.mpim) land in the inbox the moment they're sent.
 * Channel messages (message.channels, message.groups) come for every channel you're in, so most are dropped here
 * without a database read: only a message that mentions you, or someone's reply in a thread Kepler follows, is ingested.
 * The sync stays the fallback for anything an event misses.
 */
export const receive = httpAction(async (ctx, req) => {
  const body = await req.text();
  const secret = process.env.SLACK_SIGNING_SECRET;
  if (!secret || !(await slack.verifiedEvent(secret, req.headers.get('x-slack-request-timestamp'), req.headers.get('x-slack-signature'), body))) {
    console.warn(`slack events: refused a request (${secret ? 'bad or stale signature' : 'SLACK_SIGNING_SECRET is not set'})`);
    return new Response('bad signature', { status: 401 });
  }
  const payload = parsed(body);
  if (!payload) return new Response('bad body', { status: 400 });
  if (payload.type === 'url_verification') return Response.json({ challenge: payload.challenge });
  const event = payload.event;
  const user = payload.authorizations?.find((a: any) => !a.is_bot)?.user_id ?? payload.authorizations?.[0]?.user_id;
  if (payload.type !== 'event_callback' || event?.type !== 'message' || !user) return new Response(null, { status: 200 });
  const accountId = `${payload.team_id}:${user}`;
  if (event.channel_type === 'im' || event.channel_type === 'mpim') {
    await ctx.scheduler.runAfter(0, internal.slackEvents.ingest, { accountId, event });
    return new Response(null, { status: 200 });
  }
  const kind = slack.channelEvent(event, user);
  const wanted = kind === 'mention' || (kind === 'reply' && (event.parent_user_id === user || (await ctx.runQuery(internal.slackEvents.threadItem, { accountId, channel: String(event.channel), threadTs: String(event.thread_ts) })) !== null));
  if (wanted) await ctx.scheduler.runAfter(0, internal.slackEvents.ingestChannel, { accountId, event });
  return new Response(null, { status: 200 });
});

/**
 * The Slack connection an event is for. A connection saved under an older account id for the same Slack user (another
 * prefix before the user id) still gets its events, so its inbox rows keep their ids.
 */
export const connectionFor = internalQuery({
  args: { accountId: v.string() },
  handler: async (ctx, { accountId }) => connection(ctx, accountId),
});

async function connection(ctx: QueryCtx, accountId: string): Promise<Doc<'connections'> | null> {
  const exact = await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', 'slack').eq('accountId', accountId)).first();
  if (exact) return exact;
  const user = `:${accountId.split(':')[1]}`;
  return (await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', 'slack')).collect()).find((c) => c.accessToken && c.accountId.endsWith(user)) ?? null;
}

/** The inbox item through which Kepler follows this channel thread for the event's account (inbox.followedThread), if any. */
export const threadItem = internalQuery({
  args: { accountId: v.string(), channel: v.string(), threadTs: v.string() },
  handler: async (ctx, { accountId, channel, threadTs }): Promise<Id<'inbox'> | null> => {
    const c = await connection(ctx, accountId);
    return c ? followedThread(ctx, c.accountId, channel, threadTs) : null;
  },
});

/** One DM event: someone else's message brings its conversation back as unread; yours marks it read. */
export const ingest = internalAction({
  args: { accountId: v.string(), event: v.any() },
  handler: async (ctx, { accountId, event: m }) => {
    const c = await ctx.runQuery(internal.slackEvents.connectionFor, { accountId });
    if (c) await ingestDm(ctx, c, m);
  },
});

/**
 * One channel message event (slack.channelEvent): a mention of you becomes its Inbox item, the way sync's mention search
 * would make it; someone's reply in a thread Kepler follows brings that thread's item back (inbox.threadReply), and a
 * reply in a thread you started enters the Inbox (inbox.authoredThreadReply), as sync's thread reads would.
 */
export const ingestChannel = internalAction({
  args: { accountId: v.string(), event: v.any() },
  handler: async (ctx, { accountId, event: m }) => {
    const c = await ctx.runQuery(internal.slackEvents.connectionFor, { accountId });
    const meta = (c?.meta ?? {}) as SlackMeta;
    const kind = c && meta.userId ? slack.channelEvent(m, meta.userId) : null;
    if (!c || !kind) return;
    const channel = String(m.channel), ts = String(m.ts), threadTs = m.thread_ts && m.thread_ts !== m.ts ? String(m.thread_ts) : undefined;
    const followed = threadTs ? await ctx.runQuery(internal.slackEvents.threadItem, { accountId, channel, threadTs }) : null;
    const authored = Boolean(threadTs) && !followed && m.parent_user_id === meta.userId;
    if (kind === 'reply' && !followed && !authored) return;
    const token = await accessToken(ctx, c);
    const s = slack.direct(token);
    const { message, users } = await slack.eventMessage(s, m, meta.users ?? {}, meta.userId);
    const context = kind === 'mention' || authored ? await slack.channelLabel(s, channel) : '';
    const mention = kind === 'mention' ? slack.mentionItem(m, channel, users, context, await slack.permalink(s, channel, ts)) : null;
    const raw = authored ? await slack.message(s, channel, threadTs!) : null;
    const root = raw ? { ...(await slack.eventMessage(s, raw, users, meta.userId)).message, url: await slack.permalink(s, channel, threadTs!) } : null;
    if (mention) {
      const [item] = await withImages(ctx, c, token, [mention]);
      await ctx.runMutation(internal.inbox.upsert, { provider: 'slack', connectionId: c._id, accountId: c.accountId, items: [item!] });
    }
    if (!threadTs) return;
    const latest = compact({ ts, author: message.author, authorAvatar: message.authorAvatar, text: message.text || (message.files ? 'Shared a file' : '') });
    if (followed) await ctx.runMutation(internal.inbox.threadReply, { id: followed, latest });
    else if (root) {
      await ctx.runMutation(internal.inbox.authoredThreadReply, {
        connectionId: c._id, accountId: c.accountId, channel, ts: threadTs, title: root.text, author: root.author, authorAvatar: root.authorAvatar, context, url: root.url, latest,
      });
    }
  },
});

async function ingestDm(ctx: ActionCtx, c: Doc<'connections'>, m: any): Promise<void> {
  if (m.subtype && !['file_share', 'thread_broadcast', 'bot_message', 'me_message'].includes(m.subtype)) return;
  const meta = (c.meta ?? {}) as SlackMeta;
  if (m.user && m.user === meta.userId) {
    await ctx.runMutation(internal.inbox.dmAnswered, { accountId: c.accountId, channel: m.channel, ts: String(m.ts) });
    return;
  }
  const token = await accessToken(ctx, c);
  const s = slack.direct(token), users = { ...(meta.users ?? {}) };
  await slack.knowUser(s, users, m.user, m.user_profile);
  for (const [, id] of String(m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) await slack.knowUser(s, users, id);
  if (slack.mutedDm(m, users)) return;
  const item = slack.dmItem(m, m.channel, m.channel_type === 'mpim', users, await slack.permalink(s, m.channel, String(m.ts)));
  const [withPics] = await withImages(ctx, c, token, [item]);
  await ctx.runMutation(internal.inbox.upsertDm, { connectionId: c._id, accountId: c.accountId, dms: [{ ts: String(m.ts), item: withPics! }] });
}
