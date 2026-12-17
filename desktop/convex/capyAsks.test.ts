/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { captainLine } from '../src/shared/captains';
import { sealedBefore } from './sealed.fixture';

const modules = import.meta.glob('./**/*.ts');

/** A deployment with Capy connected in Settings → Agents, under the key the fake Capy here expects. */
async function capyTest() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 }));
  return t;
}
const at = (m: number) => `2026-11-12T13:${String(m).padStart(2, '0')}:00Z`;
const conversation = { key: 'conversation', kind: 'conversation', text: 'Ship engine#211?', causeKey: null };

type World = { cap: Record<string, unknown>; items: object[]; crew?: object[]; crewItems?: object[] };

/** Capy's API: Bramble (cap1), which may need you, beside Juniper (jam_major); returns every path Kepler asked for. */
function capy(world: World) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const p = url.pathname.replace('/api/v1', '');
    calls.push(p);
    const crew = world.crew ?? [];
    const cap1 = { id: 'cap1', name: 'Bramble', authorId: 'u', status: 'waiting', archived: false, member: true, needsYou: false, ask: null, crewNeedsYou: crew.length, crewCount: crew.length, hasUnreads: false, lastActivityAt: at(31), ...world.cap };
    const major = { id: 'jam_major', name: 'Juniper', authorId: 'u', status: 'idle', archived: false, member: true, needsYou: false, ask: null, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: at(40) };
    const body = p === '/captains' ? { items: [cap1, major] }
      : p === '/captains/cap1' || p === '/threads/cap1' ? cap1
      : p === '/captains/cap1/crew' ? { items: crew }
      : p === '/captains/cap1/digest' ? { markdown: '' }
      : p === '/threads/cap1/messages' ? { items: world.items }
      : p === '/threads/jam_crew' ? crew[0]
      : p === '/threads/jam_crew/messages' ? { items: world.crewItems ?? [] }
      : null;
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
  }));
  return calls;
}

/** Bramble asks for a ship word, Juniper relays the owner's answer, and the Captain ends its turn on a timer. */
const relayed = [
  { id: 'A1', source: 'assistant', text: 'engine#211 needs your ship word.', createdAt: at(25) },
  { id: 'P1', source: 'user', text: 'Mara said "ship it on lumen/engine#16811"; that ask is answered and closed.', sender: { id: 'jam_major', relation: 'peer' }, createdAt: at(28) },
  { id: 'toolu_x', source: 'tool', tool: 'execute', text: '', createdAt: at(31) },
];

const captain = async (t: ReturnType<typeof convexTest>) => (await t.query(api.capy.captains, {})).find((c) => c.id === 'cap1')!;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('a needs-you Kepler counts answered', () => {
  it('quiets a Captain whose ask an agent relayed once it finished a turn, and counts it out of the badge', async () => {
    const t = await capyTest();
    capy({ cap: { needsYou: true, ask: conversation }, items: relayed });
    await t.action(api.capy.list, {});
    const c = await captain(t);
    expect(c).toMatchObject({ needsYou: true, answered: 'relayed', answeredVia: 'Juniper' });
    expect(captainLine(c)).toBe('Answered through Juniper');
    expect(await t.query(api.attention.counts, {})).toMatchObject({ captains: 0 });
    const view = await t.action(api.capy.view, { id: 'cap1' });
    expect(view.ask).toBeNull();
    expect(view.captain).toMatchObject({ answered: 'relayed', answeredVia: 'Juniper' });
  });

  it('keeps Needs you while the Captain works, before it read the relay, or when the agent wrote before the ask', async () => {
    const t = await capyTest();
    capy({ cap: { needsYou: true, ask: conversation, status: 'working' }, items: relayed });
    await t.action(api.capy.list, {});
    expect((await captain(t)).answered).toBeUndefined();
    capy({ cap: { needsYou: true, ask: conversation, lastActivityAt: at(28) }, items: relayed.slice(0, 2) });
    await t.action(api.capy.list, {});
    expect((await captain(t)).answered).toBeUndefined();
    capy({ cap: { needsYou: true, ask: conversation, lastActivityAt: at(33) }, items: [relayed[1], relayed[2], { id: 'A2', source: 'assistant', text: 'Ship it?', createdAt: at(33) }] });
    await t.action(api.capy.list, {});
    const c = await captain(t);
    expect(c.answered).toBeUndefined();
    expect(captainLine(c)).toBe('Needs you');
    expect(await t.query(api.attention.counts, {})).toMatchObject({ captains: 1 });
  });

  it('reads the transcript only when the Captain has moved since the last check', async () => {
    const t = await capyTest();
    let calls = capy({ cap: { needsYou: true, ask: conversation }, items: relayed });
    await t.action(api.capy.list, {});
    expect(calls.filter((p) => p.endsWith('/messages'))).toHaveLength(1);
    calls = capy({ cap: { needsYou: true, ask: conversation }, items: relayed });
    await t.action(api.capy.list, {});
    expect(calls.filter((p) => p.endsWith('/messages'))).toHaveLength(0);
    calls = capy({ cap: { needsYou: false }, items: relayed });
    await t.action(api.capy.list, {});
    expect(calls.filter((p) => p.endsWith('/messages'))).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query('askStates').collect())).toEqual([]);
  });

  it('marks an ask answered by hand, and shows Needs you again for a new ask', async () => {
    const t = await capyTest();
    const asked = [{ id: 'A1', source: 'assistant', text: 'Delete orbitstudio in Studio, or grant the agent seat recreation:delete?', createdAt: at(5) }, { id: 'toolu_tick', source: 'tool', tool: 'end_turn', text: 'Quiet tick.', createdAt: at(20) }];
    capy({ cap: { needsYou: true, ask: conversation, status: 'idle', lastActivityAt: at(20) }, items: asked });
    await t.action(api.capy.list, {});
    expect((await captain(t)).answered).toBeUndefined();
    await t.action(api.capy.answer, { id: 'cap1', answered: true });
    expect(captainLine(await captain(t))).toBe('Marked answered');
    capy({ cap: { needsYou: true, ask: conversation, status: 'idle', lastActivityAt: at(40) }, items: [...asked, { id: 'toolu_tick2', source: 'tool', tool: 'end_turn', text: 'Quiet tick.', createdAt: at(40) }] });
    await t.action(api.capy.list, {});
    expect((await captain(t)).answered).toBe('you');
    capy({ cap: { needsYou: true, ask: conversation, status: 'idle', lastActivityAt: at(50) }, items: [...asked, { id: 'A2', source: 'assistant', text: 'New question: keep the Lovable recreation?', createdAt: at(50) }] });
    await t.action(api.capy.list, {});
    expect(captainLine(await captain(t))).toBe('Needs you');
  });

  it('lets you say a relayed ask still needs you, and the relay rule leaves it', async () => {
    const t = await capyTest();
    capy({ cap: { needsYou: true, ask: conversation }, items: relayed });
    await t.action(api.capy.list, {});
    await t.action(api.capy.answer, { id: 'cap1', answered: false });
    expect((await captain(t)).answered).toBeUndefined();
    capy({ cap: { needsYou: true, ask: conversation, lastActivityAt: at(45) }, items: [...relayed, { id: 'toolu_y', source: 'tool', tool: 'wait', text: '', createdAt: at(45) }] });
    await t.action(api.capy.list, {});
    expect(captainLine(await captain(t))).toBe('Needs you');
  });

  it('marks a crew thread answered: it leaves the cards and the Captain’s count, and its row goes once it stops waiting', async () => {
    const t = await capyTest();
    const crew = { id: 'jam_crew', title: 'og: which seeds still need a backfill', status: 'idle', archived: false, needsYou: true, mentionCount: 1, ask: conversation, lastActivityAt: at(10) };
    capy({ cap: {}, items: [], crew: [crew], crewItems: [{ id: 'C1', source: 'assistant', text: 'Which seeds?', createdAt: at(10) }] });
    await t.action(api.capy.list, {});
    expect((await captain(t)).crewNeedsYou).toBe(1);
    await t.action(api.capy.answer, { id: 'jam_crew', answered: true, captainId: 'cap1' });
    expect((await captain(t)).crewNeedsYou).toBe(0);
    expect((await t.action(api.capy.view, { id: 'cap1' })).crew).toEqual([]);
    await t.action(api.capy.list, {});
    expect((await captain(t)).crewNeedsYou).toBe(0);
    expect(await t.query(api.attention.counts, {})).toMatchObject({ captains: 0 });
    capy({ cap: {}, items: [], crew: [] });
    await t.action(api.capy.list, {});
    expect(await t.run((ctx) => ctx.db.query('askStates').collect())).toEqual([]);
  });
});
