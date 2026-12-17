// Settings that belong to you rather than to one device, so the Mac and phone apps agree: `clearChats`, how long
// a finished Agents chat you've read stays in the list before it clears into Archived, and your profile
// (src/shared/profile.ts), and your favorite conversations in the sidebar (src/shared/favorites.ts).
import { ConvexError, v } from 'convex/values';
import { CLEAR_AFTER, CLEAR_CHATS_DEFAULT, CLEAR_CHATS_RETIRED } from '../src/shared/agents';
import { PROFILE_PREFS, PROFILE_VALID } from '../src/shared/profile';
import { FAVORITES_PREF, validFavorites } from '../src/shared/favorites';
import { DEVICE_LANGUAGE_PREF, isLang, LANGUAGE_PREF, validLanguagePref, type Lang } from '../src/shared/i18n';
import { ZONE_PREFS, ZONE_VALID } from '../src/shared/timeZone';
import { NOTIFY_PREF, validNotifyOff } from '../src/shared/notifySources';
import { zone } from './providers/time';
import { internalMutation, internalQuery, type QueryCtx } from './_generated/server';
import { userMutation, userQuery } from './lib';

const valid: Record<string, (value: string) => boolean> = { clearChats: (value) => value in CLEAR_AFTER, ...PROFILE_VALID, [FAVORITES_PREF]: validFavorites, ...ZONE_VALID, [NOTIFY_PREF]: validNotifyOff, [LANGUAGE_PREF]: validLanguagePref, [DEVICE_LANGUAGE_PREF]: isLang };
/**
 * Values a migration may replace. An older build wrote `3d` into prod as the old default, and a device that
 * never opened Settings still holds it locally, so neither can be told from a `3d` someone picked.
 * `1d` and `never` are only reachable by picking them, and stay.
 */
const REPLACED: Record<string, string> = { clearChats: CLEAR_CHATS_RETIRED };
/** Set once the retired default has been rewritten, so the sync cron stops scheduling the check. */
const MIGRATED = 'clearChatsMigrated';

export const get = userQuery({
  args: {},
  handler: async (ctx): Promise<Record<string, string>> => Object.fromEntries((await ctx.db.query('prefs').collect()).filter((p) => valid[p.name]).map((p) => [p.name, p.value])),
});

/** Saves a setting; `ifUnset` only fills it in, which is how each device's old local value moves over once. */
export const set = userMutation({
  args: { name: v.string(), value: v.string(), ifUnset: v.optional(v.boolean()) },
  handler: async (ctx, { name, value, ifUnset }) => {
    if (!valid[name]?.(value)) throw new ConvexError(`Unknown setting ${name}=${value}`);
    const row = await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', name)).unique();
    if (!row) await ctx.db.insert('prefs', { name, value });
    else if (row.value !== value && (!ifUnset || row.value === REPLACED[name])) await ctx.db.patch(row._id, { value });
    return null;
  },
});

/**
 * Once, from sync: a stored copy of a retired default becomes the current one. A picked value is left
 * alone. Stamps itself done, and reports whether it still has work, so the cron stops scheduling it.
 */
export const migrate = internalMutation({
  args: {},
  handler: async (ctx): Promise<boolean> => {
    if (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', MIGRATED)).unique()) return false;
    for (const [name, from] of Object.entries(REPLACED)) {
      const row = await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', name)).unique();
      if (row?.value === from) await ctx.db.patch(row._id, { value: CLEAR_CHATS_DEFAULT });
    }
    await ctx.db.insert('prefs', { name: MIGRATED, value: CLEAR_CHATS_DEFAULT });
    return true;
  },
});

/**
 * The zone Convex works in (src/shared/timeZone.ts): the one you pinned in Settings, else the one your device last
 * reported, else the fallback, which is a calendar's own zone where there is one, else UTC.
 */
export async function userZone(ctx: QueryCtx, fallback?: string): Promise<string> {
  const pref = async (name: string) => (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', name)).unique())?.value;
  return zone((await pref(ZONE_PREFS.pinned)) || (await pref(ZONE_PREFS.device)) || fallback);
}

/** userZone for actions. */
export const zoneFor = internalQuery({ args: { fallback: v.optional(v.string()) }, handler: (ctx, { fallback }) => userZone(ctx, fallback) });
/** The Language setting's pick, or null for System. */
export async function pickedLanguage(ctx: QueryCtx): Promise<Lang | null> {
  const value = (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', LANGUAGE_PREF)).unique())?.value;
  return isLang(value) ? value : null;
}

/**
 * The language for text the server writes with no device in the loop, such as Captain summaries: the setting's pick,
 * else the language the last device on System reported, else English.
 */
export async function userLanguage(ctx: QueryCtx): Promise<Lang> {
  const device = (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', DEVICE_LANGUAGE_PREF)).unique())?.value;
  return (await pickedLanguage(ctx)) ?? (isLang(device) ? device : 'en');
}

/** userLanguage for an action, such as the Captain summaries in capy.ts. */
export const language = internalQuery({ args: {}, handler: (ctx): Promise<Lang> => userLanguage(ctx) });

/** Your profile name, for what the server writes to models: Kepler Agent's prompt and its tool results. */
export async function profileName(ctx: QueryCtx): Promise<string> {
  return (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', PROFILE_PREFS.name)).unique())?.value ?? '';
}

/**
 * Sets the profile from the CLI, for a rollout that moves a profile into an existing deployment:
 * npx convex run prefs:setProfile '{"name":"…","title":"…"}'. Fields left out stay as they are.
 */
export const setProfile = internalMutation({
  args: { name: v.optional(v.string()), title: v.optional(v.string()), photo: v.optional(v.string()) },
  handler: async (ctx, fields) => {
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      const name = PROFILE_PREFS[field as keyof typeof PROFILE_PREFS];
      if (!valid[name](value)) throw new ConvexError(`Invalid ${field}`);
      const row = await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', name)).unique();
      if (!row) await ctx.db.insert('prefs', { name, value });
      else await ctx.db.patch(row._id, { value });
    }
    return null;
  },
});
