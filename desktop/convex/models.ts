// Settings › Chats: the model behind task drafts, Captain summaries and Kepler Agent. A user connects their own
// Anthropic or OpenAI key, or an OpenAI-compatible server; keys are sealed under KEPLER_ENCRYPTION_KEY (convex/tokens.ts)
// and never leave internal functions. With no connected model active, a deployment with the overlay's model
// (convex/overlay.ts, the house model) and an agent connection uses that on the connection's token.
import { ConvexError, v, type ObjectType } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import { userAction, userMutation, userQuery } from './lib';
import { cleanBaseUrl, KIND_NAMES, listModels, suggestModel, type ModelEndpoint } from './providers/models';
import { convexOverlay, type HouseModel } from './overlay';
import { accessToken } from './integrations';
import { ProviderError } from './providers/shared';
import { maskUrl, urlRefusal } from './net';
import { bindRow, openToken, openUrl, sealInput, sealUrl } from './tokens';
import { CANVAS } from '../src/shared/canvasAgent';
import { modelFamily, newer, REASONING_MODES, versionOf, type ReasoningMode } from '../src/shared/capyModels';
import { reasoningMode } from './integrationsSchema';

export const modelKind = v.union(v.literal('anthropic'), v.literal('openai'), v.literal('openaiCompatible'));

/** One connected model provider. At most one row is active; none active means the house model when the agent is connected. */
export const modelProviderFields = {
  kind: modelKind,
  /** The base URL of an OpenAI-compatible server, e.g. http://localhost:11434/v1; its masked copy when it carries a key (tokens.ts sealUrl). */
  baseUrl: v.optional(v.string()),
  /** The base URL sealed, when it carries a key; rows from before sealing keep it plain in baseUrl. */
  sealedBaseUrl: v.optional(v.string()),
  /** Sealed (tokens.ts); empty for an OpenAI-compatible server without a key. */
  apiKey: v.string(),
  model: v.string(),
  active: v.boolean(),
  createdAt: v.number(),
};

type Row = Doc<'modelProviders'>;

/** What the apps see of a provider: never the key, and its base URL masked (maskUrl). */
const shown = (p: Row) => ({ _id: p._id, kind: p.kind, name: KIND_NAMES[p.kind], model: p.model, active: p.active, hasKey: !!p.apiKey, ...(p.baseUrl ? { baseUrl: shownUrl(p) } : {}) });

/** A base URL as the apps see it: a sealed one's masked copy as stored, a plain one masked. */
const shownUrl = (p: Pick<Row, 'baseUrl' | 'sealedBaseUrl'>): string => (p.sealedBaseUrl ? p.baseUrl ?? '' : maskUrl(p.baseUrl ?? ''));

/** The kind the apps see for the overlay's model, whatever this deployment names it. */
export const HOUSE = 'house';

/** The overlay's model while its agent connection is signed in, else null. */
async function houseModel(ctx: QueryCtx) {
  const m = convexOverlay.model;
  if (!m) return null;
  const c = await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).first();
  return c && !c.signedOut ? m : null;
}

/** The house model's catalog as last read, kept as a `prefs` row: { at, models }. */
const HOUSE_CATALOG = 'houseCatalog';
/** How long a catalog read stands before the pickers read it again. */
export const HOUSE_CATALOG_TTL = 10 * 60_000;

async function storedCatalog(ctx: QueryCtx): Promise<{ at: number; models: HouseModel[] } | null> {
  try {
    const c = JSON.parse((await prefRow(ctx, HOUSE_CATALOG))?.value ?? 'null') as { at?: unknown; models?: unknown } | null;
    return c && typeof c.at === 'number' && Array.isArray(c.models) && c.models.length ? { at: c.at, models: c.models as HouseModel[] } : null;
  } catch {
    return null;
  }
}

/** Every model the house model serves: its catalog as last read, else the overlay's own list, else its one model. */
async function houseServed(ctx: QueryCtx): Promise<HouseModel[]> {
  const m = convexOverlay.model;
  if (!m) return [];
  return (await storedCatalog(ctx))?.models ?? m.models ?? [{ id: m.model, label: m.model }];
}

/** The newest generation of each family served, as the composer lists only current models: GPT-6.2 Sol, not GPT-6.1 Sol too. */
const current = (served: HouseModel[]): HouseModel[] => served.filter((m) => !served.some((o) => modelFamily(o.id) === modelFamily(m.id) && newer(versionOf(o.id), versionOf(m.id)) > 0));

/** The house model's choices, as the pickers list them. */
const houseModels = async (ctx: QueryCtx): Promise<HouseModel[]> => current(await houseServed(ctx));

/**
 * The house choice a saved model names: by its id or an alias, moved up to the newest generation of its family served
 * (a pick saved as openai/gpt-6.1-sol runs on GPT-6.2 Sol once that's served), else the house model's own.
 */
async function houseChoice(ctx: QueryCtx, model: string | undefined): Promise<string> {
  const served = await houseServed(ctx), shown = current(served);
  const id = served.find((m) => m.id === model || (!!m.alias && m.alias === model))?.id ?? model ?? '';
  return (shown.find((m) => m.id === id) ?? shown.find((m) => modelFamily(m.id) === modelFamily(id)))?.id ?? convexOverlay.model!.model;
}

/** The picker's names for every model the house model serves. */
const houseLabels = async (ctx: QueryCtx): Promise<Record<string, string>> => Object.fromEntries((await houseServed(ctx)).map((m) => [m.id, m.label]));
/** The efforts each served model takes, for the models whose efforts its gateway lists; nothing when it lists none. */
async function houseModelEfforts(ctx: QueryCtx): Promise<{ modelEfforts?: Record<string, ReasoningMode[]> }> {
  const listed = (await houseServed(ctx)).flatMap((m) => (m.efforts ? [[m.id, m.efforts] as const] : []));
  return listed.length ? { modelEfforts: Object.fromEntries(listed) } : {};
}
/** The efforts the house model takes, when it names them: the pickers offer only those. */
const houseEfforts = (): { efforts: ReasoningMode[] } | Record<string, never> => convexOverlay.model?.efforts ? { efforts: convexOverlay.model.efforts } : {};

const activeRow = (ctx: QueryCtx) => ctx.db.query('modelProviders').withIndex('by_active', (q) => q.eq('active', true)).first();

/**
 * Which model answers, for Settings › Chats and the pickers. `active` is null when nothing can answer;
 * `house` names the overlay's model while it can answer (its `kind` is 'house' for the apps).
 */
export const status = userQuery({
  args: {},
  handler: async (ctx) => {
    const [rows, house, on] = await Promise.all([ctx.db.query('modelProviders').collect(), houseModel(ctx), activeRow(ctx)]);
    const active = on ? { kind: on.kind as string, name: KIND_NAMES[on.kind], model: on.model } : house ? { kind: HOUSE, name: house.name, model: house.model } : null;
    const names: { labels?: Record<string, string>; modelEfforts?: Record<string, ReasoningMode[]> } = house && (house.models || house.catalog) ? { labels: await houseLabels(ctx), ...(await houseModelEfforts(ctx)) } : {};
    return { active, providers: rows.map(shown), house: house && { id: house.id, name: house.name, model: house.model, ...houseEfforts() }, ...names };
  },
});

/**
 * Settings › Chats, kept as a `prefs` row so it holds across devices. `agentModel` is the model new chats start on: a
 * connected provider's id, or the house model's, and the model on it; with none, chats run on the model in use. A
 * chat's own pick (agentChats.model) wins over it for that chat, and task drafts and Captain summaries run on it too.
 * `reasoning` is the effort new plain chats start at; only plain chats run on it.
 */
const AGENT_MODEL = 'agentModel';
export type AgentPick = { provider: string; kind: Row['kind'] | typeof HOUSE; model: string };
type DefaultPick = AgentPick & { reasoning?: ReasoningMode };

function readPick(value: string | undefined): DefaultPick | null {
  try {
    const p = JSON.parse(value ?? 'null') as Partial<DefaultPick> | null;
    if (p && typeof p.provider === 'string' && typeof p.kind === 'string' && typeof p.model === 'string') {
      const { reasoning, ...pick } = p as DefaultPick;
      return { ...pick, ...((REASONING_MODES as readonly string[]).includes(reasoning ?? '') ? { reasoning } : {}) };
    }
  } catch { /* unreadable: follows the model in use */ }
  return null;
}

const prefRow = (ctx: QueryCtx, name: string) => ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', name)).unique();

async function agentPickRow(ctx: QueryCtx) {
  const row = await prefRow(ctx, AGENT_MODEL);
  return { row, pick: readPick(row?.value) };
}

/** The effort Settings › Chats starts new plain chats at, or undefined for the provider's own. */
export const defaultReasoning = async (ctx: QueryCtx): Promise<ReasoningMode | undefined> => (await agentPickRow(ctx)).pick?.reasoning;

/** Where the pick runs: its provider row, or the house model; null when its key was removed or the agent is signed out. */
async function pickTarget(ctx: QueryCtx, pick: AgentPick): Promise<Row | typeof HOUSE | null> {
  if (pick.provider === convexOverlay.model?.id) return (await houseModel(ctx)) ? HOUSE : null;
  const id = ctx.db.normalizeId('modelProviders', pick.provider);
  return (id && (await ctx.db.get(id))) || null;
}

/** A pick as the apps show it, and `missing` when its key was removed or the agent's sign-in is gone. */
async function shownPick(ctx: QueryCtx, pick: DefaultPick | null) {
  if (!pick) return { pick: null, missing: false };
  const house = pick.provider === convexOverlay.model?.id ? convexOverlay.model : null;
  const kind = house ? HOUSE : pick.kind, name = house ? house.name : KIND_NAMES[pick.kind as Row['kind']] ?? pick.kind;
  return { pick: { provider: pick.provider, kind: kind as string, name, model: house ? await houseChoice(ctx, pick.model) : pick.model, ...(pick.reasoning ? { reasoning: pick.reasoning } : {}) }, missing: !(await pickTarget(ctx, pick)) };
}

/** Checks a provider and model the apps picked, refusing one that isn't connected. */
export async function makePick(ctx: QueryCtx, provider: string, model: string | undefined): Promise<AgentPick> {
  const house = convexOverlay.model;
  if (house && provider === house.id) {
    if (!(await houseModel(ctx))) throw new ConvexError(`${house.name} needs the agent’s sign-in in Settings → Integrations`);
    return { provider, kind: HOUSE, model: await houseChoice(ctx, model) };
  }
  const id = ctx.db.normalizeId('modelProviders', provider), p = id && (await ctx.db.get(id));
  if (!p) throw new ConvexError('That model isn’t connected any more');
  if (!model?.trim()) throw new ConvexError('Pick a model');
  return { provider, kind: p.kind, model: model.trim() };
}

async function savePref(ctx: MutationCtx, name: string, value: string | null): Promise<void> {
  const row = await prefRow(ctx, name);
  if (value === null) return void (row && (await ctx.db.delete(row._id)));
  if (!row) await ctx.db.insert('prefs', { name, value });
  else if (row.value !== value) await ctx.db.patch(row._id, { value });
}

/** The model new chats start on, for the pickers: the pick (null follows the model in use), and whether it's gone. */
export const agentModel = userQuery({
  args: {},
  handler: async (ctx) => shownPick(ctx, (await agentPickRow(ctx)).pick),
});

/** Picks the model new chats start on and the effort new plain chats start at; no `provider` hands it back to the model in use. */
export const setAgentModel = userMutation({
  args: { provider: v.optional(v.string()), model: v.optional(v.string()), reasoning: v.optional(reasoningMode) },
  handler: async (ctx, { provider, model, reasoning }): Promise<void> => savePref(ctx, AGENT_MODEL, provider ? JSON.stringify({ ...(await makePick(ctx, provider, model)), ...(reasoning ? { reasoning } : {}) }) : null),
});

/** A connected provider's endpoint as stored, its key and URL still sealed (openEndpoint opens them). */
type Stored = Pick<Row, '_id' | 'kind' | 'apiKey' | 'baseUrl' | 'sealedBaseUrl' | 'model'>;

type Endpoint = Stored | { kind: typeof HOUSE; model: string };

/** The pick's endpoint, or null when it can't answer any more. */
async function pickEndpoint(ctx: QueryCtx, pick: AgentPick | null | undefined): Promise<Endpoint | null> {
  const at = pick && (await pickTarget(ctx, pick));
  if (!pick || !at) return null;
  return at === HOUSE ? { kind: HOUSE, model: await houseChoice(ctx, pick.model) } : { _id: at._id, kind: at.kind, apiKey: at.apiKey, baseUrl: at.baseUrl, sealedBaseUrl: at.sealedBaseUrl, model: pick.model };
}

/** What generate() runs a Kepler Agent chat on: its own pick, else the default, else null to follow the model in use. */
export const agentEndpoint = internalQuery({
  args: { chatId: v.optional(v.id('agentChats')) },
  handler: async (ctx, { chatId }): Promise<Endpoint | null> => {
    const chat = chatId ? await ctx.db.get(chatId) : null;
    return (await pickEndpoint(ctx, chat?.model as AgentPick | undefined)) ?? pickEndpoint(ctx, (await agentPickRow(ctx)).pick);
  },
});

/**
 * The kind and model a chat with this pick answers on, as generate() resolves it: the pick, else the default, else the
 * model in use, else the house model; null when nothing answers. Plain chats check attachments against it (chatFiles.ts).
 */
export async function chatRuns(ctx: QueryCtx, pick: AgentPick | null | undefined): Promise<{ kind: string; model: string } | null> {
  const e = (await pickEndpoint(ctx, pick)) ?? (await pickEndpoint(ctx, (await agentPickRow(ctx)).pick));
  if (e) return { kind: e.kind, model: e.model };
  const on = await activeRow(ctx);
  if (on) return { kind: on.kind, model: on.model };
  const house = await houseModel(ctx);
  return house ? { kind: HOUSE, model: house.model } : null;
}

/** What task drafts and Captain summaries run on: the default chat model, else null for the model in use. */
export const backgroundEndpoint = internalQuery({
  args: {},
  handler: async (ctx): Promise<Endpoint | null> => pickEndpoint(ctx, (await agentPickRow(ctx)).pick),
});

/** The connected providers, the one in use first, and whether the house model can answer: what Kepler Agent's picker lists. */
export const connected = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query('modelProviders').collect();
    return { rows: [...rows.filter((r) => r.active), ...rows.filter((r) => !r.active)], house: !!(await houseModel(ctx)) };
  },
});

/** The house model's choices, their names and efforts, and when its catalog was last read (0 never). */
export const houseOptions = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ models: string[]; labels: Record<string, string>; modelEfforts?: Record<string, ReasoningMode[]>; at: number }> => ({
    models: (await houseModels(ctx)).map((m) => m.id),
    labels: await houseLabels(ctx),
    ...(await houseModelEfforts(ctx)),
    at: (await storedCatalog(ctx))?.at ?? 0,
  }),
});

export const saveHouseCatalog = internalMutation({
  args: { models: v.array(v.object({ id: v.string(), label: v.string(), alias: v.optional(v.string()), efforts: v.optional(v.array(reasoningMode)) })) },
  handler: async (ctx, { models }): Promise<void> => savePref(ctx, HOUSE_CATALOG, JSON.stringify({ at: Date.now(), models })),
});

/** A gateway id names its company: anthropic/claude-opus-5.5. */
const HOUSE_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

/**
 * Reads the house model's catalog again once the last read is older than HOUSE_CATALOG_TTL, on the agent connection's
 * token. A read that fails or comes back empty keeps the last one (or the overlay's own list), so the pickers never empty.
 */
async function refreshHouseCatalog(ctx: ActionCtx, at: number): Promise<boolean> {
  const read = convexOverlay.model?.catalog;
  if (!read || Date.now() - at < HOUSE_CATALOG_TTL) return false;
  const c = await ctx.runQuery(internal.ai.canvasConnection, {});
  if (!c) return false;
  try {
    const models = (await read(await accessToken(ctx, c))).filter((m) => HOUSE_ID.test(m.id) && m.label.trim()).map((m) => ({ id: m.id, label: m.label.trim(), ...(m.alias ? { alias: m.alias } : {}), ...(m.efforts ? { efforts: m.efforts.filter((e) => REASONING_MODES.includes(e)) } : {}) }));
    if (!models.length) return false;
    await ctx.runMutation(internal.models.saveHouseCatalog, { models });
    return true;
  } catch (e) {
    console.warn('house model catalog read failed; the last one stands', e instanceof Error ? e.message : String(e));
    return false;
  }
}

/**
 * Every model the pickers offer: the house model's choices while the agent is signed in (its catalog, read again when
 * stale), then each connected key's models as its provider lists them (the one in use first). A provider that doesn't
 * answer still offers the model it's set to.
 */
export const agentOptions = userAction({
  args: {},
  handler: async (ctx): Promise<{ provider: string; kind: string; name: string; baseUrl?: string; active: boolean; models: string[]; labels?: Record<string, string>; efforts?: ReasoningMode[]; modelEfforts?: Record<string, ReasoningMode[]>; error?: string }[]> => {
    const { rows, house } = await ctx.runQuery(internal.models.connected, {});
    const m = house ? convexOverlay.model : undefined;
    let options = m ? await ctx.runQuery(internal.models.houseOptions, {}) : null;
    if (m && options && (await refreshHouseCatalog(ctx, options.at))) options = await ctx.runQuery(internal.models.houseOptions, {});
    const brain = m && options ? [{ provider: m.id, kind: HOUSE, name: m.name, active: !rows.some((r) => r.active), models: options.models, labels: options.labels, ...(options.modelEfforts ? { modelEfforts: options.modelEfforts } : {}), ...houseEfforts() }] : [];
    const listed = await Promise.all(rows.map(async (r) => {
      try {
        const models = await listModels(await openEndpoint(r));
        return { models: models.includes(r.model) ? models : [r.model, ...models] };
      } catch (e) {
        return { models: [r.model], error: e instanceof Error ? e.message : String(e) };
      }
    }));
    const keys = rows.map((r, i) => ({ provider: r._id as string, kind: r.kind as string, name: KIND_NAMES[r.kind], ...(r.baseUrl ? { baseUrl: shownUrl(r) } : {}), active: r.active, ...listed[i] }));
    return brain[0]?.active ? [...brain, ...keys] : [...keys, ...brain];
  },
});

/** The endpoint generate() calls: the active row with its key opened, or null for the overlay's model or nothing. */
export const activeEndpoint = internalQuery({
  args: {},
  handler: async (ctx): Promise<Stored | null> => {
    const on = await activeRow(ctx);
    return on ? { _id: on._id, kind: on.kind, apiKey: on.apiKey, baseUrl: on.baseUrl, sealedBaseUrl: on.sealedBaseUrl, model: on.model } : null;
  },
});

export async function openEndpoint(row: Stored): Promise<ModelEndpoint> {
  const baseUrl = row.baseUrl || row.sealedBaseUrl ? await openUrl(row, 'modelProviders') : '';
  return { kind: row.kind, apiKey: row.apiKey ? await openToken(row.apiKey, { table: 'modelProviders', field: 'apiKey', id: row._id }) : '', ...(baseUrl ? { baseUrl } : {}), model: row.model };
}

/** A provider's refusal as a ConvexError, so production shows its words instead of "Server Error". */
function shownError(e: unknown): never {
  if (e instanceof ProviderError) throw new ConvexError(e.message);
  throw e;
}

const endpointArgs = { kind: modelKind, apiKey: v.string(), baseUrl: v.optional(v.string()) };

function endpoint({ kind, apiKey, baseUrl }: ObjectType<typeof endpointArgs>): Omit<ModelEndpoint, 'model'> {
  const key = apiKey.trim();
  if (kind !== 'openaiCompatible') {
    if (!key) throw new ConvexError(`Paste your ${KIND_NAMES[kind]} API key`);
    return { kind, apiKey: key };
  }
  const url = cleanBaseUrl(baseUrl ?? '');
  if (!url) throw new ConvexError('Enter the server’s base URL, like https://openrouter.ai/api/v1');
  const why = urlRefusal(url);
  if (why) throw new ConvexError(why);
  return { kind, apiKey: key, baseUrl: url };
}

/** Checks a key (and base URL) by listing its models, before anything is saved. */
export const check = userAction({
  args: endpointArgs,
  handler: async (_ctx, args): Promise<{ models: string[]; suggested: string | null }> => {
    const e = endpoint(args);
    const models = await listModels(e).catch(shownError);
    return { models, suggested: suggestModel(e.kind, models) };
  },
});

/** Connects a provider on `model` and makes it the active one. */
export const connect = userAction({
  args: { ...endpointArgs, model: v.string() },
  handler: async (ctx, { model, ...args }): Promise<Id<'modelProviders'>> => {
    const e = endpoint(args), name = model.trim();
    if (!name) throw new ConvexError('Pick a model');
    const apiKey = e.apiKey ? await sealInput(e.apiKey, { table: 'modelProviders', field: 'apiKey', id: '' }) : '';
    const url = e.baseUrl ? await sealUrl(e.baseUrl, 'modelProviders', '') : null;
    await listModels(e).catch(shownError);
    const id = await ctx.runMutation(internal.models.insert, { kind: e.kind, apiKey, ...(url ? { baseUrl: url.url, ...(url.sealed ? { sealedBaseUrl: url.sealed } : {}) } : {}), model: name });
    await bindRow(ctx, 'modelProviders', id);
    return id;
  },
});

export const insert = internalMutation({
  args: { kind: modelKind, apiKey: v.string(), baseUrl: v.optional(v.string()), sealedBaseUrl: v.optional(v.string()), model: v.string() },
  handler: async (ctx, row): Promise<Id<'modelProviders'>> => {
    for (const p of await ctx.db.query('modelProviders').withIndex('by_active', (q) => q.eq('active', true)).collect()) await ctx.db.patch(p._id, { active: false });
    return ctx.db.insert('modelProviders', { ...row, active: true, createdAt: Date.now() });
  },
});

/** Makes one provider the active one; no `id` hands back to the overlay's model. */
export const use = userMutation({
  args: { id: v.optional(v.id('modelProviders')) },
  handler: async (ctx, { id }): Promise<void> => {
    if (id && !(await ctx.db.get(id))) throw new ConvexError('That model isn’t connected any more');
    for (const p of await ctx.db.query('modelProviders').collect()) if (p.active !== (p._id === id)) await ctx.db.patch(p._id, { active: p._id === id });
  },
});

export const setModel = userMutation({
  args: { id: v.id('modelProviders'), model: v.string() },
  handler: async (ctx, { id, model }): Promise<void> => {
    if (!model.trim()) throw new ConvexError('Pick a model');
    if (!(await ctx.db.get(id))) throw new ConvexError('That model isn’t connected any more');
    await ctx.db.patch(id, { model: model.trim() });
  },
});

/** The models a connected provider offers, for switching model without pasting the key again. */
export const models = userAction({
  args: { id: v.id('modelProviders') },
  handler: async (ctx, { id }): Promise<string[]> => {
    const row = await ctx.runQuery(internal.models.row, { id });
    if (!row) throw new ConvexError('That model isn’t connected any more');
    return listModels(await openEndpoint(row)).catch(shownError);
  },
});

export const row = internalQuery({
  args: { id: v.id('modelProviders') },
  handler: async (ctx, { id }) => {
    const p = await ctx.db.get(id);
    return p ? { _id: p._id, kind: p.kind, apiKey: p.apiKey, baseUrl: p.baseUrl, sealedBaseUrl: p.sealedBaseUrl, model: p.model } : null;
  },
});

/** Disconnects a provider. Removing the active one hands over to the newest other one, or to the overlay's model. */
export const remove = userMutation({
  args: { id: v.id('modelProviders') },
  handler: async (ctx, { id }): Promise<void> => {
    const p = await ctx.db.get(id);
    if (!p) return;
    await ctx.db.delete(id);
    if (!p.active) return;
    const next = await ctx.db.query('modelProviders').order('desc').first();
    if (next) await ctx.db.patch(next._id, { active: true });
  },
});
