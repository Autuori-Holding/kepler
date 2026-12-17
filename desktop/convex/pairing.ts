// Pairing codes, and the one function that turns a code into the owner's sign-in (auth.ts's `code` provider).
//
// A signed-in device starts pairing and shows the code; the new device types it with the deployment's URL. A code is 8
// characters of Crockford base32 (40 bits), lasts PAIRING_TTL, works once, and dies on its MAX_MISSES-th wrong guess.
// Only a well-formed guess counts as wrong: one that reads as 8 characters of ALPHABET once normalizeCode has cleaned it.
// A typo of another length, a letter the codes never use (U, or anything outside A to Z and 0 to 9), or a claim code
// typed after the owner exists is turned away without touching the live code. There is at most one live code, so a
// stranger guessing codes has one target and can only kill it, never lock the owner out. Only SHA-256 hashes are
// stored, and codes are looked up by hash.
//
// Starting pairing takes this session's refresh token as proof, which only the device's own sign-in keeps: the Mac's
// main process (src/main/session.ts) and the phone's account store (mobile/src/data/accounts.ts). A window or page that
// holds only the hour-long access token can't turn it into a code, and so into a new device's year-long session.
import { getAuthSessionId } from '@convex-dev/auth/server';
import { ConvexError, v } from 'convex/values';
import { type ClaimWait, deviceLabel } from '../src/shared/claim';
import type { Id } from './_generated/dataModel';
import { internalMutation, type MutationCtx } from './_generated/server';
import { noteSignIn } from './account';
import { claimFor, sha256, spendClaim } from './claim';
import { devOpen, userMutation, userQuery } from './lib';

export const PAIRING_TTL = 10 * 60_000;
export const MAX_MISSES = 5;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const WELL_FORMED = new RegExp(`^[${ALPHABET}]{8}$`);

export const WRONG_CODE = 'That code didn’t work. Codes last 10 minutes and work once.';
/** The one answer to a wrong code on a deployment with no owner, whether or not a claim code was minted, so a guess can't tell. */
export const WRONG_CLAIM = 'Enter the claim code that pnpm run setup printed to create this deployment’s owner account. Without one, run pnpm run setup -- --new-claim-code.';
/** What a device that starts pairing without its refresh token hears: a Kepler from before the proof, which can't send it. */
export const PAIR_UPDATE = 'Update Kepler on this device to pair a new device.';
/** What a device hears when the refresh token it sent isn't this session's, or has expired. */
export const PAIR_REFUSED = 'Kepler couldn’t confirm this device’s sign-in, so it can’t pair a new device. Sign out and sign in again, then try again.';

/** A typed pairing code as the canonical 8 characters: case, spaces and dashes don't matter, and I/L read as 1, O as 0. */
export const normalizeCode = (s: string): string => s.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');

/** A normalized code that could be a pairing code: 8 characters of ALPHABET. Only these count as wrong guesses. */
export const wellFormed = (typed: string): boolean => WELL_FORMED.test(typed);

/** Shown and typed as XXXX-XXXX. */
const display = (c: string): string => `${c.slice(0, 4)}-${c.slice(4)}`;

const owner = (ctx: MutationCtx) => ctx.db.query('owner').first();

async function createOwner(ctx: MutationCtx, name: string): Promise<Id<'users'>> {
  const userId = await ctx.db.insert('users', name ? { name } : {});
  await ctx.db.insert('owner', { userId, at: Date.now() });
  return userId;
}

/**
 * The owner's user id for a code, or why not, or (for a claim code that waits for the owner's yes) the request to wait
 * on. It never throws, so a wrong guess's miss and a new request are kept even though the sign-in fails. In order: a
 * live claim code (claim.ts spendClaim: creates the owner, or signs in as the owner), an open development deployment
 * with no owner, then the live pairing code, where only a well-formed guess counts as a miss. Every device it signs in
 * is noted, so the devices already signed in hear about it (account.ts noteSignIn).
 */
export const redeem = internalMutation({
  args: { code: v.string(), name: v.optional(v.string()), device: v.optional(v.string()), platform: v.optional(v.string()), request: v.optional(v.string()) },
  handler: async (ctx, { code, name, ...from }): Promise<{ userId: Id<'users'> } | { error: string } | { wait: ClaimWait }> => {
    const given = code.trim();
    const device = deviceLabel(from.device, 64), platform = deviceLabel(from.platform, 32);
    const found = await owner(ctx);
    const anyClaim = !!(await ctx.db.query('claims').first());
    const claim = await claimFor(ctx, given);
    if (claim) {
      const spent = await spendClaim(ctx, claim, { device, platform, ...(from.request ? { request: from.request } : {}) });
      if (!('ok' in spent)) return spent;
      const userId = found ? found.userId : await createOwner(ctx, (name ?? '').trim().slice(0, 64));
      await noteSignIn(ctx, { device, platform, via: 'claim' });
      return { userId };
    }
    if (!found) {
      if (!anyClaim && devOpen()) return { userId: await createOwner(ctx, (name ?? '').trim().slice(0, 64)) };
      return { error: WRONG_CLAIM };
    }
    const typed = normalizeCode(given);
    if (!wellFormed(typed)) return { error: WRONG_CODE };
    const now = Date.now();
    const typedHash = await sha256(typed);
    const row = await ctx.db.query('pairings').withIndex('by_hash', (q) => q.eq('hash', typedHash)).first();
    if (row && row.expiresAt > now) {
      await ctx.db.delete(row._id);
      await noteSignIn(ctx, { device, platform, via: 'pairing' });
      return { userId: found.userId };
    }
    for (const live of await ctx.db.query('pairings').collect()) {
      if (live.expiresAt <= now || live.misses + 1 >= MAX_MISSES) await ctx.db.delete(live._id);
      else await ctx.db.patch(live._id, { misses: live.misses + 1 });
    }
    return { error: WRONG_CODE };
  },
});

/**
 * Whether `refreshToken` is a live refresh token of the caller's own session. Convex Auth hands a device
 * `<refreshTokenId>|<sessionId>` at sign-in; this only reads its row, so the token is neither spent nor rotated.
 */
async function holdsSession(ctx: MutationCtx, sessionId: Id<'authSessions'> | null, refreshToken: string): Promise<boolean> {
  const parts = refreshToken.split('|');
  if (!sessionId || parts.length !== 2 || parts[1] !== sessionId) return false;
  const id = ctx.db.normalizeId('authRefreshTokens', parts[0]);
  const row = id ? await ctx.db.get(id) : null;
  return !!row && row.sessionId === sessionId && row.expirationTime > Date.now();
}

/**
 * Starts pairing a device: a fresh code that replaces any earlier one. The code is returned only here, never stored.
 * `refreshToken` is this session's refresh token, the proof that the device's own sign-in asked (the file's header).
 * It's optional only so a Kepler from before the proof hears to update instead of a validation error.
 */
export const start = userMutation({
  args: { refreshToken: v.optional(v.string()) },
  handler: async (ctx, { refreshToken }): Promise<{ code: string; expiresAt: number }> => {
    if (!refreshToken) throw new ConvexError(PAIR_UPDATE);
    const sessionId = await getAuthSessionId(ctx);
    if (!sessionId || !(await holdsSession(ctx, sessionId, refreshToken))) throw new ConvexError(PAIR_REFUSED);
    for (const old of await ctx.db.query('pairings').collect()) await ctx.db.delete(old._id);
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...bytes].map((b) => ALPHABET[b & 31]).join('');
    const expiresAt = Date.now() + PAIRING_TTL;
    await ctx.db.insert('pairings', { hash: await sha256(raw), expiresAt, misses: 0, by: sessionId });
    return { code: display(raw), expiresAt };
  },
});

/** Stops pairing: the live code stops working. */
export const cancel = userMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    for (const old of await ctx.db.query('pairings').collect()) await ctx.db.delete(old._id);
  },
});

/** Whether a code is live and until when, for the pairing panel: null once it's used, cancelled, expired or guessed out. */
export const live = userQuery({
  args: {},
  handler: async (ctx): Promise<{ expiresAt: number } | null> => {
    const row = await ctx.db.query('pairings').first();
    return row ? { expiresAt: row.expiresAt } : null;
  },
});
