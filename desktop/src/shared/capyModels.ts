// Capy's model catalog as Kepler's model picker shows it. Capy is the main backend, so the list is Capy's own
// (GET /v1/models, convex/capyModels.ts), never a list written into kepler: every model and provider Capy serves the
// key's owner shows up, with the reasoning efforts and modes each one takes. The Mac app, the phone app and Convex share this file.
import { t, type Key } from './i18n';

/** Reasoning efforts as Capy names them, lowest first. */
export const REASONING_MODES = ['none', 'instant', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningMode = (typeof REASONING_MODES)[number];

/** One model in Capy's catalog (ModelEncoded). `route` is how it's paid for: Capy credits, or a key or subscription. */
export interface CapyModel {
  id: string;
  name: string;
  billing: string;
  route: string;
  reasoningModes: ReasoningMode[];
  fast: boolean;
  pro: boolean;
  ultrafast: boolean;
}

/** GET /v1/models: the catalog, and the model a thread with no `model` starts on and which default supplied it. */
export interface CapyModelList {
  items: CapyModel[];
  default: { modelId: string; source: string };
}

/** A pick from the picker, in the shape Capy's API takes as `model` (ModelSelection). */
export interface ModelChoice {
  modelId: string;
  reasoningMode?: ReasoningMode;
  modes?: { fast?: boolean; pro?: boolean; ultrafast?: boolean };
}

/** The defaults Kepler keeps (convex/capyModels.ts): the workspace's, each agent's by Captain id, and the Capy project new chats and agents go in. */
export interface ModelDefaults {
  workspace: ModelChoice | null;
  agents: Record<string, ModelChoice>;
  projectId: string | null;
}

/* ---------- the picker's view of the catalog ---------- */

/** The modes a model can run in besides its effort, in the order the picker shows them. */
export const MODEL_MODES = ['fast', 'pro', 'ultrafast'] as const;
export type ModelMode = (typeof MODEL_MODES)[number];

/** Company names for the id prefixes Capy uses; any other prefix still shows, capitalised. Cosmetic only. */
export const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  zai: 'Z.ai',
  moonshotai: 'Moonshot AI',
  qwen: 'Qwen',
  minimax: 'MiniMax',
  xiaomi: 'Xiaomi',
  tencent: 'Tencent',
  meituan: 'Meituan',
  meta: 'Meta',
  nvidia: 'NVIDIA',
  mistral: 'Mistral',
  thinkingmachines: 'Thinking Machines',
};

export const providerOf = (id: string): string => (id.includes('/') ? id.slice(0, id.indexOf('/')) : 'other');
export const providerLabel = (provider: string): string => PROVIDER_LABELS[provider] ?? (provider === 'other' ? t('agents.effort.otherProvider') : provider.charAt(0).toUpperCase() + provider.slice(1));

/** How a model is paid for, as the picker hints it: a connected subscription, a key, or Capy credits (no hint). */
export type BillingKind = 'plan' | 'key' | 'credits';

/** One row of the picker. `billing` is how it's paid for; `credits` is true when that's Capy credits (no hint). */
export interface PickerModel {
  id: string;
  name: string;
  billing: string;
  credits: boolean;
  via: BillingKind;
  efforts: ReasoningMode[];
  modes: ModelMode[];
  /** A newer generation of the same model is in the catalog, so the row folds under "Show older models". */
  older: boolean;
}

export interface PickerGroup {
  provider: string;
  label: string;
  models: PickerModel[];
}

const sortEfforts = (efforts: readonly ReasoningMode[]): ReasoningMode[] => REASONING_MODES.filter((r) => efforts.includes(r));

/** Capy's routes in the order a thread tries them: the owner's subscriptions, the owner's keys, the organization's keys, then Capy credits. */
export const ROUTE_ORDER = ['member_seat', 'member_credential', 'org_credential', 'capy'] as const;
const routeRank = (route: string): number => {
  const at = (ROUTE_ORDER as readonly string[]).indexOf(route);
  return at < 0 ? ROUTE_ORDER.length - 1.5 : at;
};

export function billingKind(m: Pick<CapyModel, 'route' | 'billing'>): BillingKind {
  if (m.route === 'capy') return 'credits';
  if (m.route === 'member_seat') return 'plan';
  if (m.route === 'member_credential' || m.route === 'org_credential') return 'key';
  return /\b(plan|subscription)\b/i.test(m.billing) ? 'plan' : 'key';
}

/**
 * One entry per model id. Capy lists each id once, on the route it will run on; should it ever list an id on more
 * than one route, the entry kept is the route Capy tries first (ROUTE_ORDER), at the place the id first appears.
 */
export function dedupeModels(items: readonly CapyModel[]): CapyModel[] {
  const best = new Map<string, CapyModel>();
  for (const m of items) {
    const had = best.get(m.id);
    if (!had || routeRank(m.route) < routeRank(had.route)) best.set(m.id, m);
  }
  return [...best.values()];
}

/** A model's line without its version: `anthropic/claude-opus-4-8` and `anthropic/claude-opus-5-5` are both `anthropic/claude-opus`. */
export const modelFamily = (id: string): string => {
  const [provider, rest = ''] = id.includes('/') ? [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)] : ['', id];
  return `${provider}/${rest.replace(/\d+(\.\d+)*/g, '').split(/[-_.]+/).filter(Boolean).join('-')}`;
};

/** The version numbers in an id, in order; runs of three or more digits (dates such as 1017, sizes) aren't versions. */
export const versionOf = (id: string): number[] => (id.match(/\d+/g) ?? []).filter((d) => d.length < 3).map(Number);
export const newer = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};

export const pickerModel = (m: CapyModel, older = false): PickerModel => ({
  id: m.id,
  name: m.name,
  billing: m.route === 'capy' ? 'Capy credits' : m.billing,
  credits: m.route === 'capy',
  via: billingKind(m),
  efforts: sortEfforts(m.reasoningModes),
  modes: MODEL_MODES.filter((k) => m[k]),
  older,
});

/**
 * Capy's catalog by company: companies in the order the catalog first names them, each company's models in catalog
 * order, one row per model id. A model is `older` when the catalog also has a newer version of its line.
 */
export function pickerGroups(list: CapyModelList): PickerGroup[] {
  const items = dedupeModels(list.items);
  const newest = new Map<string, number[]>();
  for (const m of items) {
    const fam = modelFamily(m.id), v = versionOf(m.id), had = newest.get(fam);
    if (!had || newer(v, had) > 0) newest.set(fam, v);
  }
  const groups = new Map<string, PickerGroup>();
  for (const m of items) {
    const provider = providerOf(m.id);
    let g = groups.get(provider);
    if (!g) groups.set(provider, (g = { provider, label: providerLabel(provider), models: [] }));
    g.models.push(pickerModel(m, newer(versionOf(m.id), newest.get(modelFamily(m.id))!) < 0));
  }
  return [...groups.values()];
}

/** The groups whose company, or models whose name or id, contain the query (case-insensitive). Search covers older models too. */
export function filterGroups(groups: readonly PickerGroup[], query: string): PickerGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...groups];
  return groups.flatMap((g) => {
    if (g.label.toLowerCase().includes(q)) return [g];
    const models = g.models.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
    return models.length ? [{ ...g, models }] : [];
  });
}

/** The groups as the picker lists them with no query: current models, plus an older one only when it's `keep` (the pick) or `all`. */
export function visibleGroups(groups: readonly PickerGroup[], { all, keep }: { all: boolean; keep?: string }): PickerGroup[] {
  if (all) return [...groups];
  return groups.flatMap((g) => {
    const models = g.models.filter((m) => !m.older || m.id === keep);
    return models.length ? [{ ...g, models }] : [];
  });
}

/** The supported effort nearest the one asked for (ties go to the higher effort), or undefined when the model takes none. */
function nearestEffort(want: ReasoningMode, efforts: readonly ReasoningMode[]): ReasoningMode | undefined {
  if (efforts.includes(want)) return want;
  const at = REASONING_MODES.indexOf(want);
  let best: ReasoningMode | undefined;
  for (const e of sortEfforts(efforts)) {
    const d = Math.abs(REASONING_MODES.indexOf(e) - at);
    if (best === undefined || d <= Math.abs(REASONING_MODES.indexOf(best) - at)) best = e;
  }
  return best;
}

/** A choice made to fit its model: an effort it takes (the nearest one) and only the modes it has. */
export function clampChoice(choice: ModelChoice, model: CapyModel): ModelChoice {
  const reasoningMode = choice.reasoningMode ? nearestEffort(choice.reasoningMode, model.reasoningModes) : undefined;
  const on = MODEL_MODES.filter((k) => choice.modes?.[k] && model[k]);
  return {
    modelId: model.id,
    ...(reasoningMode ? { reasoningMode } : {}),
    ...(on.length ? { modes: Object.fromEntries(on.map((k) => [k, true])) as ModelChoice['modes'] } : {}),
  };
}

/**
 * The effort Kepler runs a model at when nothing pins one: Medium, or the nearest level the model takes. Capy's API names
 * no default effort for a model (GET /v1/models lists only the efforts it takes), so Kepler pins this one on every send
 * and the pill names exactly what runs. A model with no levels besides `none` gets none.
 */
export function defaultEffort(model: Pick<CapyModel, 'reasoningModes'>): ReasoningMode | undefined {
  const levels = model.reasoningModes.filter((r) => r !== 'none');
  return levels.length ? nearestEffort('medium', levels) : undefined;
}

export type ModelSource = 'chat' | 'agent' | 'workspace' | 'capy';

/**
 * The model a message goes on: this chat's pick, else the agent's default, else the workspace's, each only while its
 * model is still in Capy's catalog; otherwise Capy's own default. The effort and modes are fitted to the model, and a
 * model that takes efforts always gets one (defaultEffort when nothing pins it), so the pill never has to say "default".
 */
export function resolveModel({ chat, agent, workspace, list }: { chat?: ModelChoice | null; agent?: ModelChoice | null; workspace?: ModelChoice | null; list: CapyModelList }): { choice: ModelChoice; source: ModelSource } {
  const levels: [ModelSource, ModelChoice | null | undefined][] = [['chat', chat], ['agent', agent], ['workspace', workspace], ['capy', { modelId: list.default.modelId }]];
  for (const [source, choice] of levels) {
    const model = choice && list.items.find((m) => m.id === choice.modelId);
    if (!model) continue;
    const fitted = clampChoice(choice, model), effort = fitted.reasoningMode ?? defaultEffort(model);
    return { choice: effort ? { ...fitted, reasoningMode: effort } : fitted, source };
  }
  return { choice: { modelId: list.default.modelId }, source: 'capy' };
}

/** Two picks run the same: the same model, effort and modes. */
export function sameChoice(a: ModelChoice, b: ModelChoice): boolean {
  return a.modelId === b.modelId && a.reasoningMode === b.reasoningMode && MODEL_MODES.every((k) => !!a.modes?.[k] === !!b.modes?.[k]);
}

const EFFORT_LABELS: Record<ReasoningMode, Key> = { none: 'agents.effort.none', instant: 'agents.effort.instant', minimal: 'agents.effort.minimal', low: 'agents.effort.low', medium: 'agents.effort.medium', high: 'agents.effort.high', xhigh: 'agents.effort.xhigh', max: 'agents.effort.max' };
const MODE_LABELS: Record<ModelMode, Key> = { fast: 'agents.effort.fast', pro: 'agents.effort.pro', ultrafast: 'agents.effort.ultrafast' };
export const effortLabel = (effort: ReasoningMode): string => t(EFFORT_LABELS[effort]);
export const modeLabel = (mode: ModelMode): string => t(MODE_LABELS[mode]);
const EFFORT_SHORT: Record<ReasoningMode, Key> = { ...EFFORT_LABELS, none: 'agents.effort.shortNone', minimal: 'agents.effort.shortMinimal', medium: 'agents.effort.shortMedium', xhigh: 'agents.effort.shortXhigh' };
/** The effort as the picker's compact control names it ("Med", "XHigh"). */
export const effortShort = (effort: ReasoningMode): string => t(EFFORT_SHORT[effort]);

/**
 * The muted words after a model's name in the composer pill, as in Capy's: the effort ("Medium") and modes ("Fast"),
 * and nothing for a model that takes no effort.
 */
export function choiceTail(choice: ModelChoice): string {
  return [...(choice.reasoningMode ? [effortLabel(choice.reasoningMode)] : []), ...MODEL_MODES.filter((k) => choice.modes?.[k]).map(modeLabel)].join(' ');
}

/** "Claude Opus 5.5 · High · Fast": the model's name, then its effort and modes when set. */
export function choiceLabel(choice: ModelChoice, list: CapyModelList): string {
  const name = list.items.find((m) => m.id === choice.modelId)?.name ?? choice.modelId;
  return [name, ...(choice.reasoningMode ? [effortLabel(choice.reasoningMode)] : []), ...MODEL_MODES.filter((k) => choice.modes?.[k]).map(modeLabel)].join(' · ');
}
