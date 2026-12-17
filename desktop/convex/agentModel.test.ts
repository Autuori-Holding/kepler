// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { sealedBefore } from './sealed.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

// The model new chats start on (models.agentModel, Settings › Chats), a chat's own pick from its composer
// (agentChats.model), and the background model drafts run on: kept on the deployment, and dropped back to the next
// level while a pick's key is gone.

const overlay = vi.hoisted(() => ({ calls: [] as string[], efforts: [] as (string | undefined)[] }));
vi.mock('@private/convex', () => ({ default: { model: { id: 'brain', name: 'Brain', model: 'house', efforts: ['low', 'medium', 'high', 'xhigh'], generate: async (token: string, _m: unknown, o: { effort?: string }) => (overlay.calls.push(token), overlay.efforts.push(o.effort), { text: '{"reply": "From the brain."}', claude: true, finish: 'stop', cost: null }) } } }));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));

type Call = { url: string; body: any };
let calls: Call[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  calls = [];
  overlay.calls = [];
  overlay.efforts = [];
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.url === 'https://api.anthropic.com/v1/models?limit=100') return json({ data: [{ id: 'claude-opus-9' }, { id: 'claude-sonnet-9' }] });
    if (c.url === 'https://api.anthropic.com/v1/messages') return json({ content: [{ type: 'text', text: '{"reply": "Hi from Claude.", "title": "Call the printer", "notes": ""}' }], stop_reason: 'end_turn' });
    if (c.url === 'https://api.openai.com/v1/models') return json({ data: [{ id: 'gpt-5.2' }, { id: 'gpt-4.1' }] });
    if (c.url === 'https://api.openai.com/v1/responses') return json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"reply": "Hi from GPT."}' }] }] });
    if (c.url.startsWith('http://localhost')) return json({ error: 'down' }, 503);
    return json({}, 404);
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  const openai = await t.action(api.models.connect, { kind: 'openai', apiKey: 'sk-o', model: 'gpt-4.1' });
  const claude = await t.action(api.models.connect, { kind: 'anthropic', apiKey: 'sk-ant', model: 'claude-sonnet-9' });
  calls = [];
  return { t, openai: openai as string, claude: claude as string };
}

async function ask(t: ReturnType<typeof convexTest>, text: string, more: { chatId?: string; model?: { provider: string; model: string } } = {}) {
  vi.useFakeTimers();
  const sent = await t.mutation(api.agent.send, { text, today: '2026-11-20', timezone: 'America/New_York', ...more });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  return (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)!;
}

const sentTo = () => calls.filter((c) => !c.url.includes('/models')).map((c) => [c.url, c.body?.model]);

describe('Kepler Agent model', () => {
  it('follows the model in use until one is picked, then runs Kepler Agent and drafts on the pick until a background model is picked', async () => {
    const { t, openai } = await setup();
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: null, missing: false });
    expect(await ask(t, 'hello')).toMatchObject({ status: 'done', text: 'Hi from Claude.' });
    expect(sentTo()).toEqual([['https://api.anthropic.com/v1/messages', 'claude-sonnet-9']]);

    await t.mutation(api.models.setAgentModel, { provider: openai, model: ' gpt-5.2 ' });
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: { provider: openai, kind: 'openai', name: 'OpenAI', model: 'gpt-5.2' }, missing: false });
    calls = [];
    expect(await ask(t, 'hello again')).toMatchObject({ status: 'done', text: 'Hi from GPT.' });
    expect(sentTo()).toEqual([['https://api.openai.com/v1/responses', 'gpt-5.2']]);

    calls = [];
    await t.action(api.ai.draftFromText, { text: 'Call the printer', docTitle: 'Launch', today: '2026-11-20' });
    expect(sentTo()).toEqual([['https://api.openai.com/v1/responses', 'gpt-5.2']]);

    calls = [];
    expect(await ask(t, 'and once more')).toMatchObject({ text: 'Hi from GPT.' });
    expect((await t.query(api.models.status, {})).active).toEqual({ kind: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-9' });
    expect(await t.query(api.prefs.get, {})).not.toHaveProperty('agentModel');
  });

  it('keeps the model a chat started on, while new chats follow the default', async () => {
    const { t, openai } = await setup();
    const first = await ask(t, 'on gpt', { model: { provider: openai, model: 'gpt-5.2' } });
    expect(first).toMatchObject({ text: 'Hi from GPT.' });
    expect(sentTo()).toEqual([['https://api.openai.com/v1/responses', 'gpt-5.2']]);
    expect((await t.query(api.agent.chats, {}))[0]).toMatchObject({ model: { provider: openai, model: 'gpt-5.2' } });

    calls = [];
    expect(await ask(t, 'a fresh chat')).toMatchObject({ text: 'Hi from Claude.' });
    expect(sentTo()).toEqual([['https://api.anthropic.com/v1/messages', 'claude-sonnet-9']]);

    calls = [];
    expect(await ask(t, 'still gpt?', { chatId: first.chatId })).toMatchObject({ text: 'Hi from GPT.' });
    await expect(ask(t, 'on nothing', { model: { provider: 'nonsense', model: 'x' } })).rejects.toThrow('That model isn’t connected any more');
  });

  it('falls back to the model in use when the pick’s key is removed, says so, and clears back to following', async () => {
    const { t, openai } = await setup();
    await t.mutation(api.models.setAgentModel, { provider: openai, model: 'gpt-5.2' });
    await t.mutation(api.models.remove, { id: openai as never });
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: { provider: openai, kind: 'openai', name: 'OpenAI', model: 'gpt-5.2' }, missing: true });
    expect(await ask(t, 'still there?')).toMatchObject({ status: 'done', text: 'Hi from Claude.' });
    expect(sentTo()).toEqual([['https://api.anthropic.com/v1/messages', 'claude-sonnet-9']]);

    await expect(t.mutation(api.models.setAgentModel, { provider: openai, model: 'gpt-5.2' })).rejects.toThrow('That model isn’t connected any more');
    await expect(t.mutation(api.models.setAgentModel, { provider: 'nonsense', model: 'x' })).rejects.toThrow('That model isn’t connected any more');
    await expect(t.mutation(api.models.setAgentModel, { provider: 'brain' })).rejects.toThrow('Brain needs the agent’s sign-in in Settings → Integrations');
    await t.mutation(api.models.setAgentModel, {});
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: null, missing: false });
  });

  it('runs on the house model when picked, and back on the model in use when the agent signs out', async () => {
    const { t } = await setup();
    const accessToken = await sealedBefore('agent-token');
    const conn = await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken, createdAt: 1 }));
    await t.mutation(api.models.setAgentModel, { provider: 'brain', model: 'ignored' });
    expect(await t.query(api.models.agentModel, {})).toEqual({ pick: { provider: 'brain', kind: 'house', name: 'Brain', model: 'house' }, missing: false });
    expect(await ask(t, 'hi brain')).toMatchObject({ text: 'From the brain.' });
    expect(overlay.calls).toEqual(['agent-token']);
    expect(sentTo()).toEqual([]);
    await t.run((ctx) => ctx.db.patch(conn, { signedOut: true }));
    expect((await t.query(api.models.agentModel, {})).missing).toBe(true);
    expect(await ask(t, 'and now?')).toMatchObject({ text: 'Hi from Claude.' });
  });

  it('lists every connected key’s models, the one in use first; a provider that fails still offers its model', async () => {
    vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
    const { t, openai, claude } = await setup();
    const ollama = await t.run((ctx) => ctx.db.insert('modelProviders', { kind: 'openaiCompatible', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.3', active: false, createdAt: 3 }));
    expect(await t.action(api.models.agentOptions, {})).toEqual([
      { provider: claude, kind: 'anthropic', name: 'Anthropic', active: true, models: ['claude-opus-9', 'claude-sonnet-9'] },
      { provider: openai, kind: 'openai', name: 'OpenAI', active: false, models: ['gpt-5.2', 'gpt-4.1'] },
      { provider: ollama, kind: 'openaiCompatible', name: 'OpenAI-compatible', baseUrl: 'http://localhost:11434/v1', active: false, models: ['llama3.3'], error: expect.stringContaining('OpenAI-compatible answered 503') },
    ]);
  });
});

describe('Plain chats', () => {
  async function plainAsk(t: ReturnType<typeof convexTest>, text: string, more: { chatId?: string; model?: { provider: string; model: string } } = {}) {
    vi.useFakeTimers();
    const sent = await t.mutation(api.plainChats.send, { text, today: '2026-11-20', timezone: 'America/New_York', ...more });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    return { sent, reply: (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)! };
  }

  it('asks the model the new chat picked, with no tools and nothing from Kepler, and keeps out of Kepler Agent’s chats', async () => {
    const { t, openai } = await setup();
    const { sent, reply } = await plainAsk(t, 'What rhymes with orange?', { model: { provider: openai, model: 'gpt-5.2' } });
    expect(reply).toMatchObject({ status: 'done' });
    const asked = calls.filter((c) => !c.url.includes('/models'));
    expect(asked.map((c) => [c.url, c.body?.model])).toEqual([['https://api.openai.com/v1/responses', 'gpt-5.2']]);
    expect(asked[0].body.tools ?? []).toEqual([]);
    expect(JSON.stringify(asked[0].body)).toContain('This is a plain chat');
    expect(await t.query(api.plainChats.list, {})).toMatchObject([{ _id: sent.chatId, title: 'What rhymes with orange?', working: false, model: { provider: openai, model: 'gpt-5.2' } }]);
    expect((await t.query(api.agent.chats, {})).map((c) => c._id)).not.toContain(sent.chatId);
    await expect(t.mutation(api.agent.send, { chatId: sent.chatId, text: 'hi', today: '2026-11-20', timezone: 'America/New_York' })).rejects.toThrow('plain chat');

    calls = [];
    const again = await plainAsk(t, 'And with purple?', { chatId: sent.chatId });
    expect(again.sent.chatId).toBe(sent.chatId);
    const second = calls.filter((c) => !c.url.includes('/models'));
    expect(second.map((c) => c.body?.model)).toEqual(['gpt-5.2']);
    expect(JSON.stringify(second[0].body)).toContain('What rhymes with orange?');
  });

  it('starts on Settings › Chats’ default without a pick, and answers a resend with the same turn', async () => {
    const { t } = await setup();
    const first = await plainAsk(t, 'hello', { });
    expect(calls.filter((c) => !c.url.includes('/models')).map((c) => c.body?.model)).toEqual(['claude-sonnet-9']);
    vi.useFakeTimers();
    const a = await t.mutation(api.plainChats.send, { text: 'once', today: '2026-11-20', timezone: 'UTC', requestId: 'r1', chatId: first.sent.chatId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const b = await t.mutation(api.plainChats.send, { text: 'once', today: '2026-11-20', timezone: 'UTC', requestId: 'r1', chatId: first.sent.chatId });
    vi.useRealTimers();
    expect(b).toEqual(a);
    await expect(t.mutation(api.plainChats.send, { text: '   ', today: '2026-11-20', timezone: 'UTC' })).rejects.toThrow('Type a message');
  });
});


// A plain chat's effort reaches its provider in that provider's own field: Anthropic's output_config.effort (with adaptive
// thinking at XHigh and Max), OpenAI's reasoning.effort, an OpenAI-compatible server's reasoning_effort, and the house
// model's options.effort. It's kept on the chat, set from the composer, and new chats start at Settings › Chats' default.
describe('Plain chat effort', () => {
  type More = { chatId?: string; model?: { provider: string; model: string }; reasoning?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' };
  async function plainAsk(t: ReturnType<typeof convexTest>, text: string, more: More = {}) {
    calls = [];
    vi.useFakeTimers();
    const sent = await t.mutation(api.plainChats.send, { text, today: '2026-11-27', timezone: 'UTC', ...more });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    const asked = calls.filter((c) => !c.url.includes('/models'));
    return { sent, asked, reply: (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)! };
  }

  it('sends Anthropic the chosen effort as output_config.effort, with room to think, and adaptive thinking at Max', async () => {
    const { t, claude } = await setup();
    const high = await plainAsk(t, 'Plan my week', { model: { provider: claude, model: 'claude-sonnet-9' }, reasoning: 'high' });
    expect(high.reply.status).toBe('done');
    expect(high.asked).toHaveLength(1);
    expect(high.asked[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(high.asked[0].body).toMatchObject({ model: 'claude-sonnet-9', max_tokens: 16384, output_config: { effort: 'high' } });
    expect(high.asked[0].body.thinking).toBeUndefined();
    console.log('Anthropic request at High:', JSON.stringify({ model: high.asked[0].body.model, max_tokens: high.asked[0].body.max_tokens, output_config: high.asked[0].body.output_config }));

    expect(await t.query(api.plainChats.list, {})).toMatchObject([{ _id: high.sent.chatId, reasoning: 'high' }]);
    await t.mutation(api.plainChats.setReasoning, { chatId: high.sent.chatId, reasoning: 'max' });
    const max = await plainAsk(t, 'And next week?', { chatId: high.sent.chatId });
    expect(max.asked[0].body).toMatchObject({ output_config: { effort: 'max' }, thinking: { type: 'adaptive' } });
    console.log('Anthropic request at Max:', JSON.stringify({ output_config: max.asked[0].body.output_config, thinking: max.asked[0].body.thinking }));
  });

  it('sends OpenAI the chosen effort as reasoning.effort, on any model the picker gave levels', async () => {
    const { t, openai } = await setup();
    const { asked, sent } = await plainAsk(t, 'Explain monads', { model: { provider: openai, model: 'gpt-6.2-sol' }, reasoning: 'xhigh' });
    expect(asked.map((c) => [c.url, c.body.model, c.body.reasoning])).toEqual([['https://api.openai.com/v1/responses', 'gpt-6.2-sol', { effort: 'xhigh' }]]);
    expect(asked[0].body.max_output_tokens).toBe(16384);
    console.log('OpenAI request at XHigh:', JSON.stringify({ model: asked[0].body.model, reasoning: asked[0].body.reasoning, max_output_tokens: asked[0].body.max_output_tokens }));
    const low = await plainAsk(t, 'Shorter', { chatId: sent.chatId, reasoning: 'low' });
    expect(low.asked[0].body.reasoning).toEqual({ effort: 'low' });
  });

  it('starts a new chat at Settings › Chats’ default effort, and a chat without one at the provider’s own', async () => {
    const { t, claude, openai } = await setup();
    await t.mutation(api.models.setAgentModel, { provider: claude, model: 'claude-sonnet-9', reasoning: 'xhigh' });
    expect(await t.query(api.models.agentModel, {})).toMatchObject({ pick: { provider: claude, model: 'claude-sonnet-9', reasoning: 'xhigh' }, missing: false });
    const first = await plainAsk(t, 'hello');
    expect(first.asked[0].body).toMatchObject({ model: 'claude-sonnet-9', output_config: { effort: 'xhigh' }, thinking: { type: 'adaptive' } });

    await t.mutation(api.models.setAgentModel, { provider: claude, model: 'claude-sonnet-9' });
    const plain = await plainAsk(t, 'hi again');
    expect(plain.asked[0].body.output_config).toBeUndefined();
    expect(plain.asked[0].body.max_tokens).toBe(4096);
    // Kepler Agent's chats keep running without an effort, whatever Settings › Chats' default says.
    await t.mutation(api.models.setAgentModel, { provider: openai, model: 'gpt-4.1', reasoning: 'high' });
    calls = [];
    await ask(t, 'What is on today?');
    expect(calls.filter((c) => !c.url.includes('/models')).map((c) => c.body.reasoning)).toEqual([undefined]);
  });

  it('gives an OpenAI-compatible server reasoning_effort and the house model options.effort', async () => {
    const { t } = await setup();
    const compat = await t.run((ctx) => ctx.db.insert('modelProviders', { kind: 'openaiCompatible', apiKey: '', baseUrl: 'https://gateway.example/v1', model: 'google/gemini-3.8-flash', active: false, createdAt: 1 }));
    const r = await plainAsk(t, 'Hi', { model: { provider: compat, model: 'google/gemini-3.8-flash' }, reasoning: 'medium' });
    expect(r.asked.map((c) => [c.url, c.body.reasoning_effort])).toEqual([['https://gateway.example/v1/chat/completions', 'medium']]);

    const accessToken = await sealedBefore('agent-token');
    await t.run((ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken, createdAt: 1 }));
    expect((await t.query(api.models.status, {})).house).toEqual({ id: 'brain', name: 'Brain', model: 'house', efforts: ['low', 'medium', 'high', 'xhigh'] });
    await plainAsk(t, 'Hi', { model: { provider: 'brain', model: 'house' }, reasoning: 'high' });
    expect(overlay.efforts).toEqual(['high']);
  });

  it('refuses an effort for a chat that isn’t a plain one', async () => {
    const { t } = await setup();
    const reply = await ask(t, 'hello');
    await expect(t.mutation(api.plainChats.setReasoning, { chatId: reply.chatId, reasoning: 'low' })).rejects.toThrow('That chat was deleted');
  });
});
