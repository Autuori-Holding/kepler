// Who is listening, which sets how often the backend syncs and polls on its own. An app in the foreground gets the
// quickest pace; an app that is open (a hidden Mac included) or a phone registered for pushes keeps the usual pace, so
// notifications and badges stay as prompt as before; with neither, nothing would see a sync land, so syncs back off and
// the Captain poll stops until an app comes back.
import type { QueryCtx } from './_generated/server';

/** A heartbeat this recent means a Kepler app is in the foreground; apps send one every minute while they are. */
const FOREGROUND_FOR = 150_000;

/** How long an app counts as open after it last said so; a hidden Mac says so every OPEN_EVERY (src/shared/integrations.ts). */
export const OPEN_FOR = 12 * 60_000;

export type Tier = 'foreground' | 'open' | 'away';

export async function appTier(ctx: QueryCtx, now = Date.now()): Promise<Tier> {
  const p = await ctx.db.query('presence').first();
  if (p && p.at > now - FOREGROUND_FOR) return 'foreground';
  if (p && Math.max(p.at, p.openAt ?? 0) > now - OPEN_FOR) return 'open';
  return (await ctx.db.query('pushTokens').first()) ? 'open' : 'away';
}
