/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { sealedBefore } from './sealed.fixture';
import { CLOSED_SETTLE, PULL_READS, PULL_RECHECK, pullDue, readPulls, UNREADABLE_RECHECK, type PullState } from './pulls';

const modules = import.meta.glob('./**/*.ts');

const iso = (m: number) => new Date(Date.UTC(2026, 10, 25, 15, m)).toISOString();
/** lumen/site on GitHub, as a Captain met it one afternoon: #601 merged; #623 and #624 squashed onto main by an API merge that 502'd, #623 then closed and #624 still open; #610 closed unmerged; #611 open; #612 not readable. */
const pulls: Record<number, object> = {
  601: { state: 'closed', merged: true, merged_at: iso(40), merge_commit_sha: '9f3c2a1d0e', created_at: iso(10), base: { ref: 'main' } },
  623: { state: 'closed', merged: false, merged_at: null, closed_at: iso(76), merge_commit_sha: null, created_at: iso(20), base: { ref: 'main' } },
  624: { state: 'open', merged: false, merged_at: null, merge_commit_sha: null, created_at: iso(22), base: { ref: 'main' } },
  610: { state: 'closed', merged: false, merged_at: null, closed_at: iso(50), created_at: iso(5), base: { ref: 'main' } },
  611: { state: 'open', merged: false, merged_at: null, created_at: iso(6), base: { ref: 'main' } },
};
const main = [
  { sha: '0692bc4aaaaaaa', commit: { message: 'Kepler: remove task counters everywhere (#627)', committer: { date: iso(75) } } },
  { sha: '1648c01bbbbbbb', commit: { message: 'Kepler: inbox images load through a signed, expiring link (#623)\n\nBody that mentions (#611)', committer: { date: iso(74) } } },
  { sha: '1d6c190ccccccc', commit: { message: 'Kepler: hide the pin on pinned rows until hover (#624)', committer: { date: iso(73) } } },
  { sha: '2c2bd7edddddd', commit: { message: 'Revert "Kepler: old thing (#611)" (#640)', committer: { date: iso(72) } } },
];

/** GitHub's API over `pulls` and `main`, plus Capy's for one Captain whose transcript holds `items`; returns the GitHub calls with the auth header each carried. */
function fake(items: object[] = [], down = new Set<number>()) {
  const github: { path: string; auth: string | null }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === 'api.github.com') {
      github.push({ path: url.pathname + url.search, auth: new Headers(init?.headers).get('authorization') });
      const pr = /^\/repos\/lumen\/site\/pulls\/(\d+)$/.exec(url.pathname);
      if (pr && down.has(Number(pr[1]))) return new Response('', { status: 502 });
      const body = pr ? pulls[Number(pr[1])] : url.pathname === '/repos/lumen/site/commits' ? main : undefined;
      return new Response(body ? JSON.stringify(body) : JSON.stringify({ message: 'Not Found' }), { status: body ? 200 : 404 });
    }
    const p = url.pathname.replace('/api/v1', '');
    const cap = { id: 'cap', name: 'Halcyon', authorId: 'u', status: 'waiting', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: iso(80) };
    const body = p === '/captains/cap' ? cap : p.endsWith('/digest') ? { markdown: '' } : p.endsWith('/crew') ? { items: [] } : p.endsWith('/messages') ? { items } : null;
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
  }));
  return github;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('reading pull requests from GitHub', () => {
  const now = Date.UTC(2026, 10, 25, 16, 30);
  const byKey = (rows: PullState[]) => Object.fromEntries(rows.map(({ key, checkedAt: _, ...r }) => [key, r]));

  it('reads merged, squashed on main while open or closed, closed unmerged, open, and unreadable', async () => {
    fake();
    expect(byKey(await readPulls('lumen/site', [601, 623, 624, 610, 611, 612], now))).toEqual({
      'lumen/site#601': { state: 'merged', base: 'main', commit: '9f3c2a1', at: Date.parse(iso(40)) },
      'lumen/site#623': { state: 'landed', base: 'main', commit: '1648c01', at: Date.parse(iso(74)) },
      'lumen/site#624': { state: 'landed', base: 'main', commit: '1d6c190', at: Date.parse(iso(73)) },
      'lumen/site#610': { state: 'closed', base: 'main', at: Date.parse(iso(50)) },
      'lumen/site#611': { state: 'open', base: 'main' },
      'lumen/site#612': { state: 'unreadable' },
    });
  });

  it('only counts a squash by the number its first line ends with, so a revert or a body mention is not a landing', async () => {
    fake();
    expect((await readPulls('lumen/site', [611], now))[0]!.state).toBe('open');
  });

  it('lists the base branch once per repository, from the oldest pull request it asks about, and never for merged ones', async () => {
    const github = fake();
    await readPulls('lumen/site', [601], now);
    expect(github.map((g) => g.path)).toEqual(['/repos/lumen/site/pulls/601']);
    github.length = 0;
    await readPulls('lumen/site', [623, 624, 610], now);
    expect(github.filter((g) => g.path.startsWith('/repos/lumen/site/commits')).map((g) => g.path)).toEqual([`/repos/lumen/site/commits?sha=main&since=${iso(5)}&per_page=100&page=1`]);
  });

  it('leaves out a pull request GitHub could not answer about, so the next read asks again', async () => {
    fake([], new Set([624]));
    expect((await readPulls('lumen/site', [623, 624], now)).map((p) => p.key)).toEqual(['lumen/site#623']);
  });

  it('sends GITHUB_TOKEN when the deployment has one, and reads public repositories without it', async () => {
    let github = fake();
    await readPulls('lumen/site', [601], now);
    expect(github[0]!.auth).toBeNull();
    vi.stubEnv('GITHUB_TOKEN', 'ghp_test');
    github = fake();
    await readPulls('lumen/site', [601], now);
    expect(github[0]!.auth).toBe('Bearer ghp_test');
  });

  it('asks again only when a check is due: never once landed, and a closed one only in the hour after it closed', () => {
    const t = 1_000_000_000;
    expect(pullDue(undefined, t)).toBe(true);
    expect(pullDue({ key: 'k', state: 'merged', checkedAt: 0 }, t)).toBe(false);
    expect(pullDue({ key: 'k', state: 'landed', checkedAt: 0 }, t)).toBe(false);
    expect([pullDue({ key: 'k', state: 'open', checkedAt: t - PULL_RECHECK + 1 }, t), pullDue({ key: 'k', state: 'open', checkedAt: t - PULL_RECHECK }, t)]).toEqual([false, true]);
    expect([pullDue({ key: 'k', state: 'unreadable', checkedAt: t - PULL_RECHECK }, t), pullDue({ key: 'k', state: 'unreadable', checkedAt: t - UNREADABLE_RECHECK }, t)]).toEqual([false, true]);
    expect(pullDue({ key: 'k', state: 'closed', at: t - PULL_RECHECK * 2, checkedAt: t - PULL_RECHECK }, t)).toBe(true);
    expect(pullDue({ key: 'k', state: 'closed', at: t - CLOSED_SETTLE * 2, checkedAt: t - CLOSED_SETTLE }, t)).toBe(false);
  });
});

describe('a Captain chat shows where each ship card’s pull request stands', () => {
  const card = (n: number) => `<!-- kepler:ship {"repo":"lumen/site","number":${n},"title":"PR ${n}","sha":"abcdef1"} -->`;
  const items = [
    { id: '01M89J00000000000000000001', source: 'assistant', text: `Ship or hold?\n${[601, 623, 624, 610, 611].map(card).join('\n')}`, createdAt: iso(60) },
    { id: '01M89J00000000000000000002', source: 'user', text: 'ship it on lumen/site#601', authorName: 'Mara Quinn', sender: null, createdAt: iso(61) },
  ];

  async function capyTest() {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 }));
    return t;
  }

  it('attaches the landing to each card, stores it, and asks GitHub again only about what is due', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 25, 16, 30));
    const t = await capyTest(), github = fake(items);
    const view = await t.action(api.capy.view, { id: 'cap' });
    const ships = view.messages.find((m) => m.ships)!.ships!;
    expect(ships.map((s) => [s.number, s.state, s.pull?.state ?? null, s.pull?.commit ?? null])).toEqual([
      [601, 'approved', 'merged', '9f3c2a1'],
      [623, 'open', 'landed', '1648c01'],
      [624, 'open', 'landed', '1d6c190'],
      [610, 'open', 'closed', null],
      [611, 'open', null, null],
    ]);
    expect(await t.run((ctx) => ctx.db.query('pullStates').collect())).toHaveLength(5);
    github.length = 0;
    await t.action(api.capy.view, { id: 'cap' });
    expect(github).toEqual([]);
    vi.setSystemTime(Date.UTC(2026, 10, 25, 16, 30) + PULL_RECHECK);
    await t.action(api.capy.view, { id: 'cap' });
    expect(github.map((g) => g.path).filter((p) => p.includes('/pulls/'))).toEqual(['/repos/lumen/site/pulls/611', '/repos/lumen/site/pulls/610']);
  });

  it('reads at most PULL_READS pull requests a chat read, newest cards first, and the rest on the next read', async () => {
    const many = Array.from({ length: PULL_READS + 3 }, (_, i) => 700 + i);
    const t = await capyTest(), github = fake([{ id: '01M89J00000000000000000003', source: 'assistant', text: many.map(card).join('\n'), createdAt: iso(60) }]);
    await t.action(api.capy.view, { id: 'cap' });
    const read = () => github.filter((g) => g.path.includes('/pulls/')).map((g) => Number(g.path.split('/').pop()));
    expect(read()).toEqual(many.slice(-PULL_READS).reverse());
    github.length = 0;
    await t.action(api.capy.view, { id: 'cap' });
    expect(read()).toEqual(many.slice(0, 3).reverse());
  });

  it('makes no GitHub call for a chat without ship cards', async () => {
    const t = await capyTest(), github = fake([{ id: '01M89J00000000000000000004', source: 'assistant', text: 'All quiet.', createdAt: iso(60) }]);
    await t.action(api.capy.view, { id: 'cap' });
    expect(github).toEqual([]);
  });
});
