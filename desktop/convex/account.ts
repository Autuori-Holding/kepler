// The owner's account: what a sign-in screen needs before anyone is signed in, and the devices signed in to it
// (Settings → Account).
import { getAuthSessionId } from '@convex-dev/auth/server';
import { ConvexError, v } from 'convex/values';
import type { SignInNotice } from '../src/shared/claim';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { internalMutation, query, type MutationCtx } from './_generated/server';
import { emailAddress } from '../src/shared/accounts';
import { NAME_MAX, PROFILE_PREFS } from '../src/shared/profile';
import { devOpen, isOwner, userMutation, userQuery } from './lib';
import { forgetSession } from './push';

/** Reads no data and needs no sign-in. */
export const status = query({
  args: {},
  handler: async (ctx): Promise<{ hasOwner: boolean; signedIn: boolean; claimNeedsCode: boolean }> => ({
    /** An owner account exists, so the screen offers sign-in rather than creating the account. */
    hasOwner: !!(await ctx.db.query('owner').first()),
    /** The caller is signed in as the owner. */
    signedIn: await isOwner(ctx),
    /**
     * Creating the owner account needs the one-time claim code (convex/claim.ts): always, except on an open development
     * deployment with none minted, so the answer never says whether a claim code exists.
     */
    claimNeedsCode: !!(await ctx.db.query('claims').first()) || !devOpen(),
  }),
});

export interface Me {
  /** The email the owner gave (first run, or Settings → Profile); null until they do, since signing in takes a code. */
  email: string | null;
  name: string;
  title: string;
  /** A data URL, or '' without a photo. */
  photo: string;
}

/** Who this deployment belongs to, for the account switcher's row. */
export const me = userQuery({
  args: {},
  handler: async (ctx): Promise<Me> => {
    const owner = await ctx.db.query('owner').first();
    const user = owner ? await ctx.db.get(owner.userId) : null;
    const pref = async (name: string) => (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', name)).unique())?.value ?? '';
    const [name, title, photo] = await Promise.all([pref(PROFILE_PREFS.name), pref(PROFILE_PREFS.title), pref(PROFILE_PREFS.photo)]);
    return { email: emailAddress(user?.email), name: name || user?.name || '', title, photo };
  },
});

/**
 * Saves the owner's name and email: first run's About you step, and Add email in Settings → Profile. The name is the
 * profile's (account.me, and what Kepler Agent calls you); the email labels the account on every device. Signing in
 * never uses either. A field left out stays as it is.
 */
export const setDetails = userMutation({
  args: { name: v.optional(v.string()), email: v.optional(v.string()) },
  handler: async (ctx, args): Promise<null> => {
    const owner = await ctx.db.query('owner').first();
    if (!owner) throw new ConvexError('This deployment has no owner yet.');
    const name = args.name?.trim().slice(0, NAME_MAX);
    const email = args.email === undefined ? undefined : emailAddress(args.email);
    if (email === null) throw new ConvexError('That isn’t an email address.');
    if (name) {
      const row = await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', PROFILE_PREFS.name)).unique();
      if (!row) await ctx.db.insert('prefs', { name: PROFILE_PREFS.name, value: name });
      else await ctx.db.patch(row._id, { value: name });
    }
    await ctx.db.patch(owner.userId, { ...(name ? { name } : {}), ...(email ? { email } : {}) });
    return null;
  },
});

export interface Device {
  id: Id<'authSessions'>;
  name: string;
  signedInAt: number;
  /** When the device last refreshed its sign-in, which it does about once an hour while open. */
  activeAt: number;
  /** The session making this call. */
  current: boolean;
}

/** The owner's signed-in devices: this one first, then the most recently active. */
export const devices = userQuery({
  args: {},
  handler: async (ctx): Promise<Device[]> => {
    const owner = await ctx.db.query('owner').first();
    if (!owner) return [];
    const current = await getAuthSessionId(ctx);
    const sessions = await ctx.db.query('authSessions').withIndex('userId', (q) => q.eq('userId', owner.userId)).collect();
    const list = await Promise.all(
      sessions.map(async (s): Promise<Device> => {
        const latest = await ctx.db.query('authRefreshTokens').withIndex('sessionId', (q) => q.eq('sessionId', s._id)).order('desc').first();
        const named = await ctx.db.query('devices').withIndex('by_session', (q) => q.eq('sessionId', s._id)).first();
        return { id: s._id, name: named?.name || 'Unnamed device', signedInAt: s._creationTime, activeAt: latest?._creationTime ?? s._creationTime, current: s._id === current };
      }),
    );
    return list.sort((a, b) => Number(b.current) - Number(a.current) || b.activeAt - a.activeAt);
  },
});

/** Names the caller's own session, so Devices can tell its Macs apart. */
export const nameDevice = userMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }): Promise<void> => {
    const sessionId = await getAuthSessionId(ctx);
    if (!sessionId) return;
    const row = await ctx.db.query('devices').withIndex('by_session', (q) => q.eq('sessionId', sessionId)).first();
    const clean = name.trim().slice(0, 64);
    if (row) await ctx.db.patch(row._id, { name: clean });
    else await ctx.db.insert('devices', { sessionId, name: clean });
  },
});

/** How long a sign-in stays in `signIns`; a device offline for longer than this doesn't hear about it. */
const NOTICE_KEPT = 30 * 24 * 60 * 60_000;

/**
 * Records a device that just signed in (pairing.ts redeem), before its session exists, and pushes the notice to the
 * phones of the devices already signed in. Each device shows the sign-ins after its own session began (`signIns`), so
 * the new device never hears about itself.
 */
export async function noteSignIn(ctx: MutationCtx, n: { device: string; platform: string; via: 'claim' | 'pairing' }): Promise<void> {
  const at = Date.now();
  const id = await ctx.db.insert('signIns', { at, ...n });
  for (const old of await ctx.db.query('signIns').withIndex('by_at', (q) => q.lt('at', at - NOTICE_KEPT)).take(20)) await ctx.db.delete(old._id);
  if (await ctx.db.query('pushTokens').first()) await ctx.scheduler.runAfter(0, internal.push.signInNotice, { id });
}

/** Devices that signed in after this one did, newest first, until this device dismisses them (`seenSignIns`). */
export const signIns = userQuery({
  args: {},
  handler: async (ctx): Promise<SignInNotice[]> => {
    const sessionId = await getAuthSessionId(ctx);
    const session = sessionId ? await ctx.db.get(sessionId) : null;
    if (!session) return [];
    const row = await ctx.db.query('devices').withIndex('by_session', (q) => q.eq('sessionId', session._id)).first();
    const since = Math.max(session._creationTime, row?.seenSignInsAt ?? 0);
    const rows = await ctx.db.query('signIns').withIndex('by_at', (q) => q.gt('at', since)).order('desc').take(10);
    return rows.map((r) => ({ id: r._id, device: r.device, platform: r.platform, via: r.via, at: r.at }));
  },
});

/** Dismisses this device's sign-in notices up to `upTo` (the newest one it showed), here and on its next launch. */
export const seenSignIns = userMutation({
  args: { upTo: v.number() },
  handler: async (ctx, { upTo }): Promise<void> => {
    const sessionId = await getAuthSessionId(ctx);
    if (!sessionId) return;
    const row = await ctx.db.query('devices').withIndex('by_session', (q) => q.eq('sessionId', sessionId)).first();
    if (!row) await ctx.db.insert('devices', { sessionId, name: '', seenSignInsAt: upTo });
    else if ((row.seenSignInsAt ?? 0) < upTo) await ctx.db.patch(row._id, { seenSignInsAt: upTo });
  },
});

async function endSession(ctx: MutationCtx, sessionId: Id<'authSessions'>): Promise<void> {
  for (const t of await ctx.db.query('authRefreshTokens').withIndex('sessionId', (q) => q.eq('sessionId', sessionId)).collect()) await ctx.db.delete(t._id);
  for (const d of await ctx.db.query('devices').withIndex('by_session', (q) => q.eq('sessionId', sessionId)).collect()) await ctx.db.delete(d._id);
  await forgetSession(ctx, sessionId);
  await ctx.db.delete(sessionId);
}

/** Signs one of the owner's devices out: its session, refresh tokens and the phones it added go, so its next call is refused and nothing more is pushed for it. */
export const signOutDevice = userMutation({
  args: { id: v.id('authSessions') },
  handler: async (ctx, { id }): Promise<void> => {
    const [owner, session] = await Promise.all([ctx.db.query('owner').first(), ctx.db.get(id)]);
    if (!owner || !session || session.userId !== owner.userId) return;
    await endSession(ctx, id);
  },
});

/** Signs out every device but this one: the answer to a lost or stolen device, or one it paired. */
export const signOutOtherDevices = userMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const owner = await ctx.db.query('owner').first();
    const current = await getAuthSessionId(ctx);
    if (!owner || !current) return 0;
    const others = (await ctx.db.query('authSessions').withIndex('userId', (q) => q.eq('userId', owner.userId)).collect()).filter((s) => s._id !== current);
    for (const s of others) await endSession(ctx, s._id);
    return others.length;
  },
});

/**
 * One-off, for deployments from before codes: deletes the password logins Convex Auth's Password provider left in
 * authAccounts, which nothing can check any more. Run once with npx convex run account:dropPasswordLogins.
 */
export const dropPasswordLogins = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const rows = (await ctx.db.query('authAccounts').collect()).filter((a) => a.provider === 'password');
    for (const a of rows) {
      for (const c of await ctx.db.query('authVerificationCodes').withIndex('accountId', (q) => q.eq('accountId', a._id)).collect()) await ctx.db.delete(c._id);
      await ctx.db.delete(a._id);
    }
    return rows.length;
  },
});
