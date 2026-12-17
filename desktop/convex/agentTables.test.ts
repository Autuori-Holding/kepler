/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { describe, expect, it } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-15T18:00:00Z');

const cap = (id: string, extra: object = {}) => ({ id, name: 'Quill Keeper ' + id, color: '#5AAB6B', avatar: { emoji: '🛠️' }, status: 'idle' as const, needsYou: false, crewNeedsYou: 0, crewCount: 0, unread: false, lastActivityAt: NOW, ...extra });
const threads = (t: ReturnType<typeof convexTest>) => t.run(async (ctx) => (await ctx.db.query('agentThreads').collect()).map(({ _id, _creationTime, ...r }) => r).sort((a, b) => a.externalId.localeCompare(b.externalId)));
const items = (t: ReturnType<typeof convexTest>) => t.run(async (ctx) => (await ctx.db.query('agentWorkItems').collect()).map(({ _id, _creationTime, ...r }) => r));

describe('agentThreads and agentWorkItems mirror the Capy tables', () => {
  it('backfills Captains, crews in flight and issues once, with kepler\'s pinned and cleared word, and writes nothing the second time', async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert('captains', cap('c1', { needsYou: true, crewCount: 1 }));
      await ctx.db.insert('captains', cap('c2'));
      await ctx.db.insert('pinnedCaptains', { captainId: 'c1', at: NOW - 5 });
      await ctx.db.insert('clearedCaptains', { captainId: 'c2', at: NOW - 9 });
      await ctx.db.insert('crewFlight', { id: 'th1', captainId: 'c1', title: 'Crew thread', status: 'working', at: NOW - 60_000, summary: 'Building the seek bar', briefAt: NOW });
      await ctx.db.insert('capyIssues', { id: 'is1', code: 'ENG-1', title: 'Tidy the harness', state: 'In progress', at: NOW, description: 'Notes', readAt: NOW, askedAt: NOW });
    });
    expect(await t.mutation(internal.capy.backfillAgentTables, {})).toEqual({ connection: 'capy', threads: 3, workItems: 1 });
    const rows = await threads(t);
    expect(rows.map((r) => [r.externalId, r.parentId ?? null, r.needsYou, r.pinnedAt ?? null, r.cleared ?? false, r.summary ?? null])).toEqual([
      ['c1', null, true, NOW - 5, false, null],
      ['c2', null, false, null, true, null],
      ['th1', 'c1', false, null, false, 'Building the seek bar'],
    ]);
    expect(rows[0]).toMatchObject({ connectionId: 'capy', kind: 'capy', title: 'Quill Keeper c1', status: 'idle', crewCount: 1, avatar: { emoji: '🛠️' } });
    expect(await items(t)).toEqual([{ connectionId: 'capy', externalId: 'is1', code: 'ENG-1', title: 'Tidy the harness', state: 'In progress', at: NOW, description: 'Notes' }]);
    expect(await t.mutation(internal.capy.backfillAgentTables, {})).toEqual({ connection: 'capy', threads: 0, workItems: 0 });
  });

  it('follows each write: a refresh, pin, clear and a Captain leaving', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.capy.store, { list: [cap('c1'), cap('c2')] });
    expect((await threads(t)).map((r) => r.externalId)).toEqual(['c1', 'c2']);
    await t.mutation(api.capy.pin, { id: 'c1', pinned: true });
    expect((await threads(t))[0]!.pinnedAt).toBeTypeOf('number');
    await t.mutation(api.capy.clear, { id: 'c1', cleared: true });
    expect((await threads(t))[0]).toMatchObject({ cleared: true });
    expect((await threads(t))[0]!.pinnedAt).toBeUndefined();
    await t.mutation(internal.capy.store, { list: [cap('c1', { status: 'working', needsYou: true })] });
    const rows = await threads(t);
    expect(rows.map((r) => [r.externalId, r.status, r.needsYou])).toEqual([['c1', 'working', true]]);
  });

  it('follows In flight: crew threads and their briefs, and issues as they move', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.capy.store, { list: [cap('c1', { crewCount: 1 })] });
    await t.mutation(internal.capy.storeFlight, { threads: [{ id: 'th1', captainId: 'c1', title: 'Crew thread', status: 'waiting', at: NOW }], read: ['c1'], issues: [{ id: 'is1', code: 'ENG-1', title: 'Tidy', state: 'In progress', at: NOW }], startedAt: NOW });
    expect((await threads(t)).find((r) => r.externalId === 'th1')).toMatchObject({ parentId: 'c1', status: 'waiting' });
    await t.mutation(internal.capy.saveBriefs, { rows: [{ id: 'th1', summary: 'Fixing the deploy guard' }] });
    expect((await threads(t)).find((r) => r.externalId === 'th1')!.summary).toBe('Fixing the deploy guard');
    expect((await items(t)).map((i) => i.code)).toEqual(['ENG-1']);
    await t.mutation(internal.capy.saveIssueDescriptions, { rows: [{ id: 'is1', description: 'Read', at: NOW }] });
    expect((await items(t))[0]!.description).toBe('Read');
    await t.mutation(internal.capy.applyIssueState, { issue: { id: 'is1', code: 'ENG-1', title: 'Tidy', state: 'Done', at: NOW + 1 }, open: false, assignees: [] });
    expect(await items(t)).toEqual([]);
    await t.mutation(internal.capy.storeFlight, { threads: [], read: ['c1'] });
    expect((await threads(t)).map((r) => r.externalId)).toEqual(['c1']);
  });
});

describe('the Mac reads agentThreads and agentWorkItems', () => {
  it('lists the same Captains, crews in flight and issues as the old tables, through every kind of write', async () => {
    const t = convexTest(schema, modules);
    const same = async () => {
      expect(await t.query(api.agents.captains, {})).toEqual(await t.query(api.capy.captains, {}));
      expect(await t.query(api.agents.flight, {})).toEqual(await t.query(api.capy.flight, {}));
      expect(await t.query(api.agents.workItems, {})).toEqual(await t.query(api.capy.issues, {}));
    };
    await t.mutation(internal.capy.store, { list: [cap('c1', { needsYou: true, crewCount: 1, avatar: { image: 'https://capy.invalid/a.png' } }), cap('c2', { lastActivityAt: NOW - 1 }), cap('c3', { status: 'working' })] });
    await same();
    await t.mutation(internal.capy.storeFlight, { threads: [{ id: 'th1', captainId: 'c1', title: 'Crew thread', status: 'working', at: NOW }, { id: 'th2', captainId: 'c1', title: 'Other', status: 'waiting', at: NOW - 5 }], read: ['c1'], issues: [{ id: 'is1', code: 'ENG-1', title: 'Tidy', state: 'In progress', at: NOW }], startedAt: NOW });
    await t.mutation(internal.capy.saveBriefs, { rows: [{ id: 'th2', summary: 'Waiting on the render' }] });
    await t.mutation(internal.capy.saveIssueDescriptions, { rows: [{ id: 'is1', description: 'Notes', at: NOW }] });
    await same();
    await t.mutation(api.capy.pin, { id: 'c2', pinned: true });
    await t.mutation(api.capy.clear, { id: 'c3', cleared: true });
    await t.mutation(internal.capy.markAsk, { row: { threadId: 'c1', anchor: 'conversation@m1', state: 'you', seenAt: NOW }, needsYou: true });
    await same();
    expect((await t.query(api.agents.captains, {})).map((c) => c.id)).toHaveLength(3);
  });
});

