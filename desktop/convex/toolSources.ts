// Settings → MCP servers: remote MCP servers whose tools Kepler Agent may call while it answers, like a docs search. A
// new server allows every tool it lists; the user can turn tools off, or a whole server (`disabled`), and picks which
// allowed tools run without asking (`auto`); every other call is a card with Run (src/shared/toolTrust.ts). "Run
// without asking" starts on only for read-only tools with no URL or free-text argument, and is never kept for a tool the
// overlay's guard holds to asking. Tokens are sealed under KEPLER_ENCRYPTION_KEY (convex/tokens.ts) and never leave
// internal functions. Built-in docs tools come from the private overlay (convex/overlay.ts `docs`), so the open-source
// build has none; a deployment with them and an agent connection has them, unless they're switched off here.
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation, internalQuery, type QueryCtx } from './_generated/server';
import { userAction, userMutation, userQuery } from './lib';
import { cleanServerUrl, listTools, type McpTool } from './providers/mcp';
import { ProviderError } from './providers/shared';
import { maskUrl, urlRefusal } from './net';
import { bindRow, openToken, openUrl, sealInput, sealUrl } from './tokens';
import { alwaysAsks, suggestAuto } from '../src/shared/toolTrust';
import { convexOverlay } from './overlay';
import { CANVAS } from '../src/shared/canvasAgent';

/** A tool a source allows, with what the prompt needs to describe it, the server's read-only mark, and `auto` when it runs without asking. */
const sourceTool = v.object({ name: v.string(), description: v.optional(v.string()), inputSchema: v.optional(v.any()), readOnly: v.optional(v.boolean()), auto: v.optional(v.boolean()) });

export const toolSourceFields = {
  name: v.string(),
  /** The server's URL; its masked copy when it carries a key (tokens.ts sealUrl). */
  url: v.string(),
  /** The URL sealed, when it carries a key; rows from before sealing keep it plain in url. */
  sealedUrl: v.optional(v.string()),
  /** Sealed (tokens.ts); empty for a server without a token. */
  token: v.string(),
  /** The tools Kepler Agent may call; every other tool on the server stays off. */
  tools: v.array(sourceTool),
  createdAt: v.number(),
  /** Switched off in Settings: kept with its token and tools, but Kepler Agent doesn't see it. */
  disabled: v.optional(v.boolean()),
};

type Source = Doc<'toolSources'>;

/** What the apps see of a source: never the token, and its URL masked (maskUrl). */
const shown = (s: Source) => ({ _id: s._id, name: s.name, url: s.sealedUrl ? s.url : maskUrl(s.url), hasToken: !!s.token, tools: s.tools.map((t) => t.name), auto: s.tools.filter((t) => t.auto).map((t) => t.name), ...(s.disabled ? { disabled: true } : {}) });

/** The prefs row that switches the built-in docs tools off. */
const DOCS_OFF = 'docsToolsOff';

/**
 * The built-in docs tools: `available` when this deployment's overlay has them and it has an agent connection, `on`
 * unless they were switched off. A build without the overlay never has them.
 */
async function builtinDocs(ctx: QueryCtx, canvas: boolean): Promise<{ available: boolean; on: boolean }> {
  const available = canvas && !!convexOverlay.docs;
  const off = available && (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', DOCS_OFF)).unique())?.value === '1';
  return { available, on: available && !off };
}

export const status = userQuery({
  args: {},
  handler: async (ctx) => {
    const [rows, canvas] = await Promise.all([ctx.db.query('toolSources').collect(), ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).first()]);
    const docs = await builtinDocs(ctx, !!canvas);
    const tools = convexOverlay.docs?.tools.map((s) => ({ name: s.name, description: (s.doc.split('. ')[1] ?? s.name).split(/:| \(/)[0]!.trim() }));
    return { sources: rows.map(shown), docs: docs.available && tools ? { name: convexOverlay.docs!.name, tools, on: docs.on } : null };
  },
});

/** Whether the overlay's guard covers a source's server; `agent`: the deployment has an agent connection. */
const guarded = (url: string, agent: boolean): boolean => !!convexOverlay.guard?.guards(url, agent);

/**
 * What Kepler Agent's loop needs each turn: every switched-on source with its sealed token and whether the overlay's guard
 * covers it (`guarded`), and whether the built-in docs tools are on (`docs`).
 */
export type AgentSources = { sources: (Pick<Source, '_id' | 'name' | 'url' | 'sealedUrl' | 'token' | 'tools'> & { guarded: boolean })[]; docs: boolean };

export async function agentSources(ctx: QueryCtx): Promise<AgentSources> {
  const [rows, canvas] = await Promise.all([ctx.db.query('toolSources').collect(), ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).first()]);
  const docs = await builtinDocs(ctx, !!canvas);
  return { sources: rows.filter((r) => !r.disabled).map(({ _id, name, url, sealedUrl, token, tools }) => ({ _id, name, url, ...(sealedUrl ? { sealedUrl } : {}), token, tools, guarded: guarded(url, !!canvas) })), docs: docs.on };
}

/** What Run on a tool card needs: the source with its sealed token, and whether the overlay's guard covers it. A switched-off source can't run. */
export const forRun = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const sid = ctx.db.normalizeId('toolSources', id), source = sid && (await ctx.db.get(sid));
    if (!source || source.disabled) return null;
    const canvas = !!(await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).first());
    return { source, guarded: guarded(source.url, canvas) };
  },
});

/** Whether the deployment has an agent connection, for an action that can't read the table. */
export const hasCanvas = internalQuery({ args: {}, handler: async (ctx) => !!(await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).first()) });

/** A stored source's URL and token, opened for a call. */
export const openServer = async (s: Pick<Source, '_id' | 'url' | 'sealedUrl' | 'token'>) => ({ url: await openUrl(s, 'toolSources'), ...(s.token ? { token: await openToken(s.token, { table: 'toolSources', field: 'token', id: s._id }) } : {}) });

function shownError(e: unknown): never {
  if (e instanceof ProviderError) throw new ConvexError(e.message);
  throw e;
}

function server(url: string, token: string): { url: string; token?: string } {
  const clean = cleanServerUrl(url);
  if (!clean) throw new ConvexError('Enter the MCP server’s URL, like https://example.com/mcp');
  const why = urlRefusal(clean);
  if (why) throw new ConvexError(why);
  return { url: clean, ...(token.trim() ? { token: token.trim() } : {}) };
}

/**
 * A tool as the picker shows it: `readOnly` is what the server says, `auto` whether "run without asking" starts on,
 * and `asks` that it always asks (the overlay's guard holds it to asking).
 */
type Listed = { name: string; description: string; readOnly: boolean; auto: boolean; asks: boolean };
const listed = (isGuarded: boolean) => (t: McpTool): Listed => {
  const readOnly = t.annotations?.readOnlyHint === true;
  return { name: t.name, description: (t.description ?? '').slice(0, 300), readOnly, auto: suggestAuto({ name: t.name, inputSchema: t.inputSchema, readOnly }, convexOverlay.guard, isGuarded), asks: alwaysAsks(t.name, convexOverlay.guard, isGuarded) };
};

/** Lists a server's tools before anything is saved; `readOnly` is what the server says about each. */
export const check = userAction({
  args: { url: v.string(), token: v.string() },
  handler: async (ctx, { url, token }): Promise<Listed[]> => {
    const s = server(url, token), isGuarded = guarded(s.url, await ctx.runQuery(internal.toolSources.hasCanvas, {}));
    return (await listTools(s).catch(shownError)).map(listed(isGuarded));
  },
});

/** The tools of a connected source, for changing which ones are allowed without pasting the token again. */
export const tools = userAction({
  args: { id: v.id('toolSources') },
  handler: async (ctx, { id }): Promise<Listed[]> => {
    const s = await ctx.runQuery(internal.toolSources.get, { id });
    if (!s) throw new ConvexError('That source isn’t connected any more');
    const isGuarded = guarded(s.url, await ctx.runQuery(internal.toolSources.hasCanvas, {}));
    return (await listTools(await openServer(s)).catch(shownError)).map(listed(isGuarded));
  },
});

const META = new Set(['$schema', '$id', '$comment']);
const storableKey = (k: string) => !k.startsWith('$') && k.length <= 1024 && /^[\x20-\x7e]*$/.test(k);

/**
 * A tool's input schema as Convex can store it. Convex refuses field names that start with $ or aren't plain ASCII, and
 * servers built on the official MCP SDKs send `$schema`, so metadata keys are dropped. A schema that still can't be
 * stored (a `$ref`, say) is kept as one that takes any argument, so toolTrust treats the tool as one that could send
 * text out.
 */
export function storableSchema(schema: unknown): unknown {
  let ok = true;
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(clean);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (META.has(k)) continue;
      if (!storableKey(k)) ok = false;
      out[k] = clean(x);
    }
    return out;
  };
  const cleaned = clean(schema);
  return ok ? cleaned : { type: 'object', additionalProperties: true };
}

/**
 * The allowed tools as the row keeps them. `auto` names the ones you marked to run without asking; a name that isn't
 * allowed, or a tool that always asks, never keeps it. No `auto` (an older app) keeps none, so every call asks.
 * No `names` (a server added from Settings → MCP servers) allows every tool the server lists.
 */
function pick(all: McpTool[], names: string[] | undefined, auto: string[], isGuarded: boolean) {
  const chosen = names ? all.filter((t) => names.includes(t.name)) : all;
  if (!chosen.length) throw new ConvexError('Allow at least one tool');
  return chosen.map((t) => ({
    name: t.name,
    ...(t.description ? { description: t.description.slice(0, 1000) } : {}),
    ...(t.inputSchema ? { inputSchema: storableSchema(t.inputSchema) } : {}),
    readOnly: t.annotations?.readOnlyHint === true,
    auto: auto.includes(t.name) && !alwaysAsks(t.name, convexOverlay.guard, isGuarded),
  }));
}

/**
 * Adds a server. Without `tools` it allows every tool the server lists, and without `auto` too, the ones
 * suggestAuto picks run without asking; every other call shows a card with Run.
 */
export const connect = userAction({
  args: { name: v.string(), url: v.string(), token: v.string(), tools: v.optional(v.array(v.string())), auto: v.optional(v.array(v.string())) },
  handler: async (ctx, { name, url, token, tools, auto }): Promise<Id<'toolSources'>> => {
    const label = name.trim();
    if (!label) throw new ConvexError('Name the server');
    const s = server(url, token), sealed = s.token ? await sealInput(s.token, { table: 'toolSources', field: 'token', id: '' }) : '', isGuarded = guarded(s.url, await ctx.runQuery(internal.toolSources.hasCanvas, {}));
    const all = await listTools(s).catch(shownError);
    const suggested = all.filter((t) => listed(isGuarded)(t).auto).map((t) => t.name);
    const chosen = pick(all, tools, auto ?? (tools ? [] : suggested), isGuarded);
    const stored = await sealUrl(s.url, 'toolSources', '');
    const id = await ctx.runMutation(internal.toolSources.insert, { name: label.slice(0, 60), url: stored.url, ...(stored.sealed ? { sealedUrl: stored.sealed } : {}), token: sealed, tools: chosen });
    await bindRow(ctx, 'toolSources', id);
    return id;
  },
});

export const setTools = userAction({
  args: { id: v.id('toolSources'), tools: v.array(v.string()), auto: v.optional(v.array(v.string())) },
  handler: async (ctx, { id, tools, auto }): Promise<void> => {
    const s = await ctx.runQuery(internal.toolSources.get, { id });
    if (!s) throw new ConvexError('That source isn’t connected any more');
    const isGuarded = guarded(s.url, await ctx.runQuery(internal.toolSources.hasCanvas, {}));
    await ctx.runMutation(internal.toolSources.patchTools, { id, tools: pick(await listTools(await openServer(s)).catch(shownError), tools, auto ?? [], isGuarded) });
  },
});

export const get = internalQuery({ args: { id: v.id('toolSources') }, handler: (ctx, { id }): Promise<Source | null> => ctx.db.get(id) });

export const insert = internalMutation({
  args: { name: v.string(), url: v.string(), sealedUrl: v.optional(v.string()), token: v.string(), tools: v.array(sourceTool) },
  handler: (ctx, row): Promise<Id<'toolSources'>> => ctx.db.insert('toolSources', { ...row, createdAt: Date.now() }),
});

export const patchTools = internalMutation({
  args: { id: v.id('toolSources'), tools: v.array(sourceTool) },
  handler: async (ctx, { id, tools }): Promise<void> => {
    if (await ctx.db.get(id)) await ctx.db.patch(id, { tools });
  },
});

/** Switches a server on or off without forgetting its token or tools. */
export const setEnabled = userMutation({
  args: { id: v.id('toolSources'), enabled: v.boolean() },
  handler: async (ctx, { id, enabled }): Promise<void> => {
    if (await ctx.db.get(id)) await ctx.db.patch(id, { disabled: enabled ? undefined : true });
  },
});

/** Switches the built-in docs tools on or off. */
export const setDocs = userMutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, { enabled }): Promise<void> => {
    const row = await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', DOCS_OFF)).unique();
    if (row) await ctx.db.patch(row._id, { value: enabled ? '0' : '1' });
    else if (!enabled) await ctx.db.insert('prefs', { name: DOCS_OFF, value: '1' });
  },
});

export const remove = userMutation({
  args: { id: v.id('toolSources') },
  handler: async (ctx, { id }): Promise<void> => {
    if (await ctx.db.get(id)) await ctx.db.delete(id);
  },
});
