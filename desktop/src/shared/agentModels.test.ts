import { describe, expect, it } from 'vitest';
import { agentModelList, agentModelNote, agentPickerId, chatChoice, chatMaker, choiceOf, refOf, type AgentModelOption, type AgentModelStatus } from './agentModels';
import { pickerGroups, providerOf, resolveModel, type CapyModelList } from './capyModels';

const status: AgentModelStatus = {
  active: { kind: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-9' },
  providers: [
    { _id: 'o1', kind: 'openai', name: 'OpenAI', model: 'gpt-4.1', active: false },
    { _id: 'a1', kind: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-9', active: true },
    { _id: 'r1', kind: 'openaiCompatible', name: 'OpenAI-compatible', model: 'anthropic/claude-sonnet-9', active: false, baseUrl: 'https://openrouter.ai/api/v1' },
  ],
  house: null,
};
const options: AgentModelOption[] = [
  { provider: 'a1', kind: 'anthropic', name: 'Anthropic', active: true, models: ['claude-opus-9', 'claude-sonnet-9', 'claude-opus-8'] },
  { provider: 'o1', kind: 'openai', name: 'OpenAI', active: false, models: ['gpt-5.2', 'gpt-4.1'] },
  { provider: 'r1', kind: 'openaiCompatible', name: 'OpenAI-compatible', baseUrl: 'https://openrouter.ai/api/v1', active: false, models: ['anthropic/claude-sonnet-9', 'llama3.3'] },
];

describe('Kepler Agent model picker list', () => {
  it('offers the models each connected key lists, grouped by company, newest first, and maps each back to its key', () => {
    const built = agentModelList(status, options, { pick: null, missing: false })!;
    expect(built.list.items.map((m) => [m.id, m.billing])).toEqual([
      ['anthropic/claude-opus-9', 'Anthropic key'],
      ['anthropic/claude-sonnet-9', 'Anthropic key'],
      ['anthropic/claude-opus-8', 'Anthropic key'],
      ['openai/gpt-5.2', 'OpenAI key'],
      ['openai/gpt-4.1', 'OpenAI key'],
      ['openrouter/llama3.3', 'openrouter.ai server'],
    ]);
    // OpenRouter's anthropic/claude-sonnet-9 is the same id as the Anthropic key's, so the key listed first keeps it.
    expect(Object.entries(built.refs).map(([id, r]) => [id, r.provider, r.model])).toEqual([
      ['anthropic/claude-opus-9', 'a1', 'claude-opus-9'],
      ['anthropic/claude-sonnet-9', 'a1', 'claude-sonnet-9'],
      ['anthropic/claude-opus-8', 'a1', 'claude-opus-8'],
      ['openai/gpt-5.2', 'o1', 'gpt-5.2'],
      ['openai/gpt-4.1', 'o1', 'gpt-4.1'],
      ['openrouter/llama3.3', 'r1', 'llama3.3'],
    ]);
    expect(pickerGroups(built.list).map((g) => [g.label, g.models.map((m) => [m.name, m.older])])).toEqual([
      ['Anthropic', [['claude-opus-9', false], ['claude-sonnet-9', false], ['claude-opus-8', true]]],
      ['OpenAI', [['gpt-5.2', false], ['gpt-4.1', true]]],
      ['Openrouter', [['llama3.3', false]]],
    ]);
  });

  it('names the model in use with no pick, before the lists arrive, and the pick once made', () => {
    const before = agentModelList(status, null, { pick: null, missing: false })!;
    expect(before.value).toBeNull();
    expect(resolveModel({ chat: before.value, list: before.list }).choice).toEqual({ modelId: 'anthropic/claude-sonnet-9' });
    const picked = agentModelList(status, null, { pick: { provider: 'o1', kind: 'openai', name: 'OpenAI', model: 'gpt-5.2' }, missing: false })!;
    expect(picked.value).toEqual({ modelId: 'openai/gpt-5.2' });
    expect(picked.refs['openai/gpt-5.2']).toEqual({ provider: 'o1', model: 'gpt-5.2' });
    expect(resolveModel({ chat: picked.value, list: picked.list }).choice).toEqual({ modelId: 'openai/gpt-5.2' });
  });

  it('shows the model in use and says why when the pick’s key is gone; nothing to pick without a model', () => {
    const gone = { pick: { provider: 'x9', kind: 'openai', name: 'OpenAI', model: 'gpt-5.2' }, missing: true };
    const built = agentModelList(status, options, gone)!;
    expect(built.value).toBeNull();
    expect(agentModelNote(status, gone)).toBe('gpt-5.2’s OpenAI key was removed, so Kepler Agent uses claude-sonnet-9 for now.');
    expect(agentModelNote(status, { pick: { provider: 'r9', kind: 'openaiCompatible', name: 'OpenAI-compatible', model: 'llama3.3' }, missing: true })).toBe('llama3.3’s server was removed, so Kepler Agent uses claude-sonnet-9 for now.');
    expect(agentModelNote(status, { pick: { provider: 'brain', kind: 'house', name: 'Brain', model: 'house' }, missing: true })).toBe('Brain needs your agent sign-in again, so Kepler Agent uses claude-sonnet-9 for now.');
    expect(agentModelNote(status, { pick: null, missing: false })).toBeNull();
    expect(agentModelList({ active: null, providers: [], house: null }, [], { pick: null, missing: false })).toBeNull();
  });

  it('gives local and hosted OpenAI-compatible servers a company of their own', () => {
    expect(agentPickerId('openaiCompatible', 'llama3.3', 'http://localhost:11434/v1')).toBe('local/llama3.3');
    expect(agentPickerId('openaiCompatible', 'qwen', 'http://127.0.0.1:1234/v1')).toBe('local/qwen');
    expect(agentPickerId('openaiCompatible', 'meta/llama', 'https://openrouter.ai/api/v1')).toBe('meta/llama');
    const routed = agentModelList(status, [{ provider: 'r1', kind: 'openaiCompatible', name: 'OpenAI-compatible', baseUrl: 'https://openrouter.ai/api/v1', active: false, models: ['google/gemini-3-pro'] }], null)!;
    expect(routed.list.items.find((m) => m.id === 'google/gemini-3-pro')).toMatchObject({ id: 'google/gemini-3-pro', name: 'gemini-3-pro', billing: 'openrouter.ai server' });
    expect(agentPickerId('house', 'sonnet')).toBe('house/sonnet');
    expect(agentPickerId('house', 'anthropic/claude-sonnet-5.5')).toBe('anthropic/claude-sonnet-5.5');
  });

  // The guard: Settings › Chats and a new chat's picker list Kepler's own models, and the composer lists Capy's catalog.
  // Every model both list must read as the same row, with the catalog's id (so the same company, mark and group) and
  // name, whichever spelling the provider uses; a model the catalog lacks keeps its provider's name.
  const catalog: CapyModelList = {
    items: [
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', billing: 'Claude plan', route: 'member_seat', reasoningModes: ['low', 'medium', 'high'], fast: false, pro: false, ultrafast: false },
      { id: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5', billing: 'Claude plan', route: 'member_seat', reasoningModes: ['low', 'medium', 'high'], fast: false, pro: false, ultrafast: false },
      { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash', billing: 'Google key', route: 'member_credential', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false },
    ],
    default: { modelId: 'anthropic/claude-opus-5-5', source: 'settings' },
  };
  const houseStatus: AgentModelStatus = { active: { kind: 'house', name: 'Brain', model: 'anthropic/claude-sonnet-5.5' }, providers: [], house: { id: 'brain', name: 'Brain', model: 'anthropic/claude-sonnet-5.5' }, labels: { 'anthropic/claude-sonnet-5.5': 'Claude Sonnet 5.5', 'anthropic/claude-opus-5.5': 'Claude Opus 5.5', 'google/gemini-3.8-flash': 'Gemini 3.8 Flash', 'openai/gpt-6-astra': 'GPT-6 Astra' } };
  const house: AgentModelOption = { provider: 'brain', kind: 'house', name: 'Brain', active: true, models: ['anthropic/claude-sonnet-5.5', 'google/gemini-3.8-flash', 'anthropic/claude-opus-5.5', 'openai/gpt-6-astra'], labels: houseStatus.labels };

  it('draws every model the composer’s catalog also lists exactly as the composer does', () => {
    const built = agentModelList(houseStatus, [house], { pick: { provider: 'brain', kind: 'house', name: 'Brain', model: 'anthropic/claude-opus-5.5' }, missing: false }, catalog)!;
    const composer = new Map(pickerGroups(catalog).flatMap((g) => g.models.map((m) => [m.id, [g.provider, g.label, m.name]])));
    const settings = pickerGroups(built.list).flatMap((g) => g.models.map((m) => [m.id, [g.provider, g.label, m.name]] as const));
    for (const [id, row] of settings) if (composer.has(id)) expect(row, id).toEqual(composer.get(id));
    expect(settings.map(([id, [provider, , name]]) => [id, provider, name])).toEqual([
      ['anthropic/claude-opus-5-5', 'anthropic', 'Claude Opus 5.5'],
      ['anthropic/claude-sonnet-5-5', 'anthropic', 'Claude Sonnet 5.5'],
      ['google/gemini-3.8-flash', 'google', 'Gemini 3.8 Flash'],
      ['openai/gpt-6-astra', 'openai', 'GPT-6 Astra'],
    ]);
    expect(settings.some(([id]) => providerOf(id) === 'house')).toBe(false);
    expect(built.value).toEqual({ modelId: 'anthropic/claude-opus-5-5' });
    expect(built.refs['anthropic/claude-opus-5-5']).toEqual({ provider: 'brain', model: 'anthropic/claude-opus-5.5' });
    expect(built.list.default.modelId).toBe('anthropic/claude-sonnet-5-5');
    expect(choiceOf(built.refs, { provider: 'brain', model: 'anthropic/claude-opus-5.5' })).toEqual({ modelId: 'anthropic/claude-opus-5-5' });
  });

  it('keeps the providers’ own names and the same companies until the catalog arrives', () => {
    const built = agentModelList(houseStatus, [house], null)!;
    expect(built.list.items.map((m) => [m.id, m.name])).toEqual([
      ['anthropic/claude-opus-5.5', 'Claude Opus 5.5'],
      ['anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5'],
      ['google/gemini-3.8-flash', 'Gemini 3.8 Flash'],
      ['openai/gpt-6-astra', 'GPT-6 Astra'],
    ]);
  });
it('orders rows like the composer, newest first, and draws gateway spellings of a company as Capy’s', () => {
    const composer: CapyModelList = {
      items: [
        { id: 'openai/gpt-6.2-astra', name: 'GPT-6.2 Astra', billing: 'Codex plan', route: 'member_seat', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false },
        { id: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', billing: 'Codex plan', route: 'member_seat', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false },
        { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', billing: 'Claude plan', route: 'member_seat', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false },
        { id: 'xai/grok-4.7', name: 'Grok 4.7', billing: 'Capy API', route: 'capy', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false },
        { id: 'qwen/qwen3.8-max', name: 'Qwen 3.8 Max', billing: 'Capy API', route: 'capy', reasoningModes: ['low'], fast: false, pro: false, ultrafast: false },
      ],
      default: { modelId: 'openai/gpt-6.2-astra', source: 'settings' },
    };
    const served = ['anthropic/claude-sonnet-5.5', 'alibaba/qwen3.8-max', 'anthropic/claude-opus-5.5', 'spacexai/grok-4.7', 'openai/gpt-6.2-sol', 'openai/gpt-6.2-astra', 'meta/muse-spark-1.3', 'anthropic/claude-sonnet-6'];
    const gateway: AgentModelOption = { provider: 'brain', kind: 'house', name: 'Brain', active: true, models: served, labels: { 'anthropic/claude-sonnet-5.5': 'Claude Sonnet 5.5', 'spacexai/grok-4.7': 'Grok 4.7', 'alibaba/qwen3.8-max': 'Qwen 3.8 Max', 'meta/muse-spark-1.3': 'Muse Spark 1.3' } };
    const built = agentModelList(houseStatus, [gateway], null, composer)!;
    expect(built.list.items.map((m) => [m.id, m.name])).toEqual([
      ['openai/gpt-6.2-astra', 'GPT-6.2 Astra'],
      ['openai/gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['anthropic/claude-opus-5-5', 'Claude Opus 5.5'],
      ['anthropic/claude-sonnet-6', 'claude-sonnet-6'],
      ['anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5'],
      ['xai/grok-4.7', 'Grok 4.7'],
      ['qwen/qwen3.8-max', 'Qwen 3.8 Max'],
      ['meta/muse-spark-1.3', 'Muse Spark 1.3'],
    ]);
    expect(built.refs['xai/grok-4.7']).toEqual({ provider: 'brain', model: 'spacexai/grok-4.7' });
    expect(built.refs['qwen/qwen3.8-max']).toEqual({ provider: 'brain', model: 'alibaba/qwen3.8-max' });
  });
});

// A plain chat's effort: the picker's effort row shows the levels the catalog lists for a model (the house model's only
// those its gateway takes), the pick carries its effort to the backend and back, and a new model keeps the nearest level.
describe('Plain chat effort', () => {
  const catalog: CapyModelList = {
    items: [
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', billing: 'Claude plan', route: 'member_seat', reasoningModes: ['low', 'medium', 'high', 'xhigh', 'max'], fast: false, pro: false, ultrafast: false },
      { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash', billing: 'Google key', route: 'member_credential', reasoningModes: ['low', 'medium', 'high'], fast: false, pro: false, ultrafast: false },
      { id: 'openai/gpt-5.2', name: 'GPT-5.2', billing: 'OpenAI key', route: 'member_credential', reasoningModes: ['none', 'low', 'medium', 'high', 'xhigh'], fast: false, pro: false, ultrafast: false },
    ],
    default: { modelId: 'anthropic/claude-opus-5-5', source: 'settings' },
  };
  const houseStatus: AgentModelStatus = { active: { kind: 'house', name: 'Brain', model: 'anthropic/claude-opus-5.5' }, providers: [], house: { id: 'brain', name: 'Brain', model: 'anthropic/claude-opus-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] } };
  const house: AgentModelOption = { provider: 'brain', kind: 'house', name: 'Brain', active: true, models: ['anthropic/claude-opus-5.5', 'google/gemini-3.8-flash'], efforts: ['low', 'medium', 'high', 'xhigh'] };

  it('offers each model the efforts the catalog lists for it, and a house model only those its gateway takes', () => {
    const keys = agentModelList(status, options, { pick: null, missing: false }, catalog)!;
    expect(keys.list.items.find((m) => m.id === 'openai/gpt-5.2')?.reasoningModes).toEqual(['none', 'low', 'medium', 'high', 'xhigh']);
    expect(keys.list.items.find((m) => m.id === 'openai/gpt-4.1')?.reasoningModes).toEqual([]);
    const brain = agentModelList(houseStatus, [house], { pick: null, missing: false }, catalog)!;
    expect(brain.list.items.map((m) => [m.id, m.reasoningModes])).toEqual([
      ['anthropic/claude-opus-5-5', ['low', 'medium', 'high', 'xhigh']],
      ['google/gemini-3.8-flash', ['low', 'medium', 'high']],
    ]);
    expect(agentModelList(houseStatus, null, { pick: null, missing: false }, catalog)!.list.items[0]?.reasoningModes).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('carries the effort from the stored pick to the picker and back', () => {
    const built = agentModelList(houseStatus, [house], { pick: { provider: 'brain', kind: 'house', name: 'Brain', model: 'anthropic/claude-opus-5.5', reasoning: 'high' }, missing: false }, catalog)!;
    expect(built.value).toEqual({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'high' });
    expect(choiceOf(built.refs, { provider: 'brain', model: 'google/gemini-3.8-flash', reasoning: 'low' })).toEqual({ modelId: 'google/gemini-3.8-flash', reasoningMode: 'low' });
    expect(refOf(built.refs, { modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'xhigh' })).toEqual({ provider: 'brain', model: 'anthropic/claude-opus-5.5', reasoning: 'xhigh' });
    expect(refOf(built.refs, { modelId: 'google/gemini-3.8-flash' })).toEqual({ provider: 'brain', model: 'google/gemini-3.8-flash' });
  });

  it('starts a chat at the default’s effort, else Medium, and keeps the nearest level the model takes when the model changes', () => {
    const built = agentModelList(houseStatus, [house], { pick: null, missing: false }, catalog)!;
    const opus = { provider: 'brain', model: 'anthropic/claude-opus-5.5' }, flash = { provider: 'brain', model: 'google/gemini-3.8-flash' };
    expect(chatChoice(built, {})).toEqual({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'medium' });
    expect(chatChoice(built, { inherit: { ...opus, reasoning: 'high' } })).toEqual({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'high' });
    expect(chatChoice(built, { pick: { ...flash, reasoning: 'low' }, inherit: { ...opus, reasoning: 'high' } })).toEqual({ modelId: 'google/gemini-3.8-flash', reasoningMode: 'low' });
    // XHigh on Opus, then Gemini Flash, which stops at High.
    expect(chatChoice(built, { pick: flash, reasoning: 'xhigh' })).toEqual({ modelId: 'google/gemini-3.8-flash', reasoningMode: 'high' });
    expect(resolveModel({ chat: { modelId: 'google/gemini-3.8-flash', reasoningMode: 'xhigh' }, list: built.list }).choice.reasoningMode).toBe('high');
    // A started chat's own effort wins over the default's.
    expect(chatChoice(built, { pick: opus, inherit: { ...opus, reasoning: 'high' }, reasoning: 'low' })).toEqual({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'low' });
  });

  it('shows no effort for a model the catalog doesn’t list', () => {
    const built = agentModelList(status, options, { pick: null, missing: false }, catalog)!;
    expect(chatChoice(built, { pick: { provider: 'o1', model: 'gpt-4.1', reasoning: 'high' } })).toEqual({ modelId: 'openai/gpt-4.1' });
  });
  it('offers each house model only the efforts its gateway lists for it, in the catalog or not', () => {
    const composer: CapyModelList = {
      items: [
        { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', billing: 'Capy API', route: 'capy', reasoningModes: ['none', 'high', 'max'], fast: false, pro: false, ultrafast: false },
        { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', billing: 'Claude plan', route: 'member_seat', reasoningModes: ['low', 'medium', 'high', 'xhigh', 'max'], fast: false, pro: false, ultrafast: false },
      ],
      default: { modelId: 'anthropic/claude-opus-5-5', source: 'settings' },
    };
    const gateway: AgentModelOption = {
      provider: 'brain', kind: 'house', name: 'Brain', active: true,
      models: ['deepseek/deepseek-v4-pro', 'anthropic/claude-opus-5.5', 'minimax/minimax-m3', 'meta/muse-spark-1.3'],
      efforts: ['low', 'medium', 'high', 'xhigh'],
      modelEfforts: { 'deepseek/deepseek-v4-pro': ['low', 'high'], 'minimax/minimax-m3': [], 'meta/muse-spark-1.3': ['low', 'medium', 'high', 'xhigh'] },
    };
    const built = agentModelList(houseStatus, [gateway], null, composer)!;
    expect(Object.fromEntries(built.list.items.map((m) => [m.id, m.reasoningModes]))).toEqual({
      'deepseek/deepseek-v4-pro': ['low', 'high'],
      'anthropic/claude-opus-5-5': ['low', 'medium', 'high', 'xhigh'],
      'minimax/minimax-m3': [],
      'meta/muse-spark-1.3': ['low', 'medium', 'high', 'xhigh'],
    });
  });
});

// A plain chat's face names the company that made its model, from the model id or the catalog, never the route it runs
// over (a gateway, the house model, an OpenAI-compatible server).
describe('a plain chat face: the maker of its model', () => {
  const house: AgentModelStatus = { ...status, house: { id: 'gw', name: 'Gateway', model: 'anthropic/claude-opus-5.5' } };
  const catalog: CapyModelList = {
    items: [
      { id: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', billing: 'Claude plan', route: 'member_seat', reasoningModes: [], fast: false, pro: false, ultrafast: false },
      { id: 'openai/gpt-6.1-sol', name: 'GPT-6.1 Sol', billing: 'Codex plan', route: 'member_seat', reasoningModes: [], fast: false, pro: false, ultrafast: false },
    ],
    default: { modelId: 'anthropic/claude-opus-5-5', source: 'settings' },
  };

  it("gives a gateway-routed GPT, Claude, Gemini, Grok or Qwen chat its maker's company, gateway spellings included", () => {
    const routed = { 'openai/gpt-6.1-sol': 'openai', 'anthropic/claude-opus-5.5': 'anthropic', 'google/gemini-3.8-flash': 'google', 'spacexai/grok-4.7': 'xai', 'alibaba/qwen3.8-max': 'qwen', 'xai/grok-4.7': 'xai', 'qwen/qwen3.8-max': 'qwen' };
    for (const [model, maker] of Object.entries(routed)) {
      expect(chatMaker(house, null, { provider: 'gw', model }, catalog), model).toBe(maker);
      expect(chatMaker(status, null, { provider: 'r1', model }, null), model).toBe(maker);
      expect(chatMaker({ ...house, house: null }, null, { provider: 'gw', model }, null), model).toBe(maker);
    }
  });

  it('reads a bare model id from the catalog, and a first-party key as its own maker', () => {
    expect(chatMaker(status, null, { provider: 'r1', model: 'gpt-6.1-sol' }, catalog)).toBe('openai');
    expect(chatMaker(house, null, { provider: 'gw', model: 'claude-opus-5.5' }, catalog)).toBe('anthropic');
    expect(chatMaker(status, null, { provider: 'a1', model: 'claude-opus-10' }, null)).toBe('anthropic');
    expect(chatMaker(status, null, { provider: 'o1', model: 'gpt-9' }, null)).toBe('openai');
  });

  it('names no maker from the route: a server host, the house model or an unknown model', () => {
    expect(chatMaker(status, null, { provider: 'r1', model: 'llama3.3' }, catalog)).toBeNull();
    expect(chatMaker(house, null, { provider: 'gw', model: 'sonnet' }, catalog)).toBeNull();
    expect(chatMaker(status, null, { provider: 'gone', model: 'mystery-model' }, catalog)).toBeNull();
  });

  it('follows the default, else the model in use, for a chat started without a pick', () => {
    expect(chatMaker(status, { pick: { provider: 'o1', kind: 'openai', name: 'OpenAI', model: 'gpt-5.2' }, missing: false }, undefined, null)).toBe('openai');
    expect(chatMaker(status, { pick: { provider: 'o1', kind: 'openai', name: 'OpenAI', model: 'gpt-5.2' }, missing: true }, undefined, null)).toBe('anthropic');
    expect(chatMaker({ ...status, active: null }, null, undefined, null)).toBeNull();
  });
});
