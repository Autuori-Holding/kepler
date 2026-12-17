import { describe, expect, it } from 'vitest';
import { billingKind, choiceLabel, choiceTail, dedupeModels, defaultEffort, filterGroups, modelFamily, pickerGroups, resolveModel, sameChoice, visibleGroups, type CapyModel, type CapyModelList, type ModelChoice } from './capyModels';

const model = (id: string, name: string, extra: Partial<CapyModel> = {}): CapyModel => ({ id, name, billing: 'Capy API', route: 'capy', reasoningModes: [], fast: false, pro: false, ultrafast: false, ...extra });

const list: CapyModelList = {
  items: [
    model('openai/gpt-6.2-sol', 'GPT-6.2 Sol', { billing: 'Codex plan', route: 'codex', reasoningModes: ['max', 'low', 'high', 'medium', 'xhigh'], fast: true }),
    model('anthropic/claude-opus-5-5', 'Claude Opus 5.5', { billing: 'Claude plan', route: 'claude', reasoningModes: ['xhigh', 'low', 'medium', 'high', 'max'] }),
    model('openai/gpt-5.5-pro', 'GPT-5.5 Pro', { reasoningModes: ['medium', 'high', 'xhigh'] }),
    model('acme/rocket-1', 'Rocket 1', { billing: 'Acme key', route: 'acme', reasoningModes: ['none'] }),
    model('anthropic/claude-haiku-5-5', 'Claude Haiku 5.5', { billing: 'Claude plan', route: 'claude', reasoningModes: ['low', 'high'], pro: true }),
    model('zai/glm-5.3', 'GLM 5.3', { billing: 'OpenRouter key', route: 'openrouter', reasoningModes: ['low', 'high', 'max'] }),
  ],
  default: { modelId: 'anthropic/claude-opus-5-5', source: 'organization' },
};

describe('pickerGroups', () => {
  const groups = pickerGroups(list);

  it('groups by company in the order the catalog first names them, models in catalog order', () => {
    expect(groups.map((g) => g.label)).toEqual(['OpenAI', 'Anthropic', 'Acme', 'Z.ai']);
    expect(groups[0]!.models.map((m) => m.id)).toEqual(['openai/gpt-6.2-sol', 'openai/gpt-5.5-pro']);
    expect(groups[1]!.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-5-5', 'anthropic/claude-haiku-5-5']);
  });

  it('shows a company Kepler has no name for, capitalised', () => {
    expect(groups[2]).toMatchObject({ provider: 'acme', label: 'Acme', models: [{ id: 'acme/rocket-1', billing: 'Acme key', credits: false }] });
  });

  it('says Capy credits for models on Capy, and the subscription or key otherwise', () => {
    expect(groups[0]!.models.map((m) => [m.billing, m.credits])).toEqual([['Codex plan', false], ['Capy credits', true]]);
    expect(groups[1]!.models[0]!.billing).toBe('Claude plan');
  });

  it('sorts efforts lowest first and lists the modes each model has', () => {
    expect(groups[0]!.models[0]).toMatchObject({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'], modes: ['fast'] });
    expect(groups[1]!.models[1]).toMatchObject({ efforts: ['low', 'high'], modes: ['pro'] });
    expect(groups[2]!.models[0]!.modes).toEqual([]);
  });
});

describe('resolveModel', () => {
  const chat = { modelId: 'openai/gpt-6.2-sol' }, agent = { modelId: 'zai/glm-5.3' }, workspace = { modelId: 'openai/gpt-5.5-pro' };

  it('takes the chat, then the agent, then the workspace, then Capy’s default', () => {
    expect(resolveModel({ chat, agent, workspace, list })).toEqual({ choice: { ...chat, reasoningMode: 'medium' }, source: 'chat' });
    expect(resolveModel({ chat: null, agent, workspace, list })).toEqual({ choice: { ...agent, reasoningMode: 'high' }, source: 'agent' });
    expect(resolveModel({ workspace, list })).toEqual({ choice: { ...workspace, reasoningMode: 'medium' }, source: 'workspace' });
    expect(resolveModel({ list })).toEqual({ choice: { modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'medium' }, source: 'capy' });
  });

  it('skips a level whose model Capy no longer serves', () => {
    expect(resolveModel({ chat: { modelId: 'openai/gpt-4' }, agent, list }).source).toBe('agent');
    expect(resolveModel({ chat: { modelId: 'openai/gpt-4' }, agent: { modelId: 'gone/x' }, list })).toEqual({ choice: { modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'medium' }, source: 'capy' });
  });

  it('keeps an effort the model takes, else moves to the nearest one, ties upward', () => {
    expect(resolveModel({ chat: { modelId: 'anthropic/claude-haiku-5-5', reasoningMode: 'high' }, list }).choice.reasoningMode).toBe('high');
    expect(resolveModel({ chat: { modelId: 'anthropic/claude-haiku-5-5', reasoningMode: 'medium' }, list }).choice.reasoningMode).toBe('high');
    expect(resolveModel({ chat: { modelId: 'anthropic/claude-haiku-5-5', reasoningMode: 'max' }, list }).choice.reasoningMode).toBe('high');
    expect(resolveModel({ chat: { modelId: 'anthropic/claude-haiku-5-5', reasoningMode: 'none' }, list }).choice.reasoningMode).toBe('low');
    expect(resolveModel({ chat: { modelId: 'openai/gpt-5.5-pro', reasoningMode: 'low' }, list }).choice.reasoningMode).toBe('medium');
  });

  it('drops modes the model doesn’t have', () => {
    expect(resolveModel({ chat: { modelId: 'openai/gpt-6.2-sol', reasoningMode: 'high', modes: { fast: true, pro: true } }, list }).choice).toEqual({ modelId: 'openai/gpt-6.2-sol', reasoningMode: 'high', modes: { fast: true } });
    expect(resolveModel({ chat: { modelId: 'zai/glm-5.3', modes: { fast: true } }, list }).choice).toEqual({ modelId: 'zai/glm-5.3', reasoningMode: 'high' });
  });
});

describe('choiceLabel', () => {
  it('names the model, its effort and its modes', () => {
    expect(choiceLabel({ modelId: 'openai/gpt-6.2-sol', reasoningMode: 'high', modes: { fast: true } }, list)).toBe('GPT-6.2 Sol · High · Fast');
    expect(choiceLabel({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'xhigh' }, list)).toBe('Claude Opus 5.5 · Extra high');
    expect(choiceLabel({ modelId: 'zai/glm-5.3' }, list)).toBe('GLM 5.3');
    expect(choiceLabel({ modelId: 'gone/x', reasoningMode: 'max' }, list)).toBe('gone/x · Max');
  });
});

describe('choiceTail', () => {
  it('names the pinned effort and modes as plain words, with no separator dot', () => {
    expect(choiceTail({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'medium' })).toBe('Medium');
    expect(choiceTail({ modelId: 'openai/gpt-6.2-sol', reasoningMode: 'xhigh', modes: { fast: true } })).toBe('Extra high Fast');
  });

  it('says nothing about effort for a choice without one, so no placeholder word ever shows', () => {
    expect(choiceTail({ modelId: 'openai/gpt-6.2-sol', modes: { fast: true } })).toBe('Fast');
    expect(choiceTail({ modelId: 'x/plain' })).toBe('');
  });
});

describe('the pill names the model and effort in effect, never "default"', () => {
  const pill = (choice: ModelChoice, catalog = list) => [catalog.items.find((m) => m.id === choice.modelId)?.name, choiceTail(choice)].filter(Boolean).join(' ');

  it('with nothing pinned anywhere: Capy’s default model at Medium, the effort Kepler sends', () => {
    expect(pill(resolveModel({ chat: null, agent: null, workspace: null, list }).choice)).toBe('Claude Opus 5.5 Medium');
    expect(pill(resolveModel({ list: { ...list, default: { modelId: 'anthropic/claude-haiku-5-5', source: 'personal' } } }).choice)).toBe('Claude Haiku 5.5 High');
  });

  it('with a pick: that model and its effort, whichever level made it', () => {
    expect(pill(resolveModel({ chat: { modelId: 'openai/gpt-6.2-sol', reasoningMode: 'xhigh' }, list }).choice)).toBe('GPT-6.2 Sol Extra high');
    expect(pill(resolveModel({ agent: { modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'low' }, workspace: { modelId: 'zai/glm-5.3' }, list }).choice)).toBe('Claude Opus 5.5 Low');
    expect(pill(resolveModel({ workspace: { modelId: 'openai/gpt-5.5-pro' }, list }).choice)).toBe('GPT-5.5 Pro Medium');
  });

  it('for a model with no reasoning levels: the name alone', () => {
    const plain: CapyModelList = { items: [...list.items, model('meituan/longcat-2.0', 'LongCat 2.0')], default: { modelId: 'meituan/longcat-2.0', source: 'org' } };
    expect(resolveModel({ list: plain }).choice).toEqual({ modelId: 'meituan/longcat-2.0' });
    expect(pill(resolveModel({ list: plain }).choice, plain)).toBe('LongCat 2.0');
    expect(choiceLabel(resolveModel({ chat: { modelId: 'acme/rocket-1' }, list }).choice, list)).toBe('Rocket 1');
    expect(defaultEffort({ reasoningModes: ['none'] })).toBeUndefined();
    expect(resolveModel({ chat: { modelId: 'acme/rocket-1', reasoningMode: 'none' }, list }).choice.reasoningMode).toBe('none');
  });

  it('picks Medium, else the nearest level the model takes, ties upward, never none', () => {
    expect(defaultEffort({ reasoningModes: ['low', 'medium', 'high'] })).toBe('medium');
    expect(defaultEffort({ reasoningModes: ['none', 'low', 'high', 'max'] })).toBe('high');
    expect(defaultEffort({ reasoningModes: ['none', 'high', 'max'] })).toBe('high');
    expect(defaultEffort({ reasoningModes: ['minimal'] })).toBe('minimal');
    expect(defaultEffort({ reasoningModes: [] })).toBeUndefined();
  });

  it('knows a pick that runs the same as the levels under it, so picking it follows them again', () => {
    const fallback = resolveModel({ list }).choice;
    expect(sameChoice(resolveModel({ chat: { modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'medium' }, list }).choice, fallback)).toBe(true);
    expect(sameChoice({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'medium', modes: { fast: false } }, fallback)).toBe(true);
    expect(sameChoice({ modelId: 'anthropic/claude-opus-5-5', reasoningMode: 'high' }, fallback)).toBe(false);
    expect(sameChoice({ modelId: 'openai/gpt-6.2-sol', reasoningMode: 'medium', modes: { fast: true } }, { modelId: 'openai/gpt-6.2-sol', reasoningMode: 'medium' })).toBe(false);
  });
});

describe('filterGroups', () => {
  const groups = pickerGroups(list);

  it('matches names, ids and company names, ignoring case', () => {
    expect(filterGroups(groups, '  ').length).toBe(4);
    expect(filterGroups(groups, 'HAIKU').map((g) => [g.label, g.models.map((m) => m.id)])).toEqual([['Anthropic', ['anthropic/claude-haiku-5-5']]]);
    expect(filterGroups(groups, 'gpt-5.5').map((g) => g.models.map((m) => m.name))).toEqual([['GPT-5.5 Pro']]);
    expect(filterGroups(groups, 'z.ai').map((g) => g.models.length)).toEqual([1]);
    expect(filterGroups(groups, 'openai')[0]!.models.length).toBe(2);
    expect(filterGroups(groups, 'nothing')).toEqual([]);
  });
});

describe('one row per model', () => {
  const claude: Partial<CapyModel> = { billing: 'Claude plan', route: 'member_seat', reasoningModes: ['low', 'high'] };
  const orgKey: Partial<CapyModel> = { billing: 'Anthropic (Firecrawl org) key', route: 'org_credential' };
  // A real-shaped catalog: the Claude plan serves the current Claude models; older generations run on the org's Anthropic key.
  const catalog: CapyModelList = {
    items: [
      model('anthropic/claude-fable-5', 'Claude Fable 5', orgKey),
      model('anthropic/claude-fable-5-1', 'Claude Fable 5.1', claude),
      model('anthropic/claude-fable-5-2', 'Claude Fable 5.2', claude),
      model('anthropic/claude-haiku-4-5', 'Claude Haiku 4.5', orgKey),
      model('anthropic/claude-haiku-5-5', 'Claude Haiku 5.5', claude),
      model('anthropic/claude-opus-4-8', 'Claude Opus 4.8', orgKey),
      model('anthropic/claude-opus-5', 'Claude Opus 5', orgKey),
      model('anthropic/claude-opus-5-5', 'Claude Opus 5.5', claude),
      model('openai/gpt-6.2-sol', 'GPT-6.2 Sol', { billing: 'Codex plan', route: 'member_seat' }),
      model('openai/gpt-6-sol', 'GPT-6 Sol', { billing: 'Codex plan', route: 'member_seat' }),
      model('openai/gpt-5.5-pro', 'GPT-5.5 Pro'),
      model('openai/gpt-5.5', 'GPT-5.5', { billing: 'Codex plan', route: 'member_seat' }),
      model('openai/gpt-5.4-mini', 'GPT-5.4 Mini'),
      model('deepseek/deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash', { billing: 'OpenRouter key', route: 'org_credential' }),
      model('deepseek/deepseek-v4-flash-0731', 'DeepSeek V4 Flash', { billing: 'OpenRouter key', route: 'org_credential' }),
      model('deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro', { billing: 'OpenRouter key', route: 'org_credential' }),
      // The same id on a second route: the subscription comes before the org key, as in Capy's own order.
      model('anthropic/claude-opus-5-5', 'Claude Opus 5.5', orgKey),
    ],
    default: { modelId: 'anthropic/claude-opus-5-5', source: 'organization' },
  };
  const groups = pickerGroups(catalog);
  const ids = (gs: ReturnType<typeof pickerGroups>) => gs.flatMap((g) => g.models.map((m) => m.id));

  it('lists each model id once, on the route Capy tries first', () => {
    const rows = ids(groups);
    expect(rows.length).toBe(new Set(rows).size);
    expect(groups[0]!.models.find((m) => m.id === 'anthropic/claude-opus-5-5')).toMatchObject({ billing: 'Claude plan', via: 'plan' });
  });

  it('keeps the subscription over a key and a key over Capy credits, wherever each appears', () => {
    const kept = (...routes: string[]) => dedupeModels(routes.map((route) => model('x/m-1', 'M 1', { route, billing: route }))).map((m) => m.route);
    expect(kept('capy', 'org_credential', 'member_credential', 'member_seat')).toEqual(['member_seat']);
    expect(kept('capy', 'org_credential')).toEqual(['org_credential']);
    expect(kept('org_credential', 'member_credential')).toEqual(['member_credential']);
    expect(kept('capy', 'some_new_route')).toEqual(['some_new_route']);
    expect(dedupeModels([model('a/x-1', 'X'), model('b/y-1', 'Y'), model('a/x-1', 'X', { route: 'member_seat' })]).map((m) => [m.id, m.route])).toEqual([['a/x-1', 'member_seat'], ['b/y-1', 'capy']]);
  });

  it('shows the newest generation of each line and folds the older ones', () => {
    const shown = ids(visibleGroups(groups, { all: false }));
    expect(shown).toEqual(['anthropic/claude-fable-5-2', 'anthropic/claude-haiku-5-5', 'anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol', 'openai/gpt-5.5-pro', 'openai/gpt-5.5', 'openai/gpt-5.4-mini', 'deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4-pro']);
    expect(ids(visibleGroups(groups, { all: true }))).toEqual(ids(groups));
  });

  it('keeps an older model in the list while it is the pick', () => {
    expect(ids(visibleGroups(groups, { all: false, keep: 'anthropic/claude-opus-4-8' }))).toContain('anthropic/claude-opus-4-8');
  });

  it('finds older models by search', () => {
    expect(ids(filterGroups(groups, 'opus'))).toEqual(['anthropic/claude-opus-4-8', 'anthropic/claude-opus-5', 'anthropic/claude-opus-5-5']);
  });

  it('names a model line without its version, and reads dates as not versions', () => {
    expect(modelFamily('anthropic/claude-opus-4-8')).toBe(modelFamily('anthropic/claude-opus-5-5'));
    expect(modelFamily('openai/gpt-6.2-sol')).toBe(modelFamily('openai/gpt-5.6-sol'));
    expect(modelFamily('openai/gpt-5.5-pro')).not.toBe(modelFamily('openai/gpt-5.5'));
    expect(modelFamily('qwen/qwen3.8-max')).not.toBe(modelFamily('qwen/qwen3.8-flash'));
    expect(groups[2]!.models.map((m) => [m.id, m.older])).toEqual([['deepseek/deepseek-v4.1-flash-1017', false], ['deepseek/deepseek-v4-flash-0731', true], ['deepseek/deepseek-v4-pro', false]]);
  });

  it('hints a subscription, a key, or nothing for Capy credits', () => {
    expect(billingKind({ route: 'member_seat', billing: 'Claude plan' })).toBe('plan');
    expect(billingKind({ route: 'member_credential', billing: 'OpenAI key' })).toBe('key');
    expect(billingKind({ route: 'org_credential', billing: 'Anthropic (Firecrawl org) key' })).toBe('key');
    expect(billingKind({ route: 'capy', billing: 'Capy API' })).toBe('credits');
    expect(billingKind({ route: 'later', billing: 'SuperGrok subscription' })).toBe('plan');
  });
});
