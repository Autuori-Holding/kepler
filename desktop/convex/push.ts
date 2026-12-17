// Phone push through Expo's push service: the app registers its Expo push token, each Inbox arrival
// (new or returning unread in the last ten minutes, like the Mac's notifications) is pushed once, and
// the home-screen badge follows the unread count, also when items are read elsewhere. Each push also names the
// notified items you've since read or archived, so the phone can take those notifications down.
//
// Each phone is bound to the signed-in session that registered it. A phone whose session has ended, or that has no
// session (one added with the retired access key, or before Kepler kept track), is dropped before the next push, so
// signing a device out also cuts off any phone it added. Settings → Devices lists the phones, with Remove.
import { getAuthSessionId } from '@convex-dev/auth/server';
import { ConvexError, v } from 'convex/values';
import { HANDLED_LIMIT } from '../src/shared/attention';
import { attentionNow, handledIds } from './attention';
import { inboxNotices, plainNotices } from '../src/shared/inboxNotice';
import { plainWaiting } from '../src/shared/agentsPanel';
import { plainRows } from './plainChats';
import { NOTIFY_PREF, notifiesAbout, notifyOff } from '../src/shared/notifySources';
import { signInNoticeText } from '../src/shared/claim';
import { isLang, translator, type Lang, type Translate } from '../src/shared/i18n';
import { pickedLanguage } from './prefs';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalAction, internalMutation, type MutationCtx } from './_generated/server';
import { devOpen, userMutation, userQuery } from './lib';

declare const process: { env: Record<string, string | undefined> };

const SEND = 'https://exp.host/--/api/v2/push/send';
const RECENT = 10 * 60_000;

/** Expo's push headers, with EXPO_ACCESS_TOKEN when the Expo project has Enhanced Push Security on. */
const sendHeaders = (): Record<string, string> => ({ 'Content-Type': 'application/json', Accept: 'application/json', ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}) });

/** Registers this phone for pushes, bound to the caller's session; the phone does it on every launch. */
export const register = userMutation({
  args: { token: v.string(), name: v.optional(v.string()), language: v.optional(v.string()) },
  handler: async (ctx, { token, name, language }) => {
    if (!/^Expo(nent)?PushToken\[[^\]]+\]$/.test(token)) throw new ConvexError('That isn’t an Expo push token');
    const bound = { sessionId: (await getAuthSessionId(ctx)) ?? undefined, keyTag: undefined, name: name?.trim().slice(0, 64) || undefined, language: isLang(language) ? language : undefined };
    const t = await ctx.db.query('pushTokens').withIndex('by_token', (q) => q.eq('token', token)).unique();
    if (t) await ctx.db.patch(t._id, bound);
    else await ctx.db.insert('pushTokens', { token, createdAt: Date.now(), ...bound });
    await ctx.scheduler.runAfter(0, internal.push.notify, {});
    return null;
  },
});

export interface Phone {
  id: Id<'pushTokens'>;
  /** The name the phone gave, or '' for one registered by an older app. */
  name: string;
  /** How it was added: by a signed-in device, or with no session (an open development deployment). */
  via: 'session' | 'unknown';
  /** The registering device's name in Devices, for one added by a signed-in device. */
  device?: string;
  registeredAt: number;
  pausedUntil?: number;
  /** The last characters of its push token, to tell two phones with the same name apart. */
  tail: string;
}

/** The phones receiving notifications, for Settings → Devices. Never returns a whole push token. */
export const phones = userQuery({
  args: {},
  handler: async (ctx): Promise<Phone[]> => {
    const rows = await ctx.db.query('pushTokens').collect();
    const list = await Promise.all(
      rows.map(async (t): Promise<Phone> => {
        const device = t.sessionId ? (await ctx.db.query('devices').withIndex('by_session', (q) => q.eq('sessionId', t.sessionId!)).first())?.name : undefined;
        return {
          id: t._id,
          name: t.name ?? '',
          via: t.sessionId ? 'session' : 'unknown',
          ...(device ? { device } : {}),
          registeredAt: t.createdAt,
          ...(t.pausedUntil ? { pausedUntil: t.pausedUntil } : {}),
          tail: t.token.replace(/^.*\[|\]$/g, '').slice(-4),
        };
      }),
    );
    return list.sort((a, b) => b.registeredAt - a.registeredAt);
  },
});

/** Stops pushing to one phone from Settings → Devices. The phone can add itself again only through a signed-in device. */
export const remove = userMutation({
  args: { id: v.id('pushTokens') },
  handler: async (ctx, { id }) => {
    if (await ctx.db.get(id)) await ctx.db.delete(id);
    return null;
  },
});

/** Deletes the phones a session added, when it ends (account.ts endSession). */
export async function forgetSession(ctx: MutationCtx, sessionId: Id<'authSessions'>): Promise<void> {
  for (const t of await ctx.db.query('pushTokens').withIndex('by_session', (q) => q.eq('sessionId', sessionId)).collect()) await ctx.db.delete(t._id);
}

/**
 * Drops the phones nobody can vouch for any more: one whose session ended, however it ended, and one with no session,
 * which the retired access key or an app from before Kepler kept track added. A signed-in phone binds itself again
 * whenever the app opens. Only an open development deployment keeps phones without a session.
 */
async function liveTokens(ctx: MutationCtx): Promise<Doc<'pushTokens'>[]> {
  const open = devOpen();
  const live: Doc<'pushTokens'>[] = [];
  for (const t of await ctx.db.query('pushTokens').collect()) {
    if (t.sessionId ? !(await ctx.db.get(t.sessionId)) : !open) {
      await ctx.db.delete(t._id);
      continue;
    }
    live.push(t);
  }
  return live;
}

/** Forgets this phone, so the deployment stops pushing to it: on Disconnect, signing out, or switching to another account. */
export const unregister = userMutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const t = await ctx.db.query('pushTokens').withIndex('by_token', (q) => q.eq('token', token)).unique();
    if (t) await ctx.db.delete(t._id);
    return null;
  },
});

/** Silences this phone's pushes until `until` (0 resumes); the badge keeps updating meanwhile. */
export const pause = userMutation({
  args: { token: v.string(), until: v.number() },
  handler: async (ctx, { token, until }) => {
    const t = await ctx.db.query('pushTokens').withIndex('by_token', (q) => q.eq('token', token)).unique();
    if (!t) throw new ConvexError('This phone isn’t registered for notifications');
    await ctx.db.patch(t._id, { pausedUntil: until > Date.now() ? until : undefined });
    return null;
  },
});

/** Turns this phone's notifications off or back on (Settings › Notifications); the badge keeps updating meanwhile. */
export const setOff = userMutation({
  args: { token: v.string(), off: v.boolean() },
  handler: async (ctx, { token, off }) => {
    const t = await ctx.db.query('pushTokens').withIndex('by_token', (q) => q.eq('token', token)).unique();
    if (!t) throw new ConvexError('This phone isn’t registered for notifications');
    if (!!t.off !== off) await ctx.db.patch(t._id, { off: off || undefined });
    return null;
  },
});

/** After Inbox changes: pushes whatever arrived and keeps the badge right. Scheduled, so a burst becomes one push. */
export async function nudgePush(ctx: MutationCtx): Promise<void> {
  if (!(await ctx.db.query('pushTokens').first())) return;
  const due = await ctx.db.query('counters').withIndex('by_name', (q) => q.eq('name', 'pushDue')).unique(), now = Date.now();
  if (due && due.value > now) return;
  await ctx.scheduler.runAfter(1500, internal.push.notify, {});
  if (due) await ctx.db.patch(due._id, { value: now + 1500 });
  else await ctx.db.insert('counters', { name: 'pushDue', value: now + 1500 });
}

/**
 * The phones grouped by the language their pushes use: the Language setting's pick, or on System each phone's own
 * language (English for a phone from an older app, which doesn't say). Each group gets `text` written in its language.
 */
async function byLanguage<T>(ctx: MutationCtx, tokens: Doc<'pushTokens'>[], text: (tr: Translate) => T): Promise<{ tokens: string[]; text: T }[]> {
  if (!tokens.length) return [];
  const picked = await pickedLanguage(ctx);
  const groups = new Map<Lang, string[]>();
  for (const t of tokens) {
    const l = picked ?? (isLang(t.language) ? t.language : 'en');
    groups.set(l, [...(groups.get(l) ?? []), t.token]);
  }
  return [...groups].map(([l, list]) => ({ tokens: list, text: text(translator(l)) }));
}

/** Marks arrivals as pushed and returns them with the tokens and badge; the transaction keeps two runs from pushing twice. */
export const claim = internalMutation({
  args: {},
  handler: async (ctx) => {
    const tokens = await liveTokens(ctx);
    const since = Date.now() - RECENT;
    const fresh = (await ctx.db.query('inbox').withIndex('by_created', (q) => q.gt('createdAt', since)).order('desc').collect())
      .filter((i) => !i.read && !i.archived && (i.notifiedAt ?? 0) < i.createdAt);
    for (const i of fresh) await ctx.db.patch(i._id, { notifiedAt: i.createdAt });
    const plain = (await plainRows(ctx)).filter((c) => c.repliedAt && c.repliedAt > since && plainWaiting(c));
    const replied: typeof plain = [];
    for (const c of plain) {
      const row = await ctx.db.get(c._id);
      if (!row || (row.notifiedAt ?? 0) >= c.repliedAt!) continue;
      await ctx.db.patch(c._id, { notifiedAt: c.repliedAt });
      replied.push(c);
    }
    const { badge } = await attentionNow(ctx);
    const handled = (await handledIds(ctx)).slice(0, HANDLED_LIMIT);
    const handledKey = handled.join(',');
    const stale = tokens.filter((t) => t.badge !== badge || (t.handled ?? '') !== handledKey);
    for (const t of stale) await ctx.db.patch(t._id, { badge, handled: handledKey });
    const now = Date.now(), quiet = (t: (typeof tokens)[number]) => !!t.off || (t.pausedUntil ?? 0) > now;
    const off = notifyOff({ [NOTIFY_PREF]: (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', NOTIFY_PREF)).unique())?.value });
    const notifying = fresh.filter((i) => notifiesAbout(off, i.provider)), chats = notifiesAbout(off, 'chats') ? replied : [];
    const any = notifying.length + chats.length > 0;
    const sends = any ? await byLanguage(ctx, tokens.filter((t) => !quiet(t)), (tr) => [...inboxNotices(notifying, tr), ...plainNotices(chats, tr)]) : [];
    return {
      sends,
      badge,
      handled,
      badgeOnly: any ? tokens.filter(quiet).map((t) => t.token) : stale.map((t) => t.token),
    };
  },
});

export const forget = internalMutation({
  args: { tokens: v.array(v.string()) },
  handler: async (ctx, { tokens }) => {
    for (const token of tokens) {
      const t = await ctx.db.query('pushTokens').withIndex('by_token', (q) => q.eq('token', token)).unique();
      if (t) await ctx.db.delete(t._id);
    }
  },
});

export const notify = internalAction({
  args: {},
  handler: async (ctx): Promise<number> => {
    const { sends, badge, handled, badgeOnly } = await ctx.runMutation(internal.push.claim, {});
    const messages = [
      ...sends.flatMap(({ tokens, text: notes }) => notes.map((n) => ({ to: tokens, title: n.title, body: n.body.replace(/\s+/g, ' ').slice(0, 220), badge, sound: 'default', _contentAvailable: true, data: { id: n.id, ...(n.ids ? { ids: n.ids } : {}), ...(n.chat ? { chat: n.chat } : {}), handled } }))),
      ...(badgeOnly.length ? [{ to: badgeOnly, badge, _contentAvailable: true, data: { handled } }] : []),
    ];
    if (!messages.length) return 0;
    const res = await fetch(SEND, { method: 'POST', headers: sendHeaders(), body: JSON.stringify(messages) });
    if (!res.ok) throw new Error(`Expo push ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const tickets: { status: string; details?: { error?: string; expoPushToken?: string } }[] = ((await res.json()) as { data?: never[] }).data ?? [];
    const gone = tickets.filter((t) => t.details?.error === 'DeviceNotRegistered' && t.details.expoPushToken).map((t) => t.details!.expoPushToken!);
    if (gone.length) await ctx.runMutation(internal.push.forget, { tokens: [...new Set(gone)] });
    return messages.length;
  },
});

/**
 * The phones to tell about a new sign-in (account.ts noteSignIn): every live one whose session began before it, so the
 * device that signed in never hears about itself. A paused phone hears it too, since it's about the account's safety.
 */
export const signInTargets = internalMutation({
  args: { id: v.id('signIns') },
  handler: async (ctx, { id }): Promise<{ tokens: string[]; text: { title: string; body: string } }[] | null> => {
    const n = await ctx.db.get(id);
    if (!n) return null;
    const tokens: Doc<'pushTokens'>[] = [];
    for (const t of await liveTokens(ctx)) {
      const session = t.sessionId ? await ctx.db.get(t.sessionId) : null;
      if (!session || session._creationTime < n.at) tokens.push(t);
    }
    return byLanguage(ctx, tokens, (tr) => signInNoticeText(n, tr('time.justNow'), tr));
  },
});

/** Pushes a new sign-in's notice; tapping it opens Settings › Devices on the phone. */
export const signInNotice = internalAction({
  args: { id: v.id('signIns') },
  handler: async (ctx, { id }): Promise<number> => {
    const sends = await ctx.runMutation(internal.push.signInTargets, { id });
    if (!sends?.length) return 0;
    const res = await fetch(SEND, {
      method: 'POST',
      headers: sendHeaders(),
      body: JSON.stringify(sends.map((s) => ({ to: s.tokens, title: s.text.title, body: s.text.body, sound: 'default', data: { signIn: id } }))),
    });
    if (!res.ok) throw new Error(`Expo push ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return sends.reduce((n, s) => n + s.tokens.length, 0);
  },
});
