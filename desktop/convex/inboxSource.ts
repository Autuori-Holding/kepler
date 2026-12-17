// Inbox read state, mirrored to where each item came from, and read back from there during sync.
// Slack: a DM you read or archive in Kepler is marked read in Slack too (conversations.mark), with the im:write scope
// Kepler already asks for. Group DMs need mpim:write and channel mentions and threads need channels:write and
// groups:write, which Kepler doesn't ask for, so those stay as they are in Slack.
// Asana: read, unread and archive set the matching Asana Inbox notifications' read state (Notifications API). Asana's
// API can't archive a notification, so an item archived here is only read there. Each Asana sync reads Asana's Inbox
// back (integrations.ts), and an item already read in Asana is marked read here (readInAsana).
import { v } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { internalAction, internalMutation, internalQuery, type MutationCtx } from './_generated/server';
import { accessToken } from './integrations';
import { asana, slack } from './providers';
import type { AsanaMeta } from './providers/asana';
import { nudgePush } from './push';

/** Slack asks callers not to move a read cursor too often, so a burst of triage goes out as one call per item a moment later. */
const MARK_DELAY = 3000;

/** Whether a token's granted scopes include `want`; a connection that never recorded its scopes gets `unknown`. */
const hasScope = (scope: string | undefined, want: string, unknown: boolean) => (scope === undefined ? unknown : scope.split(/[ ,]/).includes(want));

/**
 * Where a DM's Slack read cursor goes: just past the newest message Kepler showed (createdAt is that message's ts, rounded
 * to the ms). Null for anything Kepler can't mark: channel mentions and threads, and group DMs without mpim:write.
 */
export function slackMark(item: Pick<Doc<'inbox'>, 'provider' | 'kind' | 'externalId' | 'url' | 'createdAt' | 'context'>, scope: string | undefined): { channel: string; ts: string } | null {
  if (item.provider !== 'slack' || item.kind !== 'dm') return null;
  const group = item.context === 'Group message';
  if (!hasScope(scope, group ? 'mpim:write' : 'im:write', !group)) return null;
  const to = slack.replyTarget(item.externalId, item.url);
  return to && { channel: to.channel, ts: ((item.createdAt + 1) / 1000).toFixed(6) };
}

/** Whether changing an item's read state means anything at its source. */
const mirrors = (item: Doc<'inbox'>, read: boolean) => (item.provider === 'asana' ? !!asana.notificationRef(item.externalId) : read && item.provider === 'slack' && item.kind === 'dm');

/** After Kepler changed items' read state (`before` is how they were): sends the change to Slack and Asana a moment later. */
export async function markSource(ctx: MutationCtx, before: Doc<'inbox'>[], read: boolean): Promise<void> {
  const ids = before.filter((i) => i.read !== read && mirrors(i, read)).map((i) => i._id);
  if (ids.length) await ctx.scheduler.runAfter(MARK_DELAY, internal.inboxSource.mark, { ids, read });
}

export const items = internalQuery({
  args: { ids: v.array(v.id('inbox')) },
  handler: async (ctx, { ids }) => (await Promise.all(ids.map((id) => ctx.db.get(id)))).filter((i): i is Doc<'inbox'> => !!i),
});

/** Marks items read or unread in Slack and Asana; one changed back since is skipped. A refusal is logged, never retried. */
export const mark = internalAction({
  args: { ids: v.array(v.id('inbox')), read: v.boolean() },
  handler: async (ctx, { ids, read }): Promise<null> => {
    const byConnection = new Map<Id<'connections'>, Doc<'inbox'>[]>();
    for (const item of await ctx.runQuery(internal.inboxSource.items, { ids })) if (item.read === read) byConnection.set(item.connectionId, [...(byConnection.get(item.connectionId) ?? []), item]);
    for (const [id, rows] of byConnection) {
      const c = await ctx.runQuery(internal.integrations.getConnection, { id });
      if (!c) continue;
      try {
        const token = await accessToken(ctx, c);
        if (c.provider === 'slack') {
          for (const m of rows.map((r) => slackMark(r, c.scope)).filter((m) => !!m)) await slack.markRead(slack.direct(token), m.channel, m.ts);
        } else if (c.provider === 'asana' && token && c.meta?.notifications !== 'off') {
          const meta = c.meta as AsanaMeta | undefined, refs = rows.map((r) => asana.notificationRef(r.externalId)).filter((r) => !!r);
          for (const ws of meta?.userGid ? meta.workspaces : []) {
            const gids = (await asana.notifications(token, meta!.userGid, ws.gid)).filter((n) => n.read !== read && refs.some((r) => asana.about(n, r))).map((n) => n.gid);
            if (gids.length) await asana.markNotifications(token, meta!.userGid, ws.gid, gids, read);
          }
        }
      } catch (e) {
        console.warn(`inbox: marking ${rows.length} ${rows.length === 1 ? 'item' : 'items'} ${read ? 'read' : 'unread'} in ${c.provider} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return null;
  },
});

/**
 * During the Asana sync, with the newest page of your Asana Inbox: an unread item whose Asana notifications are all read
 * there is marked read here too, and the drift is logged. Unread in Asana never makes an item unread here; Kepler's own
 * sync brings an item back when something new happens on it.
 */
export const readInAsana = internalMutation({
  args: { connectionId: v.id('connections'), notes: v.array(v.object({ read: v.boolean(), story: v.optional(v.string()), tasks: v.array(v.string()) })) },
  handler: async (ctx, { connectionId, notes }): Promise<number> => {
    const rows = await ctx.db.query('inbox').withIndex('by_unread', (q) => q.eq('archived', false).eq('read', false)).take(300);
    let marked = 0;
    for (const row of rows) {
      const ref = row.connectionId === connectionId ? asana.notificationRef(row.externalId) : null;
      const about = ref ? notes.filter((n) => asana.about(n, ref)) : [];
      if (!about.length || about.some((n) => !n.read)) continue;
      await ctx.db.patch(row._id, { read: true });
      marked++;
    }
    if (marked) {
      console.log(`asana drift: ${marked} ${marked === 1 ? 'item was' : 'items were'} read in Asana but unread in Kepler, now read`);
      await nudgePush(ctx);
    }
    return marked;
  },
});
