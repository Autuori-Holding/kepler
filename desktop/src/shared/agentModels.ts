// The chat pickers' models: the models the keys connected in Settings › Chats offer (convex/models.ts agentOptions),
// in the shape the shared ModelPicker takes (CapyModelList), so it looks and behaves like the composer's Capy picker.
// Each model gets an id with its company prefix for the picker's grouping and marks. A model Capy's catalog also lists
// takes the catalog's id and name, so a row reads and looks exactly like the composer's; `refs` maps it back to the
// provider and model the backend stores. A model's reasoning efforts are the catalog's for it (the house model's only
// those its gateway takes, or exactly the ones its gateway lists for that model), so the picker's effort row shows
// exactly the levels a plain chat can run at. The Mac and phone apps share this file.
import { newer, providerLabel, providerOf, resolveModel, versionOf, type CapyModel, type CapyModelList, type ModelChoice, type ReasoningMode } from './capyModels';
import { t } from './i18n';

/** One connected provider and the models it offers, as models:agentOptions lists them. */
/**
 * `labels`: names for model ids that aren't names themselves, like the house model's "sonnet" (Claude Sonnet). `efforts`:
 * the only efforts it takes. `modelEfforts`: the efforts one model takes, when its provider lists them per model.
 */
export interface AgentModelOption { provider: string; kind: string; name: string; baseUrl?: string; active: boolean; models: string[]; labels?: Record<string, string>; efforts?: ReasoningMode[]; modelEfforts?: Record<string, ReasoningMode[]>; error?: string }
/** The pick as models:agentModel returns it, with the effort new plain chats start at. */
export interface AgentModelState { pick: { provider: string; kind: string; name: string; model: string; reasoning?: ReasoningMode } | null; missing: boolean }
/** What the picker needs of models:status: the providers (never a key), the deployment's house model while it can answer, and names for its model ids. */
export interface AgentModelStatus { active: { kind: string; name: string; model: string } | null; providers: { _id: string; kind: string; name: string; model: string; active: boolean; baseUrl?: string }[]; house: { id: string; name: string; model: string; efforts?: ReasoningMode[] } | null; labels?: Record<string, string>; modelEfforts?: Record<string, ReasoningMode[]> }

/** A model as the backend stores it, and the reasoning effort picked with it. */
export interface AgentModelRef { provider: string; model: string; reasoning?: ReasoningMode }

/** The company part of a picker id: the provider's own, else an OpenAI-compatible server's host. */
function prefix(kind: string, baseUrl?: string): string {
  if (kind === 'anthropic' || kind === 'openai' || kind === 'house') return kind;
  try {
    const host = new URL(baseUrl ?? '').hostname;
    return /^(localhost|[\d.]+|\[.*\])$/.test(host) ? 'local' : host.split('.').slice(-2)[0] || 'local';
  } catch {
    return 'local';
  }
}

/** Companies a gateway names differently from Capy's catalog: spacexai/grok-4.7 is Capy's xai/grok-4.7. */
const SAME_COMPANY: Record<string, string> = { spacexai: 'xai', alibaba: 'qwen' };

/**
 * A model's picker id: a model id that already names its company (anthropic/claude-sonnet-5.5) keeps it, in the
 * company's spelling Capy uses, else the provider's prefix goes on.
 */
export function agentPickerId(kind: string, model: string, baseUrl?: string): string {
  if (!model.includes('/')) return `${prefix(kind, baseUrl)}/${model}`;
  const company = model.slice(0, model.indexOf('/'));
  return SAME_COMPANY[company] ? `${SAME_COMPANY[company]}${model.slice(company.length)}` : model;
}

/** Ids compared across spellings: Capy writes claude-opus-5-5 where a gateway writes claude-opus-5.5. */
const sameId = (id: string): string => id.toLowerCase().replace(/\./g, '-');

/**
 * A model's row as the composer shows it: Capy's id and name when its catalog lists the model, else its own id and
 * `label`. Its efforts are `own` when its provider lists that model's (the house gateway does), else the catalog's,
 * only `efforts` among them when the provider names its own, else none.
 */
function rowOf(catalog: CapyModelList | null | undefined, id: string, label: string | undefined, efforts?: readonly ReasoningMode[], own?: readonly ReasoningMode[]): { id: string; name: string; reasoningModes: ReasoningMode[] } {
  const hit = catalog?.items.find((m) => sameId(m.id) === sameId(id));
  const row = hit ? { id: hit.id, name: hit.name } : { id, name: label ?? id.slice(id.indexOf('/') + 1) };
  if (own) return { ...row, reasoningModes: [...own] };
  return { ...row, reasoningModes: !hit ? [] : efforts ? hit.reasoningModes.filter((r) => efforts.includes(r)) : hit.reasoningModes };
}

/**
 * The composer's order: companies as Capy's catalog first names them, then any it doesn't by name; each company's
 * models in catalog order, then any it doesn't list newest version first.
 */
function composerOrder(catalog: CapyModelList | null | undefined): (a: CapyModel, b: CapyModel) => number {
  const items = catalog?.items ?? [];
  const at = new Map(items.map((m, i) => [m.id, i]));
  const companies = new Map<string, number>();
  for (const m of items) if (!companies.has(providerOf(m.id))) companies.set(providerOf(m.id), companies.size);
  const company = (m: CapyModel): number => companies.get(providerOf(m.id)) ?? companies.size;
  const place = (m: CapyModel): number => at.get(m.id) ?? items.length;
  return (a, b) =>
    company(a) - company(b) ||
    providerLabel(providerOf(a.id)).localeCompare(providerLabel(providerOf(b.id))) ||
    place(a) - place(b) ||
    newer(versionOf(b.id), versionOf(a.id)) ||
    a.name.localeCompare(b.name, undefined, { numeric: true });
}

const billing = (o: Pick<AgentModelOption, 'kind' | 'name' | 'baseUrl'>): string => {
  if (o.kind === 'house') return t('agents.panel.model.houseKey');
  if (o.kind !== 'openaiCompatible') return t('agents.panel.model.key', { name: o.name });
  try {
    return t('agents.panel.model.server', { host: new URL(o.baseUrl ?? '').host });
  } catch {
    return t('agents.panel.model.compatServer');
  }
};

/**
 * The picker's list: every option's models (the first provider to offer an id keeps it), plus the model each connected
 * provider is set to and the house model's while the options are still loading, so the pill can name the model at once.
 * `catalog` is Capy's (the composer's), the one source of names and ids for every model it lists. `default` is the
 * model in use, which an unset pick follows. Null when no model can answer.
 */
export function agentModelList(status: AgentModelStatus, options: AgentModelOption[] | null, state: AgentModelState | null, catalog?: CapyModelList | null): { list: CapyModelList; refs: Record<string, AgentModelRef>; value: ModelChoice | null } | null {
  const known: AgentModelOption[] = [
    ...status.providers.map((p) => ({ provider: p._id, kind: p.kind, name: p.name, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), active: p.active, models: [p.model] })),
    ...(status.house && status.active?.kind === 'house' ? [{ provider: status.house.id, kind: 'house', name: status.house.name, active: true, models: [status.active.model], ...(status.labels ? { labels: status.labels } : {}), ...(status.house.efforts ? { efforts: status.house.efforts } : {}), ...(status.modelEfforts ? { modelEfforts: status.modelEfforts } : {}) }] : []),
  ];
  const items: CapyModel[] = [], refs: Record<string, AgentModelRef> = {};
  for (const o of [...(options ?? []), ...known]) {
    for (const model of o.models) {
      const row = rowOf(catalog, agentPickerId(o.kind, model, o.baseUrl), o.labels?.[model], o.efforts, o.modelEfforts?.[model]);
      if (refs[row.id]) continue;
      refs[row.id] = { provider: o.provider, model };
      items.push({ ...row, billing: billing(o), route: 'member_credential', fast: false, pro: false, ultrafast: false });
    }
  }
  const active = status.active && known.find((o) => o.active);
  const pick = state?.pick && !state.missing ? state.pick : null;
  const pickRow = pick && status.providers.find((p) => p._id === pick.provider);
  const house = pick?.kind === 'house';
  const picked = pick && rowOf(catalog, agentPickerId(pick.kind, pick.model, pickRow?.baseUrl), house ? status.labels?.[pick.model] : undefined, house ? status.house?.efforts : undefined, house ? status.modelEfforts?.[pick.model] : undefined);
  const value = picked ? { modelId: picked.id, ...(pick.reasoning ? { reasoningMode: pick.reasoning } : {}) } : null;
  if (picked && pick && !refs[picked.id]) {
    refs[picked.id] = { provider: pick.provider, model: pick.model };
    items.push({ ...picked, billing: billing({ kind: pick.kind, name: pick.name, baseUrl: pickRow?.baseUrl }), route: 'member_credential', fast: false, pro: false, ultrafast: false });
  }
  if (!active && !value) return null;
  const fallback = active ? rowOf(catalog, agentPickerId(active.kind, active.models[0], active.baseUrl), active.labels?.[active.models[0]]).id : value!.modelId;
  return { list: { items: items.sort(composerOrder(catalog)), default: { modelId: fallback, source: 'settings' } }, refs, value };
}

/** Why Kepler Agent isn't on its pick, in words, or null while it is (or nothing was picked). */
export function agentModelNote(status: AgentModelStatus | undefined, state: AgentModelState | null | undefined): string | null {
  if (!state?.pick || !state.missing) return null;
  const { kind, name, model: pick } = state.pick, fallback = status?.active?.model;
  const vars = { name, pick, model: fallback ?? '' };
  if (kind === 'house') return t(fallback ? 'agents.panel.model.signInFallback' : 'agents.panel.model.signIn', vars);
  if (kind === 'openaiCompatible') return t(fallback ? 'agents.panel.model.serverGoneFallback' : 'agents.panel.model.serverGone', vars);
  return t(fallback ? 'agents.panel.model.keyGoneFallback' : 'agents.panel.model.keyGone', vars);
}

/** A stored pick as the picker's choice, with its effort, or null when the list doesn't hold it (its key was removed). */
export function choiceOf(refs: Record<string, AgentModelRef>, pick: AgentModelRef | null | undefined): ModelChoice | null {
  const id = pick && Object.keys(refs).find((k) => refs[k]!.provider === pick.provider && refs[k]!.model === pick.model);
  return id ? { modelId: id, ...(pick!.reasoning ? { reasoningMode: pick!.reasoning } : {}) } : null;
}

/** The picker's choice as the backend stores it: the model's provider and id, and the effort picked with it. */
export function refOf(refs: Record<string, AgentModelRef>, choice: ModelChoice): AgentModelRef | null {
  const ref = refs[choice.modelId];
  return ref ? { provider: ref.provider, model: ref.model, ...(choice.reasoningMode ? { reasoning: choice.reasoningMode } : {}) } : null;
}

/**
 * What a plain chat runs on, in the picker's terms: its own model while the list holds it, else `inherit`'s (Settings ›
 * Chats' default), else the model in use; at `reasoning` (a started chat's), else the effort picked with that model, else
 * the model's own default, always fitted to the levels the model takes. Its reasoningMode is what a send carries.
 */
export function chatChoice(built: { list: CapyModelList; refs: Record<string, AgentModelRef> }, { pick, inherit, reasoning }: { pick?: AgentModelRef | null; inherit?: AgentModelRef | null; reasoning?: ReasoningMode }): ModelChoice {
  const at = choiceOf(built.refs, pick) ?? choiceOf(built.refs, inherit);
  const level = reasoning ?? at?.reasoningMode;
  return resolveModel({ chat: { modelId: at?.modelId ?? built.list.default.modelId, ...(level ? { reasoningMode: level } : {}) }, list: built.list }).choice;
}

/** Providers whose keys serve only their own company's models, so the provider is the maker. */
const FIRST_PARTY = ['anthropic', 'openai'];

/**
 * The company that made the model a plain chat runs on, for its face: the model id's company (anthropic/claude-opus-5.5),
 * else the company of the catalog row with that model id, else a first-party key's own company. Never the route: a
 * gateway, the house model or an OpenAI-compatible server it runs over names no maker. A chat keeps one model for every
 * turn, so this is its newest turn's; one started without a pick follows the default, else the model in use, as its
 * turns do. A gateway's spelling of a company reads as Capy's (agentPickerId). Null when nothing names the maker.
 */
export function chatMaker(status: AgentModelStatus | undefined, state: AgentModelState | null | undefined, model: AgentModelRef | null | undefined, catalog: CapyModelList | null | undefined): string | null {
  const byDefault = !model && state?.pick && !state.missing ? state.pick : null;
  const pick = model ?? byDefault;
  const at = pick ? { model: pick.model, kind: status?.providers.find((p) => p._id === pick.provider)?.kind ?? byDefault?.kind } : status?.active;
  if (!at) return null;
  if (at.model.includes('/')) return providerOf(agentPickerId('', at.model));
  const row = catalog?.items.find((m) => sameId(m.id.slice(m.id.indexOf('/') + 1)) === sameId(at.model));
  if (row) return providerOf(row.id);
  return at.kind && FIRST_PARTY.includes(at.kind) ? at.kind : null;
}

/** Which model Kepler Agent uses and where it runs, in words: through the house model's name, "your Anthropic key", "your server at ollama.local:11434". */
function usesLine(model: string, kind: string, name: string, baseUrl?: string): string {
  if (kind === 'house') return t('agents.panel.model.usesHouse', { model, name });
  if (kind !== 'openaiCompatible') return t('agents.panel.model.usesKey', { model, name });
  try {
    return t('agents.panel.model.usesServer', { model, host: new URL(baseUrl ?? '').host });
  } catch {
    return t('agents.panel.model.usesCompat', { model });
  }
}

/**
 * The page's one line on which model Kepler Agent answers with and where it comes from: its pick while that still works,
 * else the model in use. "Uses Claude Sonnet through Brain", "Uses claude-opus-4-5 through your Anthropic key".
 */
export function agentModelLine(status: AgentModelStatus | undefined, state: AgentModelState | null | undefined): string | null {
  if (!status) return null;
  const pick = state?.pick && !state.missing ? state.pick : null;
  const at = pick ?? status.active;
  if (!at) return t('agents.panel.model.none');
  const row = pick ? status.providers.find((p) => p._id === pick.provider) : status.providers.find((p) => p.active);
  const label = at.kind === 'house' ? status.labels?.[at.model] ?? at.model : at.model;
  return usesLine(label, at.kind, at.name, row?.baseUrl);
}
