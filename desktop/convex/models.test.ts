// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { generate, listModels, suggestModel } from './providers/models';
import { listTools } from './providers/mcp';
import schema from './schema';
import { isSealed } from './tokens';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

vi.mock('@private/convex', () => ({ default: { model: { id: 'brain', name: 'Brain', model: 'house', generate: async () => ({ text: null, claude: false, finish: null, cost: null }) } } }));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));

type Call = { url: string; headers: Headers; body: any };
let calls: Call[] = [];
let answer: (c: Call) => Response;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  calls = [];
  answer = () => json({ error: { message: 'unmocked' } }, 404);
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    return answer(c);
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const anthropic = (c: Call) =>
  c.url.endsWith('/v1/models?limit=100')
    ? c.headers.get('x-api-key') === 'sk-ant-good' ? json({ data: [{ id: 'claude-opus-9' }, { id: 'claude-sonnet-9' }, { id: 'claude-haiku-9' }] }) : json({ type: 'error', error: { message: 'invalid x-api-key' } }, 401)
    : c.url.endsWith('/v1/messages')
      ? json({ content: [{ type: 'text', text: '{"title": "Call the printer", "notes": "", "due": null, "subtasks": []}' }], stop_reason: 'end_turn' })
      : json({}, 404);

describe('Settings → Models', () => {
  it(`has no model on a fresh deployment, and the overlay’s model while an ${CANVAS_NAME} connection is signed in`, async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.models.status, {})).toEqual({ active: null, providers: [], house: null });
    expect(await t.action(api.ai.draftFromText, { text: 'Call the printer', docTitle: 'Launch', today: '2026-11-15' })).toBeNull();
    await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken: 'a', createdAt: 1 }));
    expect(await t.query(api.models.status, {})).toEqual({ active: { kind: 'house', name: 'Brain', model: 'house' }, providers: [], house: { id: 'brain', name: 'Brain', model: 'house' } });
    expect(calls).toEqual([]);
  });

  it('checks a key by listing its models, and shows a refused key in the provider’s words', async () => {
    answer = anthropic;
    const t = convexTest(schema, modules);
    expect(await t.action(api.models.check, { kind: 'anthropic', apiKey: ' sk-ant-good ' })).toEqual({ models: ['claude-opus-9', 'claude-sonnet-9', 'claude-haiku-9'], suggested: 'claude-sonnet-9' });
    await expect(t.action(api.models.check, { kind: 'anthropic', apiKey: 'sk-ant-bad' })).rejects.toThrow('Anthropic refused the key: invalid x-api-key');
    await expect(t.action(api.models.check, { kind: 'openai', apiKey: '  ' })).rejects.toThrow('Paste your OpenAI API key');
    await expect(t.action(api.models.check, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'ftp://x' })).rejects.toThrow('base URL');
  });

  it('stores the key sealed, never shows it, and runs drafts on the connected model ahead of the overlay’s', async () => {
    answer = anthropic;
    const t = convexTest(schema, modules);
    await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken: 'a', createdAt: 1 }));
    const id = await t.action(api.models.connect, { kind: 'anthropic', apiKey: 'sk-ant-good', model: 'claude-sonnet-9' });
    const row = await t.run((ctx) => ctx.db.get(id));
    expect(isSealed(row!.apiKey)).toBe(true);
    const status = await t.query(api.models.status, {});
    expect(status.active).toEqual({ kind: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-9' });
    expect(status.providers).toEqual([{ _id: id, kind: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-9', active: true, hasKey: true }]);
    expect(JSON.stringify(status)).not.toContain('sk-ant');

    calls = [];
    expect(await t.action(api.ai.draftFromText, { text: 'Call the printer about proofs', docTitle: 'Launch', today: '2026-11-15' })).toEqual({ title: 'Call the printer', notes: '', aiDraft: 'claude' });
    expect(calls.map((c) => c.url)).toEqual(['https://api.anthropic.com/v1/messages']);
    expect(calls[0].headers.get('x-api-key')).toBe('sk-ant-good');
    expect(calls[0].body).toMatchObject({ model: 'claude-sonnet-9', system: expect.stringContaining('document'), messages: [{ role: 'user', content: expect.stringContaining('Call the printer about proofs') }] });

    await t.mutation(api.models.use, {});
    expect((await t.query(api.models.status, {})).active?.kind).toBe('house');
    await t.mutation(api.models.use, { id });
    await t.mutation(api.models.setModel, { id, model: 'claude-opus-9' });
    expect((await t.query(api.models.status, {})).active?.model).toBe('claude-opus-9');
  });

  it('hands over to the newest other provider when the active one is removed, then to the house model or nothing', async () => {
    vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
    answer = (c) => (c.url.endsWith('/models') ? json({ data: [{ id: 'llama3.3' }] }) : json({}, 404));
    const t = convexTest(schema, modules);
    const a = await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'http://localhost:11434/v1/', model: 'llama3.3' });
    const b = await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: 'or-key', baseUrl: 'https://openrouter.test/api/v1', model: 'llama3.3' });
    expect(calls.map((c) => [c.url, c.headers.get('authorization')])).toEqual([['http://localhost:11434/v1/models', null], ['https://openrouter.test/api/v1/models', 'Bearer or-key']]);
    let s = await t.query(api.models.status, {});
    expect(s.providers.map((p) => [p._id, p.active, p.hasKey, p.baseUrl])).toEqual([[a, false, false, 'http://localhost:11434/v1'], [b, true, true, 'https://openrouter.test/api/v1']]);
    await t.mutation(api.models.remove, { id: b });
    s = await t.query(api.models.status, {});
    expect(s.active?.kind).toBe('openaiCompatible');
    await t.mutation(api.models.remove, { id: a });
    expect((await t.query(api.models.status, {})).active).toBeNull();
  });

  it('seals a base URL that carries a key, shows its masked copy, and calls the whole URL', async () => {
    answer = (c) => (c.url.endsWith('/models') ? json({ data: [{ id: 'llama3.3' }] }) : json({}, 404));
    const t = convexTest(schema, modules);
    const keyed = 'https://gateway.example.com/k/gw0secret0key0abcdef12/v1';
    const id = await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: keyed, model: 'llama3.3' });
    const row = (await t.run((ctx) => ctx.db.get(id)))!;
    expect(row.baseUrl).toBe('https://gateway.example.com/k/…/v1');
    expect(isSealed(row.sealedBaseUrl!)).toBe(true);
    expect(JSON.stringify(row)).not.toContain('gw0secret');
    expect((await t.query(api.models.status, {})).providers[0].baseUrl).toBe('https://gateway.example.com/k/…/v1');
    expect(await t.action(internal.tokens.staleCount, {})).toBe(0);
    calls = [];
    expect(await t.action(api.models.models, { id })).toEqual(['llama3.3']);
    expect(calls.map((c) => c.url)).toEqual([keyed + '/models']);
  });
});

describe('model adapters', () => {
  it('Anthropic: system apart, alternating turns starting with the user', async () => {
    answer = anthropic;
    await generate({ kind: 'anthropic', apiKey: 'k', model: 'claude-sonnet-9' }, [
      { role: 'system', content: 'S1' },
      { role: 'assistant', content: 'A0' },
      { role: 'user', content: 'U1' },
      { role: 'user', content: 'U2' },
      { role: 'system', content: 'S2' },
    ], { maxTokens: 100 });
    expect(calls[0].body).toEqual({ model: 'claude-sonnet-9', max_tokens: 100, system: 'S1\n\nS2', messages: [{ role: 'user', content: '(start)' }, { role: 'assistant', content: 'A0' }, { role: 'user', content: 'U1\n\nU2' }] });
  });

  it('OpenAI: the Responses API, with an effort only for reasoning models, and room to reason when one is picked', async () => {
    answer = () => json({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: '{"reply":' }, { type: 'output_text', text: ' "hi"}' }] }] });
    const msgs = [{ role: 'system' as const, content: 'S' }, { role: 'user' as const, content: 'U' }];
    expect(await generate({ kind: 'openai', apiKey: 'sk-o', model: 'gpt-5.2' }, msgs, { effort: 'medium' })).toEqual({ text: '{"reply": "hi"}', claude: false, finish: 'completed', cost: null });
    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    expect(calls[0].headers.get('authorization')).toBe('Bearer sk-o');
    expect(calls[0].body).toEqual({ model: 'gpt-5.2', instructions: 'S', input: [{ role: 'user', content: 'U' }], max_output_tokens: 16384, reasoning: { effort: 'medium' }, store: false });
    await generate({ kind: 'openai', apiKey: 'sk-o', model: 'gpt-4.1' }, msgs);
    expect(calls[1].body).not.toHaveProperty('reasoning');
    expect(calls[1].body.max_output_tokens).toBe(4096);
    await generate({ kind: 'openai', apiKey: 'sk-o', model: 'gpt-5.2' }, msgs);
    expect(calls[2].body).toMatchObject({ max_output_tokens: 4096, reasoning: { effort: 'low' } });
  });

  it('OpenAI-compatible: chat completions at the base URL, Claude through OpenRouter counts as Claude', async () => {
    answer = () => json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { cost: 0.0012 } });
    expect(await generate({ kind: 'openaiCompatible', apiKey: '', baseUrl: 'https://or.test/api/v1', model: 'anthropic/claude-sonnet-9' }, [{ role: 'user', content: 'U' }])).toEqual({ text: 'ok', claude: true, finish: 'stop', cost: 0.0012 });
    expect(calls[0].url).toBe('https://or.test/api/v1/chat/completions');
    expect(calls[0].body).toEqual({ model: 'anthropic/claude-sonnet-9', messages: [{ role: 'user', content: 'U' }], max_tokens: 4096 });
  });

  it('says only the status when a server at a user’s URL fails, and keeps OpenAI’s own message', async () => {
    const page = '<html>internal admin console, build 7f3a, db=orbit-prod</html>';
    answer = () => new Response(page, { status: 500 });
    await expect(generate({ kind: 'openaiCompatible', apiKey: '', baseUrl: 'https://lumen.example.com/v1', model: 'm' }, [{ role: 'user', content: 'U' }])).rejects.toThrow(/^OpenAI-compatible answered 500$/);
    answer = () => json({ error: { message: 'internal admin console says no' } }, 502);
    await expect(listModels({ kind: 'openaiCompatible', apiKey: 'k', baseUrl: 'https://lumen.example.com/v1' })).rejects.toThrow(/^OpenAI-compatible answered 502$/);
    await expect(listTools({ url: 'https://halcyon.example.com/mcp' })).rejects.toThrow(/^halcyon\.example\.com answered 502$/);
    answer = () => json({ error: { message: 'You exceeded your current quota' } }, 429);
    await expect(generate({ kind: 'openai', apiKey: 'k', model: 'gpt-5.2' }, [{ role: 'user', content: 'U' }])).rejects.toThrow('OpenAI answered 429: You exceeded your current quota');
  });

  it('lists OpenAI chat models only and suggests a sensible default', async () => {
    answer = () => json({ data: [{ id: 'gpt-5.2' }, { id: 'gpt-4o-realtime-preview' }, { id: 'text-embedding-3-large' }, { id: 'o4-mini' }, { id: 'gpt-image-1' }, { id: 'gpt-5' }] });
    const models = await listModels({ kind: 'openai', apiKey: 'k' });
    expect(models).toEqual(['gpt-5.2', 'o4-mini', 'gpt-5']);
    expect(suggestModel('openai', models)).toBe('gpt-5.2');
    expect(suggestModel('openaiCompatible', ['a', 'b'])).toBe('a');
    expect(suggestModel('anthropic', [])).toBeNull();
  });
});
