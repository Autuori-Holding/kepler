// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { makeFunctionReference } from 'convex/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { documentHead, EMPTY_DOCUMENT, MAX_DOCUMENT_LENGTH } from '../src/shared/documentContent';
import { internal } from './_generated/api';
import type { DocumentRecord, DocumentSummary } from '../src/shared/documentContent';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');
const list = makeFunctionReference<'query', Record<string, never>, DocumentSummary[]>('documents:list');
const get = makeFunctionReference<'query', { id: string }, DocumentRecord | null>('documents:get');
const create = makeFunctionReference<'mutation', { title?: string; content?: string; folderId?: string; parentId?: string }, string>('documents:create');
const update = makeFunctionReference<'mutation', { id: string; title: string; content: string; revision: number }, { revision: number; updatedAt: number }>('documents:update');
const remove = makeFunctionReference<'mutation', { id: string; revision: number }, null>('documents:remove');
const search = makeFunctionReference<'query', { query: string }, (DocumentSummary & { snippet: string })[]>('documents:search');
const body = (...texts: string[]) => JSON.stringify({ type: 'doc', content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })) });

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('finding documents', () => {
  it('lists each document with the start of its text, kept at each save and worked out for older ones', async () => {
    const t = convexTest(schema, modules);
    const id = await t.mutation(create, { content: body('Agenda for Friday', 'Ship the docs polish') });
    expect((await t.query(list, {}))[0].preview).toBe('Agenda for Friday Ship the docs polish');
    await t.mutation(update, { id, title: 'Plan', content: body('New start'), revision: 0 });
    expect((await t.query(list, {}))[0].preview).toBe('New start');
    const older = await t.run((ctx) => ctx.db.insert('documents', { title: 'Old', content: body('Written before previews'), revision: 0, createdAt: 1, updatedAt: 1 }));
    expect((await t.query(list, {})).find((d) => d._id === older)?.preview).toBe('Written before previews');
  });

  it('searches the text of every document and shows the words around the match, not the JSON around it', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(create, { title: 'Trip', content: body('Packing list', 'Book the ryokan in Kyoto before March') });
    await t.mutation(create, { title: 'Other', content: body('Nothing to see') });
    const hits = await t.query(search, { query: 'Kyoto' });
    expect(hits.map((h) => h.title)).toEqual(['Trip']);
    expect(hits[0].snippet).toContain('ryokan in Kyoto before March');
    expect(hits[0]).not.toHaveProperty('content');
    expect(await t.query(search, { query: 'paragraph' })).toEqual([]);
    expect(await t.query(search, { query: '  ' })).toEqual([]);
  });
});

describe('documents CRUD', () => {
  it('creates, lists metadata, updates the rich text and deletes persistently', async () => {
    const t = convexTest(schema, modules);
    const id = await t.mutation(create, {});
    const document = await t.query(get, { id });
    expect(document).toMatchObject({ title: 'Untitled', content: EMPTY_DOCUMENT, revision: 0 });
    expect((await t.query(list, {}))[0]).not.toHaveProperty('content');
    const content = JSON.stringify({ type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Roadmap' }] }] });
    const saved = await t.mutation(update, { id, title: '  Plan  ', content, revision: 0 });
    expect(saved.revision).toBe(1);
    expect(saved.updatedAt).toBeGreaterThan(document!.updatedAt);
    expect(await t.query(get, { id })).toMatchObject({ title: 'Plan', content, revision: 1 });
    await t.mutation(remove, { id, revision: 1 });
    expect(await t.query(list, {})).toEqual([]);
    expect(await t.query(get, { id })).toBeNull();
    expect(await t.mutation(remove, { id, revision: 1 })).toBeNull();
    await expect(t.mutation(update, { id, title: 'Missing', content, revision: 1 })).rejects.toThrow('no longer exists');
  });

  it('keeps the library in its own order when a document is edited, and avoids overwriting or deleting a newer revision', async () => {
    vi.useFakeTimers({ now: 1_000 });
    const t = convexTest(schema, modules);
    const a = await t.mutation(create, { title: 'A' });
    vi.setSystemTime(2_000);
    const b = await t.mutation(create, { title: 'B' });
    vi.setSystemTime(3_000);
    await t.mutation(update, { id: a, title: 'A updated', content: EMPTY_DOCUMENT, revision: 0 });
    expect((await t.query(list, {})).map((document) => document._id)).toEqual([b, a]);
    await expect(t.mutation(update, { id: a, title: 'Stale', content: EMPTY_DOCUMENT, revision: 0 })).rejects.toThrow('another window');
    await expect(t.mutation(remove, { id: a, revision: 0 })).rejects.toThrow('another window');
    expect((await t.query(get, { id: a }))!.title).toBe('A updated');
  });

  it('handles malformed ids and rejects malformed or oversized content', async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(get, { id: 'bad' })).toBeNull();
    expect(await t.mutation(remove, { id: 'bad', revision: 0 })).toBeNull();
    await expect(t.mutation(create, { content: 'bad' })).rejects.toThrow('Invalid document');
    await expect(t.mutation(create, { content: 'x'.repeat(MAX_DOCUMENT_LENGTH + 1) })).rejects.toThrow('too large');
    await expect(t.mutation(create, { title: 'x'.repeat(201) })).rejects.toThrow('200');
    expect(await t.query(list, {})).toEqual([]);
  });

  it('requires the owner’s sign-in on every public operation', async () => {
    const t = convexTest(schema, modules);
    const id = await t.mutation(create, {});
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    await expect(t.query(list, {})).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.query(get, { id })).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.mutation(create, {})).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.mutation(update, { id, title: 'No', content: EMPTY_DOCUMENT, revision: 0 })).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.mutation(remove, { id, revision: 0 })).rejects.toThrow(/^Sign in to Kepler/);
    vi.unstubAllEnvs();
    expect(await t.query(get, { id })).not.toBeNull();
  });
});

describe('document folders', () => {
  const folders = makeFunctionReference<'query', Record<string, never>, { _id: string; name: string; parentId?: string }[]>('documents:folders');
  const createFolder = makeFunctionReference<'mutation', { name: string; parentId?: string }, string>('documents:createFolder');
  const renameFolder = makeFunctionReference<'mutation', { id: string; name: string }, null>('documents:renameFolder');
  const moveFolder = makeFunctionReference<'mutation', { id: string; parentId: string | null }, null>('documents:moveFolder');
  const removeFolder = makeFunctionReference<'mutation', { id: string }, null>('documents:removeFolder');
  const move = makeFunctionReference<'mutation', { id: string; folderId: string | null }, null>('documents:move');
  const createIn = makeFunctionReference<'mutation', { folderId?: string }, string>('documents:create');
  const arrange = makeFunctionReference<'mutation', { kind: 'document' | 'folder'; id: string; parent: string | null; order: string[] }, null>('documents:arrange');

  it('nests folders, files documents without touching their revision, and refuses cycles', async () => {
    const t = convexTest(schema, modules);
    const launches = await t.mutation(createFolder, { name: '  Launches ' });
    const q4 = await t.mutation(createFolder, { name: 'Q4', parentId: launches });
    const doc = await t.mutation(createIn, { folderId: q4 });
    expect((await t.query(list, {}))[0]).toMatchObject({ folderId: q4, revision: 0 });
    await t.mutation(move, { id: doc, folderId: launches });
    expect((await t.query(list, {}))[0]).toMatchObject({ folderId: launches, revision: 0 });
    await t.mutation(move, { id: doc, folderId: null });
    expect((await t.query(list, {}))[0].folderId).toBeUndefined();
    await t.mutation(renameFolder, { id: q4, name: '' });
    expect((await t.query(folders, {})).map((f) => [f.name, f.parentId ?? null]).sort()).toEqual([['Launches', null], ['Untitled folder', launches]]);
    await expect(t.mutation(moveFolder, { id: launches, parentId: q4 })).rejects.toThrow('inside itself');
    await expect(t.mutation(moveFolder, { id: launches, parentId: launches })).rejects.toThrow('inside itself');
    await t.mutation(moveFolder, { id: q4, parentId: null });
    expect((await t.query(folders, {})).every((f) => !f.parentId)).toBe(true);
  });

  it('arranges by hand: dragged order sticks, new and moved-in items sit on top, other folders are untouched', async () => {
    vi.useFakeTimers({ now: 1_000 });
    const t = convexTest(schema, modules);
    const a = await t.mutation(createIn, { folderId: undefined });
    vi.setSystemTime(2_000);
    const b = await t.mutation(createIn, { folderId: undefined });
    vi.setSystemTime(3_000);
    const c = await t.mutation(createIn, { folderId: undefined });
    const top = async () => (await t.query(list, {})).filter((d) => !d.folderId).map((d) => d._id);
    expect(await top()).toEqual([c, b, a]);
    await t.mutation(arrange, { kind: 'document', id: a, parent: null, order: [a, c, b] });
    expect(await top()).toEqual([a, c, b]);
    vi.setSystemTime(4_000);
    const d = await t.mutation(createIn, { folderId: undefined });
    expect(await top()).toEqual([d, a, c, b]);
    const box = await t.mutation(createFolder, { name: 'Box' });
    const inside = await t.mutation(createIn, { folderId: box });
    await t.mutation(arrange, { kind: 'document', id: c, parent: box, order: [inside, c] });
    expect((await t.query(list, {})).filter((x) => x.folderId === box).map((x) => x._id)).toEqual([inside, c]);
    expect(await top()).toEqual([d, a, b]);
    vi.setSystemTime(5_000);
    await t.mutation(move, { id: c, folderId: null });
    expect(await top()).toEqual([c, d, a, b]);
    const z = await t.mutation(createFolder, { name: 'Zed' });
    await t.mutation(arrange, { kind: 'folder', id: z, parent: null, order: [z, box] });
    expect((await t.query(folders, {})).map((f) => f._id)).toEqual([z, box]);
    await expect(t.mutation(arrange, { kind: 'folder', id: box, parent: box, order: [] })).rejects.toThrow('inside itself');
  });

  it('deleting a folder keeps its contents by moving them up a level', async () => {
    const t = convexTest(schema, modules);
    const top = await t.mutation(createFolder, { name: 'Top' });
    const mid = await t.mutation(createFolder, { name: 'Mid', parentId: top });
    const child = await t.mutation(createFolder, { name: 'Child', parentId: mid });
    const doc = await t.mutation(createIn, { folderId: mid });
    await t.mutation(removeFolder, { id: mid });
    expect((await t.query(folders, {})).map((f) => [f._id, f.parentId])).toEqual([[child, top], [top, undefined]]);
    expect((await t.query(list, {})).find((d) => d._id === doc)?.folderId).toBe(top);
    await expect(t.mutation(createIn, { folderId: mid })).rejects.toThrow('folder no longer exists');
  });
});

describe('cards and sub-pages', () => {
  const createFolder = makeFunctionReference<'mutation', { name: string }, string>('documents:createFolder');

  it('keeps each document’s first blocks at each save, and leaves them out of the list and search', async () => {
    const t = convexTest(schema, modules);
    const id = await t.mutation(create, { content: body('Agenda', 'Ship it') });
    const stored = async () => (await t.run((ctx) => ctx.db.query('documents').collect())).find((row) => row._id === id)?.head;
    expect(await stored()).toEqual([{ kind: 'paragraph', text: 'Agenda' }, { kind: 'paragraph', text: 'Ship it' }]);
    await t.mutation(update, { id, title: 'Plan', content: body('New start'), revision: 0 });
    expect(await stored()).toEqual([{ kind: 'paragraph', text: 'New start' }]);
    expect((await t.query(list, {}))[0]).not.toHaveProperty('head');
    expect((await t.query(search, { query: 'start' }))[0]).not.toHaveProperty('head');
  });

  it('backfills first blocks and previews page by page without touching revisions or edit times', async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => Promise.all(Array.from({ length: 60 }, (_, i) => ctx.db.insert('documents', { title: `Old ${i}`, content: body(`Text ${i}`), revision: 3, createdAt: 1, updatedAt: 5 }))));
    const stale = await t.run((ctx) => ctx.db.insert('documents', { title: 'Stale', content: body('Now'), revision: 1, createdAt: 1, updatedAt: 2, preview: 'Now', head: [{ kind: 'paragraph', text: 'Then' }] }));
    await t.mutation(internal.documents.backfill, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rows = new Map((await t.run((ctx) => ctx.db.query('documents').collect())).map((row) => [row._id, row]));
    expect(rows.size).toBe(61);
    expect([...rows.values()].every((row) => row.head && row.preview !== undefined)).toBe(true);
    expect(rows.get(ids[0])).toMatchObject({ head: documentHead(body('Text 0')), preview: 'Text 0', revision: 3, updatedAt: 5 });
    expect(rows.get(stale)).toMatchObject({ head: [{ kind: 'paragraph', text: 'Now' }], revision: 1, updatedAt: 2 });
  });

  it('makes sub-pages in their parent’s folder, and moves them up a level when the parent is deleted', async () => {
    const t = convexTest(schema, modules);
    const folderId = await t.mutation(createFolder, { name: 'Trips' });
    const trip = await t.mutation(create, { title: 'Trip', folderId });
    const packing = await t.mutation(create, { title: 'Packing', parentId: trip });
    const shoes = await t.mutation(create, { title: 'Shoes', parentId: packing });
    const elsewhere = await t.mutation(create, { title: 'Elsewhere', parentId: trip, folderId: (await t.mutation(createFolder, { name: 'Other' })) });
    const byId = async () => new Map((await t.query(list, {})).map((d) => [d._id, d]));
    let docs = await byId();
    expect(docs.get(packing)).toMatchObject({ parentId: trip, folderId });
    expect(docs.get(shoes)).toMatchObject({ parentId: packing, folderId });
    expect(docs.get(elsewhere)?.parentId).toBe(trip);
    expect(docs.get(elsewhere)?.folderId).not.toBe(folderId);
    await t.mutation(remove, { id: packing, revision: 0 });
    docs = await byId();
    expect(docs.get(shoes)?.parentId).toBe(trip);
    await t.mutation(remove, { id: trip, revision: 0 });
    expect((await byId()).get(shoes)?.parentId).toBeUndefined();
    await expect(t.mutation(create, { title: 'Orphan', parentId: trip })).rejects.toThrow('This document no longer exists');
  });

  it('answers the first blocks of the documents asked for, with their revision, skipping ids that are gone', async () => {
    const t = convexTest(schema, modules);
    const heads = makeFunctionReference<'query', { ids: string[] }, { _id: string; revision: number; head: unknown[] }[]>('documents:heads');
    const id = await t.mutation(create, { content: body('Agenda') });
    await t.mutation(update, { id, title: 'Plan', content: body('Ship it'), revision: 0 });
    const older = await t.run((ctx) => ctx.db.insert('documents', { title: 'Old', content: body('Before cards'), revision: 4, createdAt: 1, updatedAt: 1 }));
    const gone = await t.mutation(create, { title: 'Gone' });
    await t.mutation(remove, { id: gone, revision: 0 });
    expect(await t.query(heads, { ids: [id, older, gone, 'nonsense'] })).toEqual([
      { _id: id, revision: 1, head: [{ kind: 'paragraph', text: 'Ship it' }] },
      { _id: older, revision: 4, head: [{ kind: 'paragraph', text: 'Before cards' }] },
    ]);
  });

  it('saves sub-page cards in a document', async () => {
    const t = convexTest(schema, modules);
    const child = await t.mutation(create, { title: 'Packing' });
    const content = JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { docId: child, title: 'Packing' } }] });
    const id = await t.mutation(create, { title: 'Trip', content });
    expect((await t.query(get, { id }))?.content).toBe(content);
    expect((await t.run((ctx) => ctx.db.query('documents').collect())).find((row) => row._id === id)?.head).toEqual([{ kind: 'page', docId: child, text: 'Packing' }]);
  });
});

type Test = ReturnType<typeof newTest>;
const newTest = () => convexTest(schema, modules);

describe('the summaries list reads', () => {
  const createFolder = makeFunctionReference<'mutation', { name: string; parentId?: string }, string>('documents:createFolder');
  const removeFolder = makeFunctionReference<'mutation', { id: string }, null>('documents:removeFolder');
  const move = makeFunctionReference<'mutation', { id: string; folderId: string | null }, null>('documents:move');
  const arrange = makeFunctionReference<'mutation', { kind: 'document' | 'folder'; id: string; parent: string | null; order: string[] }, null>('documents:arrange');
  const flag = (t: Test) => t.run((ctx) => ctx.db.query('counters').withIndex('by_name', (q) => q.eq('name', 'documentSummaries')).unique());
  /** list from the summaries, and from the documents themselves with the mark taken away for the read. */
  const both = async (t: Test) => {
    const summarized = await t.query(list, {});
    const mark = await flag(t);
    await t.run((ctx) => ctx.db.delete(mark!._id));
    const documents = await t.query(list, {});
    await t.run((ctx) => ctx.db.insert('counters', { name: 'documentSummaries', value: 1 }));
    return { summarized, documents };
  };

  it('answers the same as reading every document, from the backfill on and after every kind of write', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => { for (let i = 0; i < 30; i++) await ctx.db.insert('documents', { title: `Old ${i}`, content: body(`Text ${i}`), revision: 2, createdAt: i, updatedAt: 100 + i }); });
    const trips = await t.mutation(createFolder, { name: 'Trips' });
    const trip = await t.mutation(create, { title: 'Trip', content: body('Packing list'), folderId: trips });
    const packing = await t.mutation(create, { title: 'Packing', parentId: trip });
    const before = await t.query(list, {});
    await t.mutation(internal.documents.backfill, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await flag(t)).not.toBeNull();
    expect(await t.query(list, {})).toEqual(before);
    expect(await t.mutation(internal.documents.backfill, {})).toBe(0);

    vi.setSystemTime(20_000);
    const other = await t.mutation(create, { title: 'Other', content: body('Nothing yet') });
    let { summarized, documents } = await both(t);
    expect(summarized).toEqual(documents);
    expect(summarized.length).toBe(33);
    await t.mutation(update, { id: other, title: 'Other notes', content: body('Now with words'), revision: 0 });
    await t.mutation(move, { id: other, folderId: trips });
    const order = (await t.query(list, {})).filter((d) => d.folderId === trips).map((d) => d._id).reverse();
    await t.mutation(arrange, { kind: 'document', id: order[0], parent: trips, order });
    ({ summarized, documents } = await both(t));
    expect(summarized).toEqual(documents);
    expect(summarized.find((d) => d._id === other)).toMatchObject({ title: 'Other notes', preview: 'Now with words', revision: 1, folderId: trips });
    await t.mutation(remove, { id: trip, revision: 0 });
    await t.mutation(removeFolder, { id: trips });
    ({ summarized, documents } = await both(t));
    expect(summarized).toEqual(documents);
    expect(summarized.find((d) => d._id === packing)).not.toHaveProperty('parentId');
    expect(summarized.some((d) => d._id === trip || d.folderId)).toBe(false);
    expect(await t.run((ctx) => ctx.db.query('documentSummaries').collect())).toHaveLength(32);
  });

  it('reads summaries from the start on a deployment with no documents yet', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.documents.backfill, {});
    expect(await flag(t)).not.toBeNull();
    const fresh = convexTest(schema, modules);
    await fresh.run((ctx) => ctx.db.insert('documents', { title: 'Old', content: body('Kept'), revision: 0, createdAt: 1, updatedAt: 1 }));
    await fresh.mutation(makeFunctionReference<'mutation', Record<string, never>, null>('data:init'), {});
    expect(await flag(fresh)).toBeNull();
    expect((await fresh.query(list, {})).map((d) => d.title)).toEqual(['Old']);
    const empty = convexTest(schema, modules);
    await empty.mutation(makeFunctionReference<'mutation', Record<string, never>, null>('data:init'), {});
    expect(await flag(empty)).not.toBeNull();
  });
});
