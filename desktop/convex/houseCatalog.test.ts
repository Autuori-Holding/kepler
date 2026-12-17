// @vitest-environment edge-runtime
/// <reference types="vite/client" />
// The house model lists what its gateway serves right now: the pickers read its catalog, keep the answer for
// HOUSE_CATALOG_TTL, and fall back to the last answer (or the overlay's own list) when a read fails. Each family shows
// only its newest generation, and a pick saved under an older one (openai/gpt-6.1-sol, or the alias sol) runs on it.
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';
import { sealedBefore } from './sealed.fixture';

const brain = vi.hoisted(() => ({
  models: [] as (string | undefined)[],
  reads: 0,
  catalog: [] as { id: string; label: string; alias?: string; efforts?: string[] }[] | Error,
}));
vi.mock('@private/convex', () => ({
  default: {
    model: {
      id: 'brain',
      name: 'Brain',
      model: 'anthropic/claude-sonnet-5.5',
      models: [
        { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', alias: 'sonnet' },
        { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', alias: 'sol' },
      ],
      catalog: async () => {
        brain.reads++;
        if (brain.catalog instanceof Error) throw brain.catalog;
        return brain.catalog;
      },
      generate: async (_token: string, _messages: unknown, options: { model?: string }) => (brain.models.push(options.model), { text: '{"reply": "From the brain."}', claude: false, finish: 'stop', cost: null }),
    },
  },
}));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));

const LIVE = [
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', alias: 'sonnet' },
  { id: 'anthropic/claude-sonnet-4.6', label: 'Claude Sonnet 4.6' },
  { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol', alias: 'sol' },
  { id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { id: 'openai/gpt-6-astra', label: 'GPT-6 Astra' },
  { id: 'openai/gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { id: 'spacexai/grok-4.7', label: 'Grok 4.7' },
  { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro', efforts: ['low', 'high'] },
];
const CURRENT = ['anthropic/claude-sonnet-5.5', 'openai/gpt-6.2-sol', 'openai/gpt-6.2-astra', 'spacexai/grok-4.7', 'deepseek/deepseek-v4-pro'];

beforeEach(() => {
  brain.models = [];
  brain.reads = 0;
  brain.catalog = LIVE;
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function signedIn() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  const accessToken = await sealedBefore('agent-token');
  await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken, createdAt: 1 }));
  return t;
}

type T = Awaited<ReturnType<typeof signedIn>>;
const houseIds = async (t: T) => (await t.action(api.models.agentOptions, {})).find((o) => o.kind === 'house')?.models;

async function savePick(t: T, model: string) {
  await t.run(async (ctx) => {
    const row = await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', 'agentModel')).unique();
    const value = JSON.stringify({ provider: 'brain', kind: 'house', model });
    if (row) await ctx.db.patch(row._id, { value });
    else await ctx.db.insert('prefs', { name: 'agentModel', value });
  });
}

describe('The house model’s live catalog', () => {
  it('lists the newest generation of each family the gateway serves, and reads the catalog again only once it’s stale', async () => {
    vi.useFakeTimers();
    const t = await signedIn();
    expect(await houseIds(t)).toEqual(CURRENT);
    expect((await t.query(api.models.status, {})).labels).toMatchObject({ 'openai/gpt-6.2-sol': 'GPT-6.2 Sol', 'spacexai/grok-4.7': 'Grok 4.7' });
    expect((await t.action(api.models.agentOptions, {})).find((o) => o.kind === 'house')?.modelEfforts).toEqual({ 'deepseek/deepseek-v4-pro': ['low', 'high'] });
    expect((await t.query(api.models.status, {})).modelEfforts).toEqual({ 'deepseek/deepseek-v4-pro': ['low', 'high'] });
    await houseIds(t);
    expect(brain.reads).toBe(1);
    brain.catalog = [...LIVE, { id: 'google/gemini-4-neon', label: 'Gemini 4 Neon' }];
    vi.advanceTimersByTime(10 * 60_000);
    expect(await houseIds(t)).toContain('google/gemini-4-neon');
    expect(brain.reads).toBe(2);
  });

  it('keeps the last catalog when a read fails, and the overlay’s own list before any read answers', async () => {
    vi.useFakeTimers();
    const t = await signedIn();
    brain.catalog = new Error('gateway down');
    expect(await houseIds(t)).toEqual(['anthropic/claude-sonnet-5.5', 'openai/gpt-6.1-sol']);
    brain.catalog = [];
    expect(await houseIds(t)).toEqual(['anthropic/claude-sonnet-5.5', 'openai/gpt-6.1-sol']);
    brain.catalog = LIVE;
    await houseIds(t);
    brain.catalog = new Error('gateway down');
    vi.advanceTimersByTime(10 * 60_000);
    expect(await houseIds(t)).toEqual(CURRENT);
  });

  it('moves picks saved under an older generation or an alias up to the newest one served, and runs on it', async () => {
    vi.useFakeTimers();
    const t = await signedIn();
    await houseIds(t);
    const moves = [
      ['openai/gpt-6.1-sol', 'openai/gpt-6.2-sol'],
      ['sol', 'openai/gpt-6.2-sol'],
      ['openai/gpt-6-astra', 'openai/gpt-6.2-astra'],
      ['anthropic/claude-sonnet-4.6', 'anthropic/claude-sonnet-5.5'],
      ['retired/model-1', 'anthropic/claude-sonnet-5.5'],
    ];
    for (const [saved, runs] of moves) {
      await savePick(t, saved!);
      expect(await t.query(api.models.agentModel, {}), saved).toMatchObject({ pick: { model: runs }, missing: false });
    }
    await t.mutation(api.models.setAgentModel, { provider: 'brain', model: 'openai/gpt-6.1-sol' });
    expect(await t.query(api.models.agentModel, {})).toMatchObject({ pick: { model: 'openai/gpt-6.2-sol' } });
    await t.mutation(api.agent.send, { text: 'hi', today: '2026-11-27', timezone: 'UTC' });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(brain.models).toEqual(['openai/gpt-6.2-sol']);
  });
});
