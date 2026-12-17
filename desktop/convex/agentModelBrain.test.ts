// @vitest-environment edge-runtime
/// <reference types="vite/client" />
// Kepler Agent's model picker offers each of the overlay's own models (sonnet, opus and haiku here), keeps the
// one picked, and runs the next reply on it. Before, the overlay had one model, so the picker listed only that.
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';
import { sealedBefore } from './sealed.fixture';

const brain = vi.hoisted(() => ({ models: [] as (string | undefined)[] }));
vi.mock('@private/convex', () => ({
  default: {
    model: {
      id: 'brain',
      name: 'Brain',
      model: 'sonnet',
      models: [{ id: 'sonnet', label: 'Claude Sonnet' }, { id: 'opus', label: 'Claude Opus' }, { id: 'haiku', label: 'Claude Haiku' }],
      generate: async (_token: string, _messages: unknown, options: { model?: string }) => (brain.models.push(options.model), { text: '{"reply": "From the brain."}', claude: true, finish: 'stop', cost: null }),
    },
  },
}));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));

beforeEach(() => {
  brain.models = [];
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function setup() {
  vi.useFakeTimers();
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  const accessToken = await sealedBefore('agent-token');
  await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken, createdAt: 1 }));
  return t;
}

async function ask(t: ReturnType<typeof convexTest>, text: string) {
  await t.mutation(api.agent.send, { text, today: '2026-11-25', timezone: 'UTC' });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe('House models in the Kepler Agent picker', () => {
  it('lists every house model with its name, and the status names the one in use', async () => {
    const t = await setup();
    expect(await t.action(api.models.agentOptions, {})).toEqual([{ provider: 'brain', kind: 'house', name: 'Brain', active: true, models: ['sonnet', 'opus', 'haiku'], labels: { sonnet: 'Claude Sonnet', opus: 'Claude Opus', haiku: 'Claude Haiku' } }]);
    expect(await t.query(api.models.status, {})).toMatchObject({ active: { kind: 'house', model: 'sonnet' }, labels: { opus: 'Claude Opus' } });
  });

  it('keeps the pick and runs the next reply on it; an id the house model doesn’t offer falls back to its default', async () => {
    const t = await setup();
    await ask(t, 'first');
    await t.mutation(api.models.setAgentModel, { provider: 'brain', model: 'opus' });
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: { provider: 'brain', kind: 'house', name: 'Brain', model: 'opus' }, missing: false });
    await ask(t, 'second');
    await t.mutation(api.models.setAgentModel, { provider: 'brain', model: 'gpt-9' });
    await ask(t, 'third');
    expect(brain.models).toEqual([undefined, 'opus', 'sonnet']);
  });
});
