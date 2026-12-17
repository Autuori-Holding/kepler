// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { canvasAgent } from './canvasAgent.fixture';
import { convexOverlay } from './overlay';
import { sealedBefore } from './sealed.fixture';
import { ProviderError } from './providers/shared';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';
import { WEB_LIMITS } from '../src/shared/webSearch';

// Web search in plain Chats provided by the workspace (the overlay's `web`, on the agent connection's token) while no
// Firecrawl key is set: it searches with no key, a key of your own or the deployment's still wins, and until the
// workspace serves it (it refuses) chats are told plainly they can't search, and try again an hour later.

const overlay = vi.hoisted(() => ({ replies: [] as string[], prompts: [] as string[], searched: [] as { token: string; query: string; limit: number }[], scraped: [] as string[], refuse: false }));
vi.mock('@private/convex', async () => {
  const { ProviderError } = await import('./providers/shared');
  const refusal = () => new ProviderError('Workspace: this credential is limited to its own tools', 403, 'auth_forbidden');
  return {
    default: {
      model: { id: 'brain', name: 'Brain', model: 'house', generate: async (_token: string, messages: { role: string; content: string }[]) => (overlay.prompts.push(messages[0]!.content), { text: overlay.replies.shift() ?? 'From the brain.', claude: true, finish: 'stop', cost: null }) },
      web: {
        async search(token: string, query: string, limit: number) {
          if (overlay.refuse) throw refusal();
          overlay.searched.push({ token, query, limit });
          return [{ url: 'https://polestar.guide/guides/reputation/alterac-valley', title: 'Alterac Valley reputation', description: 'Marks of Honor and turn-ins.' }];
        },
        async scrape(_token: string, url: string) {
          if (overlay.refuse) throw refusal();
          overlay.scraped.push(url);
          return { url, title: 'AV reputation', markdown: 'First 3 marks: 150 rep. Every further 3 marks: 100 rep.' };
        },
        refused: (e: unknown) => e instanceof ProviderError && e.status === 403,
      },
    },
  };
});

const modules = import.meta.glob('./**/*.ts');
const ENC = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const Q = 'What’s the reputation for an Alterac Valley mark in WoW Forever?';
const PAGE = 'https://polestar.guide/guides/reputation/alterac-valley';
const ANSWER = `150 for the first 3 marks, then 100 per 3 ([polestar.guide](${PAGE})).`;
const CALLING = `<web_search>WoW Forever Alterac Valley reputation</web_search>\n<web_fetch>${PAGE}</web_fetch>`;

let firecrawlCalls: { url: string; auth: string | null }[] = [];

beforeEach(() => {
  overlay.replies = [];
  overlay.prompts = [];
  overlay.searched = [];
  overlay.scraped = [];
  overlay.refuse = false;
  firecrawlCalls = [];
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', ENC);
  vi.stubEnv('FIRECRAWL_API_KEY', '');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    firecrawlCalls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/team/credit-usage')) return json({ success: true, data: { remainingCredits: 500 } });
    if (url.endsWith('/search')) return json({ success: true, data: { web: [{ url: PAGE, title: 'AV', description: 'From the key.' }] } });
    return json({}, 404);
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup(opts: { signedIn?: boolean } = {}) {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  await t.run(async (ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken: await sealedBefore('agent-token'), createdAt: 1, ...(opts.signedIn === false ? { signedOut: true } : {}) }));
  return t;
}

async function ask(t: ReturnType<typeof convexTest>) {
  vi.useFakeTimers();
  const sent = await t.mutation(api.plainChats.send, { today: '2026-11-30', timezone: 'America/New_York', text: Q });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  return (await t.query(api.agent.messages, { chatId: sent.chatId })).at(-1)!;
}

const refusedAt = (t: Awaited<ReturnType<typeof setup>>) => t.run(async (ctx) => (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', 'chatWebWorkspace')).unique())?.value ?? null);

describe('web search provided by the workspace', () => {
  it('searches and reads on the agent connection’s token with no key, and Settings shows it as provided', async () => {
    const t = await setup();
    expect(await t.query(api.webSearch.status, {})).toEqual({ firecrawl: null, env: false, workspace: 'on', enabled: true, on: true });
    overlay.replies = [CALLING, ANSWER];
    const reply = await ask(t);
    expect(overlay.searched).toEqual([{ token: 'agent-token', query: 'WoW Forever Alterac Valley reputation', limit: WEB_LIMITS.results }]);
    expect(overlay.scraped).toEqual([PAGE]);
    expect(overlay.prompts[0]).toContain('You can search the web with web_search');
    expect(firecrawlCalls).toEqual([]);
    expect(reply).toMatchObject({ status: 'done', text: ANSWER, steps: ['Searched the web for “WoW Forever Alterac Valley reputation”', 'Read polestar.guide/guides/reputation/alterac-valley'], sources: [{ kind: 'url', id: PAGE, label: 'polestar.guide' }] });
  });

  it('uses your own Firecrawl key when one is added, and the deployment’s before the workspace', async () => {
    const t = await setup();
    await t.action(api.webSearch.connect, { apiKey: 'fc-own' });
    overlay.replies = ['<web_search>av marks</web_search>', ANSWER];
    await ask(t);
    expect(overlay.searched).toEqual([]);
    expect(firecrawlCalls.filter((c) => c.url.endsWith('/search')).map((c) => c.auth)).toEqual(['Bearer fc-own']);

    await t.mutation(api.webSearch.disconnect, {});
    vi.stubEnv('FIRECRAWL_API_KEY', 'fc-env');
    firecrawlCalls = [];
    overlay.replies = ['<web_search>av marks</web_search>', ANSWER];
    await ask(t);
    expect(overlay.searched).toEqual([]);
    expect(firecrawlCalls.filter((c) => c.url.endsWith('/search')).map((c) => c.auth)).toEqual(['Bearer fc-env']);
  });

  it('until the workspace serves it: says so once, then chats can’t search and say why, and it tries again after an hour', async () => {
    const t = await setup();
    overlay.refuse = true;
    overlay.replies = [CALLING, 'Maybe out of date.'];
    const first = await ask(t);
    expect(first).toMatchObject({ status: 'done', text: 'Maybe out of date.', steps: ['Searched the web for “WoW Forever Alterac Valley reputation”', 'Web search isn’t available yet'] });
    expect(first.sources).toBeUndefined();
    expect(await t.query(api.webSearch.status, {})).toMatchObject({ workspace: 'unavailable', enabled: true, on: false });

    overlay.replies = ['Still out of date.'];
    await ask(t);
    expect(overlay.prompts.at(-1)).toContain("You can't search the web in this chat.");
    expect(overlay.prompts.at(-1)).toContain('once web search is available in this workspace');
    expect(overlay.prompts.at(-1)).not.toContain('web_search');

    overlay.refuse = false;
    await t.run(async (ctx) => {
      const row = (await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', 'chatWebWorkspace')).unique())!;
      await ctx.db.patch(row._id, { value: String(Date.now() - 61 * 60_000) });
    });
    expect(await t.query(api.webSearch.status, {})).toMatchObject({ workspace: 'on', on: true });
    overlay.replies = [CALLING, ANSWER];
    expect(await ask(t)).toMatchObject({ text: ANSWER, sources: [{ id: PAGE }] });
    expect(await refusedAt(t)).toBeNull();
  });

  it('keeps a failed search that isn’t a refusal to that one search', async () => {
    const t = await setup();
    vi.spyOn(convexOverlay.web!, 'search').mockRejectedValueOnce(new ProviderError('Firecrawl answered 500', 500));
    overlay.replies = [CALLING, ANSWER];
    const reply = await ask(t);
    expect(reply.steps).toEqual(['Searched the web for “WoW Forever Alterac Valley reputation”', 'Read polestar.guide/guides/reputation/alterac-valley']);
    expect(await refusedAt(t)).toBeNull();
    expect(await t.query(api.webSearch.status, {})).toMatchObject({ workspace: 'on', on: true });
  });

  it('isn’t offered while the agent connection is signed out', async () => {
    const t = await setup({ signedIn: false });
    expect(await t.query(api.webSearch.status, {})).toEqual({ firecrawl: null, env: false, workspace: null, enabled: true, on: false });
  });
});
