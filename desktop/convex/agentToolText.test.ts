// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { sealedBefore } from './sealed.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

// Kepler Agent on every route a chat can run on (your Anthropic key, your OpenAI key, an OpenAI-compatible server, the
// house model), with each model mocked at the HTTP or overlay edge: a model that writes its own tool-call markup
// instead of a JSON step gets those calls run, and markup never lands in a reply.

const overlay = vi.hoisted(() => ({ replies: [] as string[], messages: [] as { role: string; content: string }[][] }));
vi.mock('@private/convex', () => ({ default: { model: { id: 'brain', name: 'Brain', model: 'house', generate: async (_token: string, messages: { role: string; content: string }[]) => (overlay.messages.push(messages), { text: overlay.replies.shift() ?? '{"reply": "From the brain."}', claude: true, finish: 'stop', cost: null }) } } }));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
const OPENAI = 'https://api.openai.com/v1/responses';
const LOCAL = 'http://localhost:11434/v1/chat/completions';
const MARKUP = '<invoke name="getTask">\n<parameter name="task">YJ-1</parameter>\n</invoke>';
const ANSWER = '{"reply": "Orbit launch is on Oct 20.", "sources": ["YJ-1"]}';
const BROKEN = '<invoke>\n<parameter name="task">YJ-1</parameter>\n</invoke>';

type Route = 'anthropic' | 'openai' | 'compatible' | 'house';
let sent: { url: string; body: any }[] = [];
let replies: string[] = [];
const wrap: Record<Exclude<Route, 'house'>, (text: string) => unknown> = {
  anthropic: (text) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }),
  openai: (text) => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }),
  compatible: (text) => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }),
};
const routeOf = (url: string): Exclude<Route, 'house'> | null => (url === ANTHROPIC ? 'anthropic' : url === OPENAI ? 'openai' : url === LOCAL ? 'compatible' : null);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  sent = [];
  replies = [];
  overlay.replies = [];
  overlay.messages = [];
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.endsWith('/models') || url.endsWith('/models?limit=100')) return json({ data: [{ id: 'claude-sonnet-9' }, { id: 'gpt-5.2' }, { id: 'llama' }] });
    const route = routeOf(url);
    if (!route) return json({}, 404);
    sent.push({ url, body });
    return json(wrap[route](replies.shift() ?? '{"reply": "Done."}'));
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup(route: Route) {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  await t.mutation(api.tasks.create, { task: { status: 'todo', priority: 0, tags: [], length: 60, notes: '', link: '', title: 'Orbit launch' }, day: '2026-10-20' });
  const ids = {
    anthropic: (await t.action(api.models.connect, { kind: 'anthropic', apiKey: 'sk-ant', model: 'claude-sonnet-9' })) as string,
    openai: (await t.action(api.models.connect, { kind: 'openai', apiKey: 'sk-o', model: 'gpt-5.2' })) as string,
    compatible: (await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llama' })) as string,
  };
  const model = { anthropic: { provider: ids.anthropic, model: 'claude-sonnet-9' }, openai: { provider: ids.openai, model: 'gpt-5.2' }, compatible: { provider: ids.compatible, model: 'llama' } };
  if (route === 'house') {
    for (const id of Object.values(ids)) await t.mutation(api.models.remove, { id: id as Id<'modelProviders'> });
    await t.run(async (ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken: await sealedBefore('agent-token'), createdAt: 1 }));
  }
  sent = [];
  return { t, model: route === 'house' ? undefined : model[route] };
}

/** The model's replies in order, on that route. */
const script = (route: Route, ...texts: string[]) => (route === 'house' ? overlay.replies.push(...texts) : replies.push(...texts));
/** What the model was sent on each call, as plain text. */
const asked = (route: Route): string[] => (route === 'house' ? overlay.messages.map((m) => JSON.stringify(m)) : sent.map((s) => JSON.stringify(s.body)));

async function ask(t: ReturnType<typeof convexTest>, text: string, model?: { provider: string; model: string }) {
  vi.useFakeTimers();
  const s = await t.mutation(api.agent.send, { text, today: '2026-10-21', timezone: 'America/New_York', ...(model ? { model } : {}) });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  return (await t.query(api.agent.messages, { chatId: s.chatId })).find((m) => m._id === s.messageId)!;
}

describe('Kepler Agent: tool calls written as markup, per route', () => {
  for (const route of ['anthropic', 'openai', 'compatible', 'house'] as const) {
    it(route + ': runs <invoke> calls as tools and answers, with no markup in the reply', async () => {
      const { t, model } = await setup(route);
      script(route, MARKUP, ANSWER);
      const reply = await ask(t, 'when is the orbit launch?', model);
      expect(reply).toMatchObject({ status: 'done', text: 'Orbit launch is on Oct 20.', steps: ['Read YJ-1'] });
      const calls = asked(route);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('[getTask] YJ-1');
      expect(calls[1]).toContain('\\"calls\\":[{\\"tool\\":\\"getTask\\",\\"args\\":{\\"task\\":\\"YJ-1\\"}}]');
      expect(calls[0]).toContain('never as <invoke> or other tool-call tags');
    });

    it(route + ': markup it can’t run never shows, the reply says it got no answer', async () => {
      const { t, model } = await setup(route);
      script(route, BROKEN, BROKEN);
      const reply = await ask(t, 'when is the orbit launch?', model);
      expect(asked(route)).toHaveLength(2);
      expect(reply).toMatchObject({ status: 'error', text: 'I didn’t get an answer back. Try again?' });
      expect(reply.text).not.toMatch(/<\/?(invoke|parameter)/);
    });

    it(route + ': stops reading the same task after three identical calls and asks for the reply', async () => {
      const { t, model } = await setup(route);
      const read = '{"calls": [{"tool": "getTask", "args": {"task": "YJ-1"}}]}';
      script(route, read, read, read, ANSWER);
      const reply = await ask(t, 'when is the orbit launch?', model);
      const calls = asked(route);
      expect(calls).toHaveLength(4);
      expect(calls[3]).toContain('Stop repeating it');
      expect(calls[3]).toContain('Stop using tools and give your reply now');
      expect(reply).toMatchObject({ status: 'done', text: 'Orbit launch is on Oct 20.' });
    });
  }

  it('one slip early in a turn doesn’t use up the retry for a later one', async () => {
    const { t } = await setup('house');
    script('house', 'Let me look.', '{"calls": [{"tool": "findTasks", "args": {"text": "orbit"}}]}', 'Found it, one moment.', ANSWER);
    const reply = await ask(t, 'when is the orbit launch?');
    expect(overlay.messages).toHaveLength(4);
    expect(overlay.messages[3]!.at(-1)!.content).toContain('wasn’t one JSON object');
    expect(reply).toMatchObject({ status: 'done', text: 'Orbit launch is on Oct 20.', steps: ['Found YJ-1'] });
  });

  it('keeps the words of a reply and drops markup that came with them', async () => {
    const { t, model } = await setup('anthropic');
    script('anthropic', '{"reply": "Orbit launch is on Oct 20.\\n<invoke name=\\"getTask\\"><parameter name=\\"task\\">YJ-1</parameter></invoke>"}');
    const reply = await ask(t, 'when is the orbit launch?', model);
    expect(reply).toMatchObject({ status: 'done', text: 'Orbit launch is on Oct 20.' });
  });
});
