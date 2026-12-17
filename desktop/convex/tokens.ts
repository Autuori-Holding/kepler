import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Id, TableNames } from './_generated/dataModel';
import { internalAction, internalMutation, internalQuery, type ActionCtx, type QueryCtx } from './_generated/server';
import { maskUrl } from './net';

declare const process: { env: Record<string, string | undefined> };

/**
 * Connection tokens are stored as `kepler-enc:v3:<kid>:<iv>:<ciphertext>`: AES-256-GCM under KEPLER_ENCRYPTION_KEY, 32
 * random bytes in base64 (`openssl rand -base64 32`). `<kid>` names the key without revealing it (an HMAC of a fixed
 * label under the key), so a token sealed under another key is told apart from a damaged one. Every deployment needs
 * the key: Kepler never stores a plain token, and a plain token it finds is refused, never sent. Sealing needs a random
 * IV, so it runs only in actions: queries and mutations get a seeded random.
 *
 * A v3 token is bound to where it is stored: its key id, table, field and row id are its additional authenticated
 * data, so it opens only in that field of that row, and a changed key id fails too. A row's id exists only once the
 * row does, so a new row's secrets are sealed for their table and field with no row (id ''), stored, then bound to the
 * row by bindRow. A token still waiting for its row opens there too, and tokens:reseal binds any left that way.
 *
 * Older formats still open, unbound: `kepler-enc:v2:<kid>:<iv>:<ciphertext>` and, from before key ids,
 * `kepler-enc:v1:<iv>:<ciphertext>`. A deploy never needs a reseal: they keep working as they are, and tokens:reseal
 * upgrades them whenever the owner chooses to run it.
 *
 * Rotating: set KEPLER_ENCRYPTION_KEY_PREVIOUS to the old key and KEPLER_ENCRYPTION_KEY to the new one, run
 * `tokens:reseal`, check `tokens:staleCount` reads 0, then remove KEPLER_ENCRYPTION_KEY_PREVIOUS (docs/self-hosting.md).
 */
const V1 = 'kepler-enc:v1:';
const V2 = 'kepler-enc:v2:';
const V3 = 'kepler-enc:v3:';

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

type Key = { kid: string; key: CryptoKey };

const cache = new Map<string, Promise<Key>>();

function loadKey(name: 'KEPLER_ENCRYPTION_KEY' | 'KEPLER_ENCRYPTION_KEY_PREVIOUS'): Promise<Key> | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  let key = cache.get(raw);
  if (!key) {
    const bytes = fromBase64(raw);
    if (bytes.length !== 32) throw new Error(`${name} must be 32 bytes in base64 (openssl rand -base64 32)`);
    key = (async () => {
      const hmac = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const id = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode('kepler-enc key id')));
      const kid = Array.from(id.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('');
      return { kid, key: await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']) };
    })();
    cache.set(raw, key);
  }
  return key;
}

/** The key new tokens are sealed under, and the keys a stored token may open with, current first. */
async function keys(): Promise<{ current: Key; open: Key[] } | undefined> {
  const current = loadKey('KEPLER_ENCRYPTION_KEY');
  if (!current) return undefined;
  const previous = loadKey('KEPLER_ENCRYPTION_KEY_PREVIOUS');
  const open = [await current, ...(previous ? [await previous] : [])];
  return { current: open[0]!, open };
}

export const isSealed = (token: string): boolean => token.startsWith(V3) || token.startsWith(V2) || token.startsWith(V1);

/** The version prefix and key id a sealed token carries (no key id for v1), or null for a plain one. */
function formatOf(token: string): { prefix: string; kid?: string } | null {
  for (const prefix of [V3, V2]) if (token.startsWith(prefix)) return { prefix, kid: token.slice(prefix.length).split(':')[0] };
  return token.startsWith(V1) ? { prefix: V1 } : null;
}

/** Every stored secret, by table and field. sealedUrl and sealedBaseUrl hold a URL that carries a key (sealUrl). */
const SEALED = { connections: ['accessToken', 'refreshToken'], agentConnections: ['secret'], modelProviders: ['apiKey', 'sealedBaseUrl'], toolSources: ['token', 'sealedUrl'], voiceKeys: ['apiKey'], webKeys: ['apiKey'] } as const;
type Table = keyof typeof SEALED;
const TABLES = Object.keys(SEALED) as Table[];

/** The plain URL field each sealed URL field stands in for. */
const URLS = { toolSources: { plain: 'url', sealed: 'sealedUrl' }, modelProviders: { plain: 'baseUrl', sealed: 'sealedBaseUrl' } } as const;
type UrlTable = keyof typeof URLS;

/** Where a secret is stored: its table, field and row id, or '' for a row that doesn't exist yet (bindRow). */
export type SealedAt = { [T in Table]: { table: T; field: (typeof SEALED)[T][number]; id: string } }[Table];

const aad = (kid: string, at: SealedAt): Uint8Array<ArrayBuffer> => new TextEncoder().encode(`${V3}${kid}:${at.table}:${at.field}:${at.id}`);

/** A deployment without KEPLER_ENCRYPTION_KEY refuses to store tokens. */
export async function sealToken(token: string, at: SealedAt): Promise<string> {
  if (!token || isSealed(token)) return token;
  const k = await keys();
  if (!k) throw new Error('This deployment has no KEPLER_ENCRYPTION_KEY to encrypt connection tokens with. Set one with npx convex env set KEPLER_ENCRYPTION_KEY, using a value from openssl rand -base64 32.');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(k.current.kid, at) }, k.current.key, new TextEncoder().encode(token)));
  return `${V3}${k.current.kid}:${toBase64(iv)}:${toBase64(sealed)}`;
}

/**
 * A sealed token opened, with whether it is already bound to its row under the current key, or null when nothing opens
 * it. A v3 token opens with its row's id, or as one still waiting for its row unless `strict`.
 */
async function unseal(stored: string, at: SealedAt, k: { current: Key; open: Key[] }, strict = false): Promise<{ plain: string; bound: boolean } | null> {
  const f = formatOf(stored);
  if (!f) return null;
  const [iv = '', sealed = ''] = stored.slice(f.prefix.length + (f.kid === undefined ? 0 : f.kid.length + 1)).split(':');
  const ids: (string | null)[] = f.prefix !== V3 ? [null] : strict || !at.id ? [at.id] : [at.id, ''];
  for (const { kid, key } of f.kid === undefined ? k.open : k.open.filter((o) => o.kid === f.kid)) {
    for (const id of ids) {
      try {
        const params: AesGcmParams = id === null ? { name: 'AES-GCM', iv: fromBase64(iv) } : { name: 'AES-GCM', iv: fromBase64(iv), additionalData: aad(kid, { ...at, id }) };
        const plain = new TextDecoder().decode(await crypto.subtle.decrypt(params, key, fromBase64(sealed)));
        return { plain, bound: !!id && kid === k.current.kid };
      } catch {
        continue;
      }
    }
  }
  return null;
}

/** Only a sealed token opens, and a v3 one only where it was sealed for. An empty one stays empty. */
export async function openToken(stored: string, at: SealedAt): Promise<string> {
  if (!stored) return stored;
  if (!isSealed(stored)) throw new Error('This connection’s token is stored unencrypted, and Kepler won’t use it. Reconnect to continue.');
  const k = await keys();
  if (!k) throw new Error('This connection’s token is encrypted, and the deployment has no KEPLER_ENCRYPTION_KEY to read it with');
  const opened = await unseal(stored, at, k);
  if (!opened) throw new Error('This connection’s token doesn’t decrypt with KEPLER_ENCRYPTION_KEY. Reconnect to continue.');
  return opened.plain;
}

/**
 * Seals a secret a user typed. One that already looks sealed is refused: sealToken would store it as it is, so a token
 * copied out of a database export would open and be sent wherever its new connection points.
 */
export function sealInput(token: string, at: SealedAt): Promise<string> {
  if (isSealed(token.trim())) throw new ConvexError('That’s a token Kepler encrypted, not one from the service. Paste the original token.');
  return sealToken(token, at);
}

/** A connection's tokens sealed for its row, or for a row not made yet with `id` ''. */
export async function sealTokens<T extends { accessToken: string; refreshToken?: string }>(t: T, id: string): Promise<T> {
  return {
    ...t,
    accessToken: await sealToken(t.accessToken, { table: 'connections', field: 'accessToken', id }),
    refreshToken: t.refreshToken === undefined ? undefined : await sealToken(t.refreshToken, { table: 'connections', field: 'refreshToken', id }),
  };
}

/** Whether a URL carries what may be a key (a query, a key-like path segment, or a user and password), so it is stored sealed. */
export const carriesKey = (url: string): boolean => maskUrl(url) !== url;

/**
 * A URL a user gave, as its row stores it: one that carries a key is sealed in `sealed`, and `url` holds its masked
 * copy for the apps and the overlay's guard, which reads only its origin. Any other URL is stored as it is.
 */
export async function sealUrl(url: string, table: UrlTable, id: string): Promise<{ url: string; sealed?: string }> {
  if (!carriesKey(url)) return { url };
  return { url: maskUrl(url), sealed: await sealToken(url, { table, field: URLS[table].sealed, id } as SealedAt) };
}

/** The URL a row fetches: its sealed one opened, or the plain one a row from before sealUrl keeps. */
export async function openUrl(row: { _id: string; url?: string; baseUrl?: string; sealedUrl?: string; sealedBaseUrl?: string }, table: UrlTable): Promise<string> {
  const { plain, sealed } = URLS[table];
  const value = row[sealed];
  return value ? openToken(value, { table, field: sealed, id: row._id } as SealedAt) : (row[plain] ?? '');
}

/** A stored value reseal may change: a sealed secret, a plain one, or a plain URL that carries a key (`url`). */
type Stored = { table: Table; id: string; field: string; value: string; url?: true };

async function storedSecrets(ctx: QueryCtx, only?: { table: Table; id: string }): Promise<Stored[]> {
  const out: Stored[] = [];
  for (const table of only ? [only.table] : TABLES) {
    const rowId = only ? ctx.db.normalizeId(table as TableNames, only.id) : null;
    const rows = only ? (rowId ? [await ctx.db.get(rowId)] : []) : await ctx.db.query(table).collect();
    for (const row of rows as (Record<string, unknown> | null)[]) {
      if (!row) continue;
      for (const field of SEALED[table]) {
        const value = row[field];
        if (typeof value === 'string' && value) out.push({ table, id: row._id as string, field, value });
      }
      const u = table in URLS ? URLS[table as UrlTable] : null;
      const plain = u ? row[u.plain] : undefined;
      if (u && typeof plain === 'string' && !row[u.sealed] && carriesKey(plain)) out.push({ table, id: row._id as string, field: u.plain, value: plain, url: true });
    }
  }
  return out;
}

/** The deploy gate: `npx convex run tokens:plainCount` counts the rows, in every table above, that still hold a plain secret. It returns no secret. */
export const plainCount = internalQuery({
  args: {},
  handler: async (ctx): Promise<number> => new Set((await storedSecrets(ctx)).filter((s) => !s.url && !isSealed(s.value)).map((s) => s.id)).size,
});

/** The sealed secrets, and the plain URLs that carry a key, of every row or of one row, for reseal and bindRow. */
export const resealable = internalQuery({
  args: { table: v.optional(v.union(...TABLES.map((t) => v.literal(t)))), id: v.optional(v.string()) },
  handler: async (ctx, { table, id }): Promise<Stored[]> => (await storedSecrets(ctx, table && id !== undefined ? { table, id } : undefined)).filter((s) => s.url || isSealed(s.value)),
});

/**
 * What reseal would change in `stored`, each with what it opens to: every secret not yet bound to its row under
 * KEPLER_ENCRYPTION_KEY (v1, v2, another key, or still waiting for its row), null when no key opens it; and every plain
 * URL that carries a key.
 */
async function stale(stored: Stored[], k: { current: Key; open: Key[] }): Promise<{ s: Stored; plain: string | null }[]> {
  const out: { s: Stored; plain: string | null }[] = [];
  for (const s of stored) {
    if (s.url) {
      out.push({ s, plain: s.value });
      continue;
    }
    const at = { table: s.table, field: s.field, id: s.id } as SealedAt;
    const f = formatOf(s.value);
    if (f?.prefix === V3 && f.kid === k.current.kid && (await unseal(s.value, at, k, true))) continue;
    const opened = await unseal(s.value, at, k);
    if (!opened?.bound) out.push({ s, plain: opened?.plain ?? null });
  }
  return out;
}

/**
 * The rotation gate: `npx convex run tokens:staleCount` counts the rows holding a secret reseal would change (plain,
 * v1, v2, another key, not yet bound to its row, or a URL that carries a key stored plain). It reads 0 once a rotation
 * or an upgrade has finished, and returns no secret. Rows from before v3 count here until reseal runs, and work as they are.
 */
export const staleCount = internalAction({
  args: {},
  handler: async (ctx): Promise<number> => {
    const k = await keys();
    if (!k) throw new Error('This deployment has no KEPLER_ENCRYPTION_KEY');
    const left = await stale(await ctx.runQuery(internal.tokens.resealable, {}), k);
    const plain = (await ctx.runQuery(internal.tokens.plainRows, {})).filter((id) => !left.some(({ s }) => s.id === id));
    return new Set(left.map(({ s }) => s.id)).size + plain.length;
  },
});

/** The rows that still hold a plain secret, for staleCount. Ids only. */
export const plainRows = internalQuery({
  args: {},
  handler: async (ctx): Promise<string[]> => [...new Set((await storedSecrets(ctx)).filter((s) => !s.url && !isSealed(s.value)).map((s) => s.id))],
});

/** Swaps one sealed value for its reseal, unless the row changed meanwhile (a refresh stored a new token). */
export const replaceSealed = internalMutation({
  args: { table: v.union(...TABLES.map((t) => v.literal(t))), id: v.string(), field: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, { table, id, field, from, to }): Promise<boolean> => {
    if (!(SEALED[table] as readonly string[]).includes(field) || !isSealed(to)) throw new Error('Not a sealed field');
    const rowId = ctx.db.normalizeId(table as TableNames, id) as Id<Table> | null;
    const row = rowId && (await ctx.db.get(rowId));
    if (!rowId || !row || (row as Record<string, unknown>)[field] !== from) return false;
    await ctx.db.patch(rowId, { [field]: to } as never);
    return true;
  },
});

/** Stores a plain URL that carries a key the way sealUrl would have, sealed beside its masked copy, unless the row changed meanwhile. */
export const replaceUrl = internalMutation({
  args: { table: v.union(v.literal('toolSources'), v.literal('modelProviders')), id: v.string(), from: v.string(), url: v.string(), sealed: v.string() },
  handler: async (ctx, { table, id, from, url, sealed }): Promise<boolean> => {
    if (!isSealed(sealed)) throw new Error('Not sealed');
    const { plain, sealed: field } = URLS[table];
    const rowId = ctx.db.normalizeId(table, id);
    const row = rowId ? ((await ctx.db.get(rowId)) as Record<string, unknown> | null) : null;
    if (!rowId || !row || row[plain] !== from || row[field]) return false;
    await ctx.db.patch(rowId, { [plain]: url, [field]: sealed } as never);
    return true;
  },
});

/** Reseals what stale() finds in `stored`, and counts. */
async function resealAll(ctx: Pick<ActionCtx, 'runMutation'>, stored: Stored[], k: { current: Key; open: Key[] }) {
  const counts = { resealed: 0, skipped: 0, failed: 0 };
  for (const { s, plain } of await stale(stored, k)) {
    if (plain === null) {
      counts.failed++;
      continue;
    }
    let done: boolean;
    if (s.url) {
      const table = s.table as UrlTable;
      const { url, sealed } = await sealUrl(plain, table, s.id);
      done = !!sealed && (await ctx.runMutation(internal.tokens.replaceUrl, { table, id: s.id, from: s.value, url, sealed }));
    } else {
      const to = await sealToken(plain, { table: s.table, field: s.field, id: s.id } as SealedAt);
      done = await ctx.runMutation(internal.tokens.replaceSealed, { table: s.table, id: s.id, field: s.field, from: s.value, to });
    }
    if (done) counts.resealed++;
    else counts.skipped++;
  }
  return counts;
}

/**
 * `npx convex run tokens:reseal` rewrites everything staleCount counts: each sealed secret is opened with
 * KEPLER_ENCRYPTION_KEY or KEPLER_ENCRYPTION_KEY_PREVIOUS and sealed again as v3 under KEPLER_ENCRYPTION_KEY, bound to its
 * row, and each plain URL that carries a key is sealed. It returns counts only. A secret that opens with neither key,
 * or was moved from another row, is left as it is and counted in `failed`. A plain secret is never sealed here (Kepler
 * refuses it and the owner reconnects), so it stays in staleCount. Running it again is safe, and running it is never
 * required: everything it would change works as it is.
 */
export const reseal = internalAction({
  args: {},
  handler: async (ctx): Promise<{ resealed: number; skipped: number; failed: number }> => {
    const k = await keys();
    if (!k) throw new Error('This deployment has no KEPLER_ENCRYPTION_KEY to reseal with');
    return resealAll(ctx, await ctx.runQuery(internal.tokens.resealable, {}), k);
  },
});

/**
 * Binds a new row's secrets, sealed before the row existed (id ''), to the row. Best effort: a secret it can't bind
 * still opens, and tokens:reseal binds it later.
 */
export async function bindRow(ctx: Pick<ActionCtx, 'runQuery' | 'runMutation'>, table: Table, id: string): Promise<void> {
  try {
    const k = await keys();
    if (k) await resealAll(ctx, await ctx.runQuery(internal.tokens.resealable, { table, id }), k);
  } catch (e) {
    console.warn(`tokens: a new ${table} row's secrets weren't bound to it (${e instanceof Error ? e.message : 'unknown error'}); tokens:reseal binds them`);
  }
}
