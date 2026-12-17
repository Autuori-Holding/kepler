// @vitest-environment edge-runtime
/// <reference types="vite/client" />
// The house model's choices are ids that name their company (anthropic/claude-opus-5.5), so the pickers draw them like
// Capy's catalog. A pick saved under an older id (opus) still names that model and runs on it, never on the default.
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
      model: 'anthropic/claude-sonnet-5.5',
      models: [
        { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', alias: 'sonnet' },
        { id: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', alias: 'opus' },
      ],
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

describe('House model picks saved under an older id', () => {
  it('reads back as the model’s id and runs the next reply on it', async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await t.mutation(api.data.init, {});
    const accessToken = await sealedBefore('agent-token');
    await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken, createdAt: 1 }));
    await t.run((ctx) => ctx.db.insert('prefs', { name: 'agentModel', value: JSON.stringify({ provider: 'brain', kind: 'house', model: 'opus' }) }));
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: { provider: 'brain', kind: 'house', name: 'Brain', model: 'anthropic/claude-opus-5.5' }, missing: false });
    await t.mutation(api.agent.send, { text: 'hi', today: '2026-11-25', timezone: 'UTC' });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.mutation(api.models.setAgentModel, { provider: 'brain', model: 'sonnet' });
    expect(await t.query(api.models.agentModel, {})).toMatchObject({ pick: { model: 'anthropic/claude-sonnet-5.5' } });
    expect(brain.models).toEqual(['anthropic/claude-opus-5.5']);
  });
});
