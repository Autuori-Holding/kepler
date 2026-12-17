/// <reference types="vite/client" />
// The needs-you counter after an ask is answered: the user saw "1" on a Captain after shipping its crew thread's PR
// through another Captain that relays for them, after the crew thread reported it merged and was archived, and after
// opening the chat. The world here replays that case against a fake Capy.
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { captainLine, captainNeed } from '../src/shared/captains';
import { sealedBefore } from './sealed.fixture';

const modules = import.meta.glob('./**/*.ts');
const at = (s: string) => `2026-11-18T18:${s}Z`;
const ship = '<!-- kepler:ship {"repo":"lumen/studio","number":2401,"title":"Tabs reach every slot","sha":"677b9f9"} -->';
const shipAsk = { key: 'conversation', kind: 'conversation', text: 'Ship or hold #2401', causeKey: null };

async function capyTest() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 }));
  return t;
}

type Row = { id: string; source: string; tool?: string; text: string; createdAt: string; sender?: { id: string; relation: string } };
type Thread = { id: string; title: string; status: string; archived: boolean; needsYou: boolean; mentionCount: number; ask: object | null; lastActivityAt: string };
/** What Capy says right now: Bramble (cap) and its transcript, its crew and theirs. */
type World = { cap: Record<string, unknown>; items: Row[]; crew?: Thread[]; crewItems?: Record<string, Row[]> };

/** Capy's API over `world()`, read fresh on every call; returns each call as "METHOD path". */
function capy(world: () => World) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const p = url.pathname.replace('/api/v1', ''), method = init?.method ?? 'GET', w = world(), crew = w.crew ?? [];
    calls.push(`${method} ${p}`);
    const cap = { id: 'cap', name: 'Bramble', authorId: 'u', status: 'waiting', archived: false, member: true, needsYou: false, ask: null, crewNeedsYou: crew.filter((t) => t.needsYou).length, crewCount: crew.length, hasUnreads: false, lastActivityAt: at('30:00'), ...w.cap };
    const thread = crew.find((t) => p.startsWith(`/threads/${t.id}`));
    const body = method === 'PUT' ? cap
      : p === '/captains' ? { items: [cap] }
      : p === '/captains/cap' || p === '/threads/cap' ? cap
      : p === '/captains/cap/crew' ? { items: crew.filter((t) => !t.archived) }
      : p === '/captains/cap/digest' ? { markdown: '' }
      : p === '/threads/cap/messages' ? { items: w.items }
      : p === '/threads/major' ? { id: 'major', title: 'Juniper' }
      : thread && p.endsWith('/messages') ? { items: w.crewItems?.[thread.id] ?? [] }
      : thread ?? null;
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
  }));
  return calls;
}

const counts = async (t: Awaited<ReturnType<typeof capyTest>>) => (await t.query(api.attention.counts, {})).captains;
const kepler = async (t: Awaited<ReturnType<typeof capyTest>>) => (await t.query(api.agents.captains, {})).find((c) => c.id === 'cap')!;

/** the tabs thread at 18:29:23: green, carded to the Captain for Mara's ship word. */
const asked: Row[] = [
  { id: 'toolu_report', source: 'tool', tool: 'execute', text: '', createdAt: at('29:11') },
  { id: '01M7QYQ0000000000000000002', source: 'assistant', text: `#2401 is green at 677b9f9. Ship or hold?\n\n${ship}`, createdAt: at('29:23') },
];
/** The Captain's FYI that landed just before the ask, and the tabs thread's answer to it (18:29:27). */
const fyi: Row[] = [
  { id: '01M7QYQ0000000000000000003', source: 'user', text: 'FYI: another thread is building split view.', sender: { id: 'cap', relation: 'captain' }, createdAt: at('29:18') },
];
/** 18:32:17: the merge wakes the tabs thread and it reports #2401 merged, a final with no card. */
const merged: Row[] = [
  { id: 'toolu_done', source: 'tool', tool: 'execute', text: '', createdAt: at('32:14') },
  { id: '01M7QYW0000000000000000002', source: 'assistant', text: '#2401 is merged and its issue is Done.', createdAt: at('32:17') },
];
/** Bramble only works through tool rows and agents' messages: it never writes to Mara itself. */
const captainBusy: Row[] = [
  { id: '01M7QYQ0000000000000000001', source: 'user', text: 'Bug from Mara about tabs.', sender: { id: 'major', relation: 'peer' }, createdAt: at('16:00') },
  { id: 'toolu_brief', source: 'tool', tool: 'execute', text: '', createdAt: at('16:05') },
  { id: 'toolu_rest', source: 'tool', tool: 'end_turn', text: 'the tabs thread owns the tab bug.', createdAt: at('16:10') },
];
/** 18:32:06: Juniper relays "ship it on lumen/studio#2401"; the Captain acts and closes with end_turn + close_ask. */
const relay: Row[] = [
  { id: '01M7QYW0000000000000000001', source: 'user', text: 'Mara said "ship it on lumen/studio#2401". This answers your ask.', sender: { id: 'major', relation: 'peer' }, createdAt: at('32:06') },
  { id: 'toolu_merge', source: 'tool', tool: 'execute', text: '', createdAt: at('32:31') },
  { id: 'toolu_close', source: 'tool', tool: 'end_turn', text: 'The ship ask is answered.', createdAt: at('32:40') },
];
const tabs = (o: Partial<Thread> = {}): Thread => ({ id: 'tabs', title: 'Tabs: drag to any position', status: 'idle', archived: false, needsYou: true, mentionCount: 1, ask: shipAsk, lastActivityAt: at('29:27'), ...o });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the needs-you counter clears once the ask is answered', () => {
  it('answered directly: Mara replies to the Captain and Capy drops the ask', async () => {
    const t = await capyTest();
    const ask: Row = { id: '01M7R00000000000000000000A', source: 'assistant', text: 'Merge #2402 or hold?', createdAt: at('40:00') };
    let w: World = { cap: { needsYou: true, ask: shipAsk, status: 'idle', lastActivityAt: at('40:00') }, items: [...captainBusy, ask] };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(1);
    w = { cap: { needsYou: false, status: 'idle', lastActivityAt: at('41:00') }, items: [...captainBusy, ask, { id: '01M7R00000000000000000000B', source: 'user', text: 'Merge it', createdAt: at('40:30') }] };
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(0);
    expect(await t.run((ctx) => ctx.db.query('askStates').collect())).toEqual([]);
  });

  it('answered via relay: an ask that came up from the crew counts out once Juniper relayed the answer and the Captain acted', async () => {
    const t = await capyTest();
    let w: World = { cap: { needsYou: true, ask: shipAsk, lastActivityAt: at('30:00') }, items: captainBusy, crew: [tabs({ mentionCount: 0 })], crewItems: { tabs: [...asked, ...fyi] } };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(1);
    w = { ...w, cap: { ...w.cap, lastActivityAt: at('32:40') }, items: [...captainBusy, ...relay] };
    await t.action(api.capy.list, {});
    const c = await kepler(t);
    expect(c).toMatchObject({ needsYou: true, answered: 'relayed', answeredVia: 'Juniper' });
    expect(captainLine(c)).toBe('Answered through Juniper');
    expect(await counts(t)).toBe(0);
  });

  it('answered via close_ask: the Captain and a crew thread close their asks, which posts no message', async () => {
    const t = await capyTest();
    let w: World = { cap: { needsYou: true, ask: shipAsk }, items: captainBusy, crew: [tabs()], crewItems: { tabs: asked } };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(captainNeed(await kepler(t))).toBe(2);
    w = { cap: { needsYou: false, lastActivityAt: at('32:40') }, items: [...captainBusy, ...relay], crew: [tabs({ needsYou: false, ask: null, lastActivityAt: at('50:18') })], crewItems: { tabs: [...asked, { id: 'toolu_closed', source: 'tool', tool: 'end_turn', text: 'Closing the answered ask.', createdAt: at('50:18') }] } };
    await t.action(api.capy.list, {});
    expect(captainNeed(await kepler(t))).toBe(0);
    expect(await counts(t)).toBe(0);
    expect(await t.run((ctx) => ctx.db.query('askStates').collect())).toEqual([]);
  });

  it('answered via a later final: a crew report after the ask takes it off, and a new card brings it back', async () => {
    const t = await capyTest();
    let w: World = { cap: { needsYou: true, ask: shipAsk }, items: captainBusy, crew: [tabs()], crewItems: { tabs: asked } };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(captainNeed(await kepler(t))).toBe(2);
    w = { ...w, crew: [tabs({ lastActivityAt: at('32:17') })], crewItems: { tabs: [...asked, ...merged] } };
    await t.action(api.capy.list, {});
    let c = await kepler(t);
    expect(c).toMatchObject({ crewNeedsYou: 0, answered: 'closed' });
    expect(captainLine(c)).toBe('Answered in its crew');
    expect(await counts(t)).toBe(0);
    const again: Row = { id: '01M7R10000000000000000000C', source: 'assistant', text: `Pushed a fix, new sha. Ship or hold?\n\n${ship.replace('677b9f9', 'abc1234')}`, createdAt: at('55:00') };
    w = { ...w, crew: [tabs({ lastActivityAt: at('55:00') })], crewItems: { tabs: [...asked, ...merged, again] } };
    await t.action(api.capy.list, {});
    c = await kepler(t);
    expect(c.crewNeedsYou).toBe(1);
    expect(c.answered).toBeUndefined();
    expect(await counts(t)).toBe(1);
  });

  it('answered via archive: an archived crew thread stops counting, whether Capy still lists it or not', async () => {
    for (const listed of [true, false]) {
      const t = await capyTest();
      let w: World = { cap: { needsYou: true, ask: shipAsk }, items: captainBusy, crew: [tabs()], crewItems: { tabs: asked } };
      capy(() => w);
      await t.action(api.capy.list, {});
      expect(await counts(t)).toBe(1);
      w = { ...w, crew: listed ? [tabs({ archived: true, status: 'archived', lastActivityAt: at('32:44') })] : [] };
      await t.action(api.capy.list, {});
      expect(captainNeed(await kepler(t))).toBe(0);
      expect(await counts(t)).toBe(0);
    }
  });

  it('keeps counting an open ask: the FYI that landed before it is no relay, and a Captain ask no crew thread explains stays', async () => {
    const t = await capyTest();
    const w: World = { cap: { needsYou: true, ask: shipAsk }, items: captainBusy, crew: [tabs({ mentionCount: 0 })], crewItems: { tabs: [...asked, ...fyi] } };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(1);
    const lone = await capyTest();
    capy(() => ({ cap: { needsYou: true, ask: shipAsk }, items: captainBusy, crew: [] }));
    await lone.action(api.capy.list, {});
    expect(await counts(lone)).toBe(1);
  });

  it('replays the tabs thread: the count drops on the relay, the final and the archive, without opening the chat', async () => {
    const t = await capyTest();
    let w: World = { cap: { needsYou: true, ask: shipAsk, lastActivityAt: at('30:00') }, items: captainBusy, crew: [tabs({ mentionCount: 0 })], crewItems: { tabs: [...asked, ...fyi] } };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(1);
    w = { ...w, cap: { ...w.cap, lastActivityAt: at('32:40') }, items: [...captainBusy, ...relay], crew: [tabs({ mentionCount: 0, lastActivityAt: at('32:17') })], crewItems: { tabs: [...asked, ...fyi, ...merged] } };
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(0);
    w = { ...w, crew: [] };
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(0);
  });
});

describe('opening the chat', () => {
  it('marks it read and takes its open asks off every counter, keeps them in the chat, and a new ask counts again', async () => {
    const t = await capyTest();
    const ask: Row = { id: '01M7R00000000000000000000A', source: 'assistant', text: `Ship or hold?\n\n${ship}`, createdAt: at('40:00') };
    let w: World = { cap: { needsYou: true, ask: shipAsk, hasUnreads: true, lastActivityAt: at('40:00') }, items: [...captainBusy, ask], crew: [tabs()], crewItems: { tabs: asked } };
    const calls = capy(() => w);
    await t.action(api.capy.list, {});
    expect(captainNeed(await kepler(t))).toBe(2);
    expect(await t.query(api.attention.counts, {})).toMatchObject({ captains: 1, agents: 1, badge: 1 });
    await t.action(api.capy.read, { id: 'cap' });
    expect(calls).toContain('PUT /threads/cap/read');
    const c = await kepler(t);
    expect(c).toMatchObject({ unread: false, needsYou: true, seen: true, crewNeedsYou: 0 });
    expect(captainLine(c)).toBe('Needs you');
    expect(await t.query(api.attention.counts, {})).toMatchObject({ captains: 0, agents: 0, badge: 0 });
    const view = await t.action(api.capy.view, { id: 'cap' });
    expect(view.crew.map((x) => x.id)).toEqual(['tabs']);
    expect(view.captain.crewNeedsYou).toBe(0);
    expect(view.messages.at(-1)?.ships?.[0]).toMatchObject({ number: 2401, state: 'open' });
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(0);
    const next: Row = { id: '01M7R20000000000000000000D', source: 'assistant', text: 'New question: keep the old tab strip behind a flag?', createdAt: at('45:00') };
    w = { ...w, cap: { ...w.cap, ask: { ...shipAsk, text: 'Keep the old strip?' }, lastActivityAt: at('45:00') }, items: [...captainBusy, ask, next] };
    await t.action(api.capy.list, {});
    const back = await kepler(t);
    expect(back.seen).toBeUndefined();
    expect(back.crewNeedsYou).toBe(0);
    expect(await counts(t)).toBe(1);
  });

  it('clears a stale count at once when the ask was answered elsewhere since the last poll', async () => {
    const t = await capyTest();
    let w: World = { cap: { needsYou: true, ask: shipAsk }, items: captainBusy, crew: [tabs()], crewItems: { tabs: asked } };
    capy(() => w);
    await t.action(api.capy.list, {});
    expect(await counts(t)).toBe(1);
    w = { cap: { needsYou: false, lastActivityAt: at('50:30') }, items: [...captainBusy, ...relay], crew: [] };
    await t.action(api.capy.read, { id: 'cap' });
    expect(await kepler(t)).toMatchObject({ needsYou: false, crewNeedsYou: 0 });
    expect(await counts(t)).toBe(0);
  });
});
