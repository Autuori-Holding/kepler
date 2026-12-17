/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';
import { sealedBefore } from './sealed.fixture';
import { closeComment, decide, GRACE, PER_RUN, type Candidate, type ThreadNow } from './reconcile';
import { flightGroups } from '../src/shared/inFlight';

const modules = import.meta.glob('./**/*.ts');
const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.parse('2026-11-20T12:00:00Z');

describe('decide', () => {
  const idle: ThreadNow = { id: 't_idle', status: 'idle', archived: false, needsYou: false, queued: false };
  const gone: ThreadNow = { id: 't_gone', status: 'idle', archived: true, needsYou: false, queued: false };
  const merged = [{ repo: 'acme/app', number: 12, state: 'merged' }];
  const base: Candidate = { code: 'ORB-1', state: 'In progress', at: NOW - DAY, prs: merged, threads: [idle], openSubIssues: 0 };
  const why = (c: Partial<Candidate>, h = { closedBefore: false } as { lastAt?: number; closedBefore: boolean }) => {
    const d = decide({ ...base, ...c }, NOW, h);
    return d.close ? `close ${d.to}: ${d.reason}` : d.why;
  };

  it('closes an issue whose pull request merged and whose threads are at rest, as Done', () => {
    expect(why({})).toBe('close done: acme/app#12 merged');
    expect(why({ state: 'Waiting' })).toBe('close done: acme/app#12 merged');
  });

  it('closes an issue whose threads are all archived: Done with no pull request, Canceled when its pull requests closed unmerged', () => {
    expect(why({ prs: [], threads: [gone] })).toBe('close done: every thread on it is archived');
    expect(why({ prs: [{ repo: 'acme/app', number: 3, state: 'closed' }], threads: [gone] })).toBe('close canceled: acme/app#3 closed without merging and every thread on it is archived');
  });

  it('never touches Needs you, an open or draft pull request, or a thread that works, waits, is queued or asks', () => {
    expect(why({ state: ' needs you ' })).toBe('it is Needs you, which waits on you');
    expect(why({ prs: [...merged, { repo: 'acme/app', number: 13, state: 'draft' }] })).toBe('a pull request on it is still open');
    expect(why({ threads: [idle, { ...idle, id: 't_w', status: 'working' }] })).toBe('a thread on it is working');
    expect(why({ threads: [{ ...idle, status: 'waiting' }] })).toBe('a thread on it is waiting');
    expect(why({ threads: [{ ...idle, queued: true }] })).toBe('a thread on it is queued');
    expect(why({ threads: [{ ...idle, needsYou: true }] })).toBe('a thread on it is waiting on an answer');
  });

  it('leaves an issue it can’t fully read, one with open sub-issues, one changed within the grace period, and one with nothing finished', () => {
    expect(why({ threads: null })).toBe('not every thread on it could be read');
    expect(why({ openSubIssues: 2 })).toBe('it has open sub-issues');
    expect(why({ at: NOW - GRACE + 1 })).toBe('it changed in the last 6 hours');
    expect(why({ prs: [] })).toBe('nothing in Capy says it is finished');
    expect(why({ prs: [{ repo: 'acme/app', number: 3, state: 'closed' }] })).toBe('nothing in Capy says it is finished');
  });

  it('decides on an issue once a day, and never closes again one people reopened after it closed it', () => {
    expect(why({}, { lastAt: NOW - DAY + 1, closedBefore: false })).toBe('the check already decided on it today');
    expect(why({}, { lastAt: NOW - DAY - 1, closedBefore: false })).toBe('close done: acme/app#12 merged');
    expect(why({}, { lastAt: NOW - 3 * DAY, closedBefore: true })).toBe('it was reopened after this check closed it, so people decide');
  });

  it('says in its comment that it closed the issue automatically, and why', () => {
    expect(closeComment('acme/app#12 merged', 'Done')).toBe("Closed as Done by Kepler's automatic In flight check: acme/app#12 merged, and no thread on it is working, waiting or asking. Reopen it if work remains.");
  });
});

const STATES = [['st_needs', 'Needs you', 'open'], ['st_prog', 'In progress', 'open'], ['st_wait', 'Waiting', 'open'], ['st_rev', 'In review', 'open'], ['st_done', 'Done', 'closed'], ['st_cancel', 'Canceled', 'closed']].map(([id, name, type]) => ({ id, name, type, isDefault: id === 'st_done' }));
const crewThread = (id: string, status: string, archived = false) => ({ id, title: `${id} title`, status, archived, needsYou: false, lastActivityAt: '2026-11-20T11:59:00Z', queuedAt: null });
type Fixture = { code: string; state: string; updatedAt?: string; who: [string, string][]; prs: string[] };

/** A fake Capy with one Captain whose crew holds an idle, an archived, a working and a waiting thread, and the issues each guard needs. */
function fakeCapy() {
  const crew = [crewThread('th_idle', 'idle'), crewThread('th_arch', 'idle', true), crewThread('th_work', 'working'), crewThread('th_wait', 'waiting')];
  const fixtures: Fixture[] = [
    { code: 'ORB-1', state: 'In review', who: [['thread', 'th_idle']], prs: ['merged'] },
    { code: 'ORB-2', state: 'In progress', who: [['thread', 'cap1'], ['thread', 'th_arch']], prs: [] },
    { code: 'ORB-3', state: 'Waiting', who: [['thread', 'th_idle']], prs: ['merged'] },
    { code: 'ORB-4', state: 'Needs you', who: [['thread', 'th_idle']], prs: ['merged'] },
    { code: 'ORB-5', state: 'In review', who: [['thread', 'th_idle']], prs: ['open'] },
    { code: 'ORB-6', state: 'In progress', who: [['thread', 'th_work']], prs: ['merged'] },
    { code: 'ORB-7', state: 'In progress', who: [['thread', 'cap1'], ['thread', 'th_arch']], prs: ['closed'] },
    { code: 'ORB-8', state: 'In progress', updatedAt: '2026-11-20T11:00:00Z', who: [['thread', 'th_idle']], prs: ['merged'] },
    { code: 'ORB-9', state: 'In progress', who: [['thread', 'th_wait']], prs: ['merged'] },
    { code: 'LUM-1', state: 'Waiting', who: [['user', 'u_mara']], prs: ['merged'] },
  ];
  const issue = (f: Fixture) => {
    const st = STATES.find((s) => s.name === f.state)!;
    return { id: f.code.toLowerCase(), code: f.code, title: `${f.code} title`, state: { id: st.id, name: st.name, type: st.type }, updatedAt: f.updatedAt ?? '2026-11-18T12:00:00Z', assignees: f.who.map(([kind, id]) => ({ kind, id, code: null })), subIssueCount: 0, closedSubIssueCount: 0, parentId: null };
  };
  const writes: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const p = url.pathname.replace('/api/v1', ''), method = init?.method ?? 'GET';
    const one = /^\/issues\/([A-Z]+-\d+)(\/comments)?$/.exec(p);
    const f = one ? fixtures.find((x) => x.code === one[1]) : undefined;
    if (method !== 'GET') writes.push(`${method} ${p} ${String(init?.body)}`);
    if (f && method === 'PATCH') f.state = STATES.find((s) => s.id === JSON.parse(String(init!.body)).stateId)!.name;
    const who = url.searchParams.getAll('assignee'), open = fixtures.filter((x) => STATES.find((s) => s.name === x.state)!.type === 'open');
    const body = p === '/captains' ? { items: [{ id: 'cap1', name: 'Halcyon', authorId: 'u', status: 'waiting', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 4, hasUnreads: false, lastActivityAt: '2026-11-20T11:00:00Z' }] }
      : p === '/captains/cap1/crew' ? { items: crew }
      : p === '/issues' && who.includes('me') ? { items: open.filter((x) => x.who.some(([k]) => k === 'user')).map(issue), cursor: null }
      : p === '/issues' ? { items: open.filter((x) => x.who.some(([, id]) => who.includes(id))).map(issue), cursor: null }
      : p === '/issue-states' ? { items: STATES }
      : p === '/users' ? { items: [{ id: 'u_mara', email: 'mara@example.com', firstName: 'Mara', lastName: 'Quinn' }] }
      : f && one![2] ? { id: 'cm1', body: 'x' }
      : f ? { ...issue(f), description: '', pullRequests: f.prs.map((state, n) => ({ repoFullName: 'acme/app', number: 100 + n, state })), threads: [{ id: 'cap1', code: 'ORB-0' }], subIssues: [] }
      : p.endsWith('/messages') ? { items: [] }
      : null;
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
  }));
  return { fixtures, writes };
}

async function capyTest() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 }));
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const logged = async (t: Awaited<ReturnType<typeof capyTest>>) => (await t.query(internal.reconcile.log, {})).map((r) => [r.code, r.to, r.mode, r.outcome]).sort((a, b) => a[0]!.localeCompare(b[0]!));

describe('the In flight check', () => {
  it('runs dry by default: logs what it would close, writes nothing to Capy, and once a day per issue', async () => {
    const t = await capyTest();
    const { writes } = fakeCapy();
    const run = await t.action(internal.reconcile.check, {});
    expect(run?.mode).toBe('dry');
    expect(writes).toEqual([]);
    expect(await logged(t)).toEqual([['LUM-1', 'Done', 'dry', 'would close'], ['ORB-1', 'Done', 'dry', 'would close'], ['ORB-2', 'Done', 'dry', 'would close'], ['ORB-3', 'Done', 'dry', 'would close'], ['ORB-7', 'Canceled', 'dry', 'would close']]);
    vi.setSystemTime(NOW + 10 * 60_000);
    await t.action(internal.reconcile.check, {});
    expect((await logged(t)).length).toBe(5);
    expect(writes).toEqual([]);
  });

  it('gives both apps what Capy says, so the panel drops landed work before anything is closed', async () => {
    const t = await capyTest();
    fakeCapy();
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.setSystemTime(NOW);
    await t.action(internal.reconcile.check, {});
    const crew = await t.query(api.capy.crewIssues, {});
    expect(crew.filter((i) => ['ORB-1', 'ORB-5', 'ORB-7'].includes(i.code)).map((i) => [i.code, i.pr, i.prOpen, i.rest ?? false, i.ended ?? false]).sort()).toEqual([['ORB-1', 'merged', false, true, false], ['ORB-5', 'open', true, true, false], ['ORB-7', 'closed', false, true, true]]);
    const mine = await t.query(api.capy.issues, {});
    expect(mine.map((i) => [i.code, i.pr])).toEqual([['LUM-1', 'merged']]);
    expect(await t.query(api.agents.workItems, {})).toEqual(mine);
    const rows = flightGroups(await t.query(api.capy.captains, {}), await t.query(api.capy.flight, {}), [], NOW, mine, 'Mara', crew).map((g) => [g.name, g.rows.map((r) => r.issue?.code ?? r.key).sort()]);
    expect(rows).toEqual([['Halcyon', ['ORB-5', 'ORB-6']]]);
  });

  it('when on, closes PER_RUN finished issues a run with a comment saying why, never the guarded ones, and leaves one people reopened, while one past its grace period closes', async () => {
    vi.stubEnv('KEPLER_RECONCILE', 'on');
    const t = await capyTest();
    const { fixtures, writes } = fakeCapy();
    await t.action(internal.reconcile.check, {});
    const closed = writes.filter((w) => w.startsWith('PATCH'));
    expect(closed.length).toBe(PER_RUN);
    expect(writes.filter((w) => w.startsWith('POST')).length).toBe(PER_RUN);
    expect(writes[0]).toMatch(/^PATCH \/issues\/[A-Z]+-\d+ {"stateId":"st_(done|cancel)"}$/);
    expect(writes[1]).toContain("by Kepler's automatic In flight check");
    vi.setSystemTime(NOW + 10 * 60_000);
    await t.action(internal.reconcile.check, {});
    expect(await logged(t)).toEqual([['LUM-1', 'Done', 'on', 'closed'], ['ORB-1', 'Done', 'on', 'closed'], ['ORB-2', 'Done', 'on', 'closed'], ['ORB-3', 'Done', 'on', 'closed'], ['ORB-7', 'Canceled', 'on', 'closed']]);
    expect(fixtures.filter((f) => ['Done', 'Canceled'].includes(f.state)).map((f) => f.code).sort()).toEqual(['LUM-1', 'ORB-1', 'ORB-2', 'ORB-3', 'ORB-7']);
    expect(writes.some((w) => /ORB-[45689]\b/.test(w))).toBe(false);

    fixtures.find((f) => f.code === 'ORB-3')!.state = 'Waiting';
    fixtures.find((f) => f.code === 'ORB-3')!.updatedAt = '2026-11-20T12:30:00Z';
    vi.setSystemTime(NOW + 2 * DAY);
    writes.length = 0;
    await t.action(internal.reconcile.check, {});
    expect(writes.filter((w) => w.startsWith('PATCH'))).toEqual(['PATCH /issues/ORB-8 {"stateId":"st_done"}']);
    expect((await t.query(internal.reconcile.log, {})).filter((r) => r.code === 'ORB-3').length).toBe(1);
  });

  it('only reads for the panel when off', async () => {
    vi.stubEnv('KEPLER_RECONCILE', 'off');
    const t = await capyTest();
    const { writes } = fakeCapy();
    expect((await t.action(internal.reconcile.check, {}))?.read).toBe(10);
    expect(writes).toEqual([]);
    expect(await logged(t)).toEqual([]);
    expect((await t.run((ctx) => ctx.db.query('issueTruth').collect())).length).toBe(10);
  });
});
