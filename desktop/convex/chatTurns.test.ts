// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { sealedBefore } from './sealed.fixture';
import { STALLED_TEXT } from './turns';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';
import { TURN_LEASE_MS } from '../src/shared/turnLease';

// A reply's turn in plain Chats and in Kepler Agent, on the house model (text only), with the model and Firecrawl mocked:
// the turn runs on the server whatever the app does, a run that ends without finishing its reply reads as stalled and
// never blocks the next message, the lease check ends it in the database, and a reply cut off partway through a tag
// never keeps the fragment. On Nov 30 a plain chat saved "</" as its reply after the model wrote its search
// as <invoke name="web_search">query>…</invoke>, a form the text protocol didn't run.

const overlay = vi.hoisted(() => ({ replies: [] as string[], messages: [] as { role: string; content: string }[][] }));
vi.mock('@private/convex', () => ({ default: { model: { id: 'brain', name: 'Brain', model: 'house', generate: async (_token: string, messages: { role: string; content: string }[]) => (overlay.messages.push(messages), { text: overlay.replies.shift() ?? '{"reply": "From the brain."}', claude: true, finish: 'stop', cost: null }) } } }));

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const Q = 'how much do different rogue weapons and armor cost in honor points in wow forever';
const PAGE = 'https://wowhead.com/forever/guide/pvp-overview-ranking-rewards';
const ANSWER = 'Rank 14 weapons cost 26,950 honor in WoW Forever ([wowhead.com](' + PAGE + ')).';
/** The form Claude Sonnet 5.5 wrote its search in on the house route (live, Nov 30), cut off after "</" as the saved reply was. */
const BARE_CUT = '<invoke name="web_search">query>WoW Forever rogue PvP weapons armor honor point cost</invoke>\n</';

let firecrawl: { url: string; body: any }[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  firecrawl = [];
  overlay.replies = [];
  overlay.messages = [];
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubEnv('FIRECRAWL_API_KEY', 'fc-env');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (!url.startsWith('https://api.firecrawl.dev/')) return json({}, 404);
    firecrawl.push({ url, body });
    if (url.endsWith('/search')) return json({ success: true, data: { web: [{ url: PAGE, title: 'PvP ranking rewards', description: 'Honor costs per rank.' }] } });
    return json({ success: true, data: { markdown: 'Rank 14 weapons: 26,950 honor.', metadata: { title: 'PvP rewards', sourceURL: PAGE, statusCode: 200 } } });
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
  await t.mutation(api.tasks.create, { task: { status: 'todo', priority: 0, tags: [], length: 60, notes: '', link: '', title: 'Orbit launch' }, day: '2026-10-20' });
  await t.run(async (ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken: await sealedBefore('agent-token'), createdAt: 1 }));
  return t;
}

type T = Awaited<ReturnType<typeof setup>>;
type Kind = 'plain' | 'agent';
const send = (t: T, kind: Kind, text: string, chatId?: string) =>
  kind === 'plain' ? t.mutation(api.plainChats.send, { text, today: '2026-11-30', timezone: 'America/New_York', ...(chatId ? { chatId } : {}) }) : t.mutation(api.agent.send, { text, today: '2026-11-30', timezone: 'America/New_York', ...(chatId ? { chatId } : {}) });
const messages = (t: T, chatId: string) => t.query(api.agent.messages, { chatId });
const row = (t: T, id: string) => t.run((ctx) => ctx.db.get(id as Id<'agentMessages'>));
const listed = async (t: T, kind: Kind, chatId: string) => (kind === 'plain' ? await t.query(api.plainChats.list, {}) : await t.query(api.agent.chats, {})).find((c) => c._id === chatId)!;
/** Kills a reply's run before it starts, as a deploy or a crash outside its own error handling would. */
const killRun = async (t: T, id: string) => {
  const r = await row(t, id);
  await t.run((ctx) => ctx.scheduler.cancel(r!.runId!));
};
const runAll = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

for (const kind of ['plain', 'agent'] as const) {
  const name = kind === 'plain' ? 'plain Chats' : 'Kepler Agent';
  const answer = kind === 'plain' ? 'Hi there.' : '{"reply": "Hi there."}';

  describe(name + ': a turn and the app', () => {
    it('runs on the server: the app leaving the chat mid-reply (nothing subscribed, nothing sent) never stops it, and the next message goes through', async () => {
      const t = await setup();
      vi.useFakeTimers();
      overlay.replies = [answer, answer];
      const first = await send(t, kind, 'hello');
      expect((await row(t, first.messageId))!.runId).toBeDefined();
      await runAll(t);
      expect(await row(t, first.messageId)).toMatchObject({ status: 'done', text: 'Hi there.' });
      const next = await send(t, kind, 'and again', first.chatId);
      await runAll(t);
      expect(await row(t, next.messageId)).toMatchObject({ status: 'done', text: 'Hi there.' });
      expect((await listed(t, kind, first.chatId)).working).toBe(false);
    });

    it('a reply whose run is still going inside its lease keeps the chat busy', async () => {
      const t = await setup();
      vi.useFakeTimers();
      const first = await send(t, kind, 'hello');
      expect((await messages(t, first.chatId)).at(-1)).toMatchObject({ status: 'working' });
      expect(await listed(t, kind, first.chatId)).toMatchObject({ working: true });
      expect((await listed(t, kind, first.chatId)).stalled).toBeUndefined();
      await expect(send(t, kind, 'hello?', first.chatId)).rejects.toThrow(/still answering/i);
    });

    it('a run that ended without finishing its reply reads as stalled at once, and the next message ends it and gets its own answer', async () => {
      const t = await setup();
      vi.useFakeTimers();
      const first = await send(t, kind, Q);
      await killRun(t, first.messageId);
      const shown = (await messages(t, first.chatId)).at(-1)!;
      expect(shown).toMatchObject({ _id: first.messageId, status: 'error', stalled: true, text: STALLED_TEXT });
      expect(shown).not.toHaveProperty('runId');
      expect(await listed(t, kind, first.chatId)).toMatchObject({ working: false, stalled: true });
      expect((await row(t, first.messageId))!.status).toBe('working');
      overlay.replies = [answer];
      const next = await send(t, kind, 'hello', first.chatId);
      expect(await row(t, first.messageId)).toMatchObject({ status: 'error', stalled: true, text: STALLED_TEXT, doneAt: expect.any(Number) });
      await runAll(t);
      expect(await row(t, next.messageId)).toMatchObject({ status: 'done', text: 'Hi there.' });
      expect((await listed(t, kind, first.chatId)).stalled).toBeUndefined();
    });

    it('the lease check ends a stalled reply in the database TURN_LEASE_MS after it started, and leaves a finished one alone', async () => {
      const t = await setup();
      vi.useFakeTimers();
      const start = Date.now();
      const dead = await send(t, kind, Q);
      await killRun(t, dead.messageId);
      await runAll(t);
      const ended = (await row(t, dead.messageId))!;
      expect(ended).toMatchObject({ status: 'error', stalled: true, text: STALLED_TEXT });
      expect(ended.doneAt! - start).toBeGreaterThanOrEqual(TURN_LEASE_MS);
      overlay.replies = [answer];
      const fine = await send(t, kind, 'hello', dead.chatId);
      await runAll(t);
      expect(await row(t, fine.messageId)).toMatchObject({ status: 'done', text: 'Hi there.' });
      expect((await row(t, fine.messageId))!.stalled).toBeUndefined();
    });
  });
}

describe('plain Chats: a reply cut off partway through a tag', () => {
  it('house route: runs a search the model wrote as bare text in an invoke, and never saves the cut-off "</"', async () => {
    const t = await setup();
    vi.useFakeTimers();
    overlay.replies = [BARE_CUT, ANSWER];
    const s = await send(t, 'plain', Q);
    await runAll(t);
    expect(firecrawl.map((c) => c.body.query)).toEqual(['WoW Forever rogue PvP weapons armor honor point cost']);
    expect(await row(t, s.messageId)).toMatchObject({ status: 'done', text: ANSWER, steps: ['Searched the web for “WoW Forever rogue PvP weapons armor honor point cost”'] });
  });

  it('house route: a reply that only tried to call, in a form that can’t run, is told the form once and goes again', async () => {
    const t = await setup();
    vi.useFakeTimers();
    overlay.replies = ['<invoke name="web_search">undefined</invoke>\n</', '<web_search>rogue honor costs</web_search>', ANSWER];
    const s = await send(t, 'plain', Q);
    await runAll(t);
    expect(overlay.messages[1]!.at(-1)!.content).toContain('wasn’t in the form asked for');
    expect(overlay.messages[1]!.at(-1)!.content).toContain('<web_search>query</web_search>');
    expect(firecrawl.map((c) => c.body.query)).toEqual(['rogue honor costs']);
    expect(await row(t, s.messageId)).toMatchObject({ status: 'done', text: ANSWER });
  });

  it('an answer that stops partway through a tag is saved without the fragment', async () => {
    const t = await setup();
    vi.useFakeTimers();
    for (const cut of ['\n</', '\n<web_se', '\n<web_search>more on rank 14', '\n<invoke name="web_search">\n<parameter name="query">rank']) {
      overlay.replies = [ANSWER + cut];
      const s = await send(t, 'plain', Q);
      await runAll(t);
      expect(await row(t, s.messageId)).toMatchObject({ status: 'done', text: ANSWER });
    }
  });

  it('a reply that was nothing but a cut-off tag says it got no answer instead of showing "</"', async () => {
    const t = await setup();
    vi.useFakeTimers();
    overlay.replies = ['</', '</', '</', '</', '</', '</', '</', '</'];
    const s = await send(t, 'plain', Q);
    await runAll(t);
    expect(await row(t, s.messageId)).toMatchObject({ status: 'error', text: 'The model sent back an empty answer.' });
  });
});

describe('Kepler Agent: a reply cut off partway through a tag', () => {
  it('is saved without the fragment', async () => {
    const t = await setup();
    vi.useFakeTimers();
    overlay.replies = ['{"reply": "Orbit launch is on Oct 20.\\n\\n</inv"}'];
    const s = await send(t, 'agent', 'when is the orbit launch?');
    await runAll(t);
    expect(await row(t, s.messageId)).toMatchObject({ status: 'done', text: 'Orbit launch is on Oct 20.' });
  });
});
