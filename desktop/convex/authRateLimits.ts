import type { MutationCtx } from './_generated/server';

/**
 * Convex Auth's public signIn, given a code with no provider, checks it as an email or phone code and records the miss
 * in authRateLimits, a row per identifier it was sent, cleared only by a later success. Kepler has no email or phone
 * sign-in, so that success never comes and the table only grows; the keepSyncing cron (integrations.ts) deletes up to
 * this many rows a run.
 */
const RATE_LIMIT_SWEEP = 500;

export async function sweepAuthRateLimits(ctx: MutationCtx): Promise<void> {
  for (const row of await ctx.db.query('authRateLimits').take(RATE_LIMIT_SWEEP)) await ctx.db.delete(row._id);
}
