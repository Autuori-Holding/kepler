// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { getFunctionName } from 'convex/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSnapshot } from '../src/shared/sync';
import { api } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');
const task = (title: string, extra: Record<string, unknown> = {}) => ({
  task: { title, status: 'todo' as const, priority: 0, tags: [], length: 45, notes: '', link: '', ...extra },
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  return t;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('who gets in', () => {
  const calls = (t: ReturnType<typeof convexTest>, args: Record<string, unknown> = {}) => [
    () => t.query(api.data.snapshot, args as never),
    () => t.mutation(api.tasks.create, { ...args, ...task('x') } as never),
    () => t.action(api.voice.transcribe, { ...args, audio: new ArrayBuffer(0), mimeType: 'audio/wav' } as never),
  ];

  it('warns once that KEPLER_ACCESS_KEY is ignored, and the key opens nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    vi.stubEnv('KEPLER_ACCESS_KEY', 'secret');
    const t = convexTest(schema, modules);
    for (const call of calls(t)) await expect(call()).rejects.toThrow(/^Sign in to Kepler/);
    for (const call of calls(t, { key: 'secret' })) await expect(call()).rejects.toThrow(/Unexpected field `key`/);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('KEPLER_ACCESS_KEY'));
    expect(lines).toEqual(['Kepler ignores KEPLER_ACCESS_KEY; remove it with npx convex env remove KEPLER_ACCESS_KEY']);
    warn.mockRestore();
  });

  it('lets anyone into an open development deployment on a local backend (the test default)', async () => {
    const t = await setup();
    const snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'brand', 'social', 'docs']);
    expect(snap.nextNum).toBe(1);
    await t.mutation(api.tasks.create, { ...task('x') });
    expect(await t.action(api.voice.transcribe, { audio: new ArrayBuffer(0), mimeType: 'audio/wav' })).toEqual({ ok: false, code: 'empty_transcript' });
  });

  it('refuses every query, mutation and action without a sign-in unless KEPLER_DEV_OPEN is exactly "1"', async () => {
    const t = await setup();
    for (const open of [undefined, '', '0', 'true', 'yes', ' 1', '1 ']) {
      vi.stubEnv('KEPLER_DEV_OPEN', open);
      for (const call of calls(t)) await expect(call()).rejects.toThrow(/^Sign in to Kepler/);
    }
  });

  it('never opens a deployment that isn’t on this machine, whatever KEPLER_DEV_OPEN says', async () => {
    const t = await setup();
    for (const url of ['https://happy-otter-123.convex.cloud', 'https://localhost.evil.example', 'http://127.0.0.1.nip.io:3210', '', 'not a url']) {
      vi.stubEnv('CONVEX_CLOUD_URL', url);
      for (const call of calls(t)) await expect(call()).rejects.toThrow(/^Sign in to Kepler/);
    }
    for (const url of ['http://127.0.0.1:3210', 'http://localhost:3210', 'http://[::1]:3210']) {
      vi.stubEnv('CONVEX_CLOUD_URL', url);
      expect((await t.query(api.data.snapshot, {})).tags).toHaveLength(4);
    }
  });
});

describe('mutations and undo', () => {
  it('quick add with a time makes a solo session; undo removes both and the number', async () => {
    const t = await setup();
    const r = await t.mutation(api.tasks.create, { ...task('Reply to launch copy', { tags: ['social'] }), day: '2026-10-10', time: 960 });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks).toHaveLength(1);
    expect(snap.tasks[0]).toMatchObject({ num: 1, sessionId: snap.sessions[0]._id });
    expect(snap.sessions[0]).toMatchObject({ day: '2026-10-10', start: 960, end: 1005, title: '' });
    expect(snap.nextNum).toBe(2);
    expect(r.taskId).toBe(snap.tasks[0]._id);

    await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks).toHaveLength(0);
    expect(snap.sessions).toHaveLength(0);
    expect(snap.nextNum).toBe(1);
  });

  it('rescheduling a solo task moves its session; resizing it sets the length', async () => {
    const t = await setup();
    const { taskId } = await t.mutation(api.tasks.create, { ...task('Hover states'), day: '2026-10-09', time: 600 });
    let snap = await t.query(api.data.snapshot, {});
    const sid = snap.sessions[0]._id;
    await t.mutation(api.tasks.schedule, { id: taskId!, day: '2026-10-12', time: 840 });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.sessions).toHaveLength(1);
    expect(snap.sessions[0]).toMatchObject({ _id: sid, day: '2026-10-12', start: 840, end: 885 });

    const r = await t.mutation(api.sessions.move, { id: sid, day: '2026-10-12', start: 840, end: 960 });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks[0].length).toBe(120);
    await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks[0].length).toBe(45);
    expect(snap.sessions[0].end).toBe(885);
  });

  it('detaching the last task from an untitled session deletes it, and undo brings it back', async () => {
    const t = await setup();
    const { taskId } = await t.mutation(api.tasks.create, { ...task('Favicons'), day: '2026-10-09', time: 600 });
    const r = await t.mutation(api.tasks.detach, { id: taskId! });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.sessions).toHaveLength(0);
    expect(snap.tasks[0].sessionId).toBeUndefined();

    const { remap } = await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.sessions).toHaveLength(1);
    expect(snap.tasks[0].sessionId).toBe(snap.sessions[0]._id);
    expect(Object.values(remap)).toEqual([snap.sessions[0]._id]);
  });

  it('tagging a backlog task into a session makes it todo', async () => {
    const t = await setup();
    const { sessionId } = await t.mutation(api.sessions.create, { day: '2026-10-09', start: 600, end: 720 });
    const { taskId } = await t.mutation(api.tasks.create, { ...task('Icon set v2', { status: 'backlog' }) });
    await t.mutation(api.tasks.attach, { id: taskId!, sessionId: sessionId! });
    const snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks[0]).toMatchObject({ status: 'todo', sessionId });
  });

  it('deleting a session unschedules its tasks; undo restores the session and re-tags them', async () => {
    const t = await setup();
    const { sessionId } = await t.mutation(api.sessions.create, { day: '2026-10-09', start: 780, end: 900 });
    await t.mutation(api.sessions.update, { id: sessionId!, title: 'Brand session', tag: 'brand' });
    await t.mutation(api.tasks.create, { ...task('Logo lockups'), sessionId });
    await t.mutation(api.tasks.create, { ...task('Token audit'), sessionId });
    const r = await t.mutation(api.sessions.remove, { id: sessionId! });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.sessions).toHaveLength(0);
    expect(snap.tasks.every((x) => !x.sessionId)).toBe(true);

    await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.sessions).toHaveLength(1);
    expect(snap.sessions[0]).toMatchObject({ title: 'Brand session', tag: 'brand' });
    expect(snap.tasks.map((x) => x.sessionId)).toEqual([snap.sessions[0]._id, snap.sessions[0]._id]);
  });

  it('deleting a task and undoing it brings it back with its number', async () => {
    const t = await setup();
    const { taskId } = await t.mutation(api.tasks.create, { ...task('Footer links') });
    await t.mutation(api.tasks.update, { id: taskId!, patch: { checklist: [{ text: 'Audit', done: true }], due: '2026-10-14' } });
    const r = await t.mutation(api.tasks.remove, { id: taskId! });
    expect((await t.query(api.data.snapshot, {})).tasks).toHaveLength(0);
    const { remap } = await t.mutation(api.undo.restore, { entries: r.undo });
    const snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks[0]).toMatchObject({ num: 1, title: 'Footer links', due: '2026-10-14', checklist: [{ text: 'Audit', done: true }] });
    expect(remap[taskId!]).toBe(snap.tasks[0]._id);
  });

  it('marking done stamps completedAt, and undo clears it', async () => {
    const t = await setup();
    const { taskId } = await t.mutation(api.tasks.create, { ...task('Ship') });
    const r = await t.mutation(api.tasks.setStatus, { ids: [taskId!], status: 'done' });
    expect((await t.query(api.data.snapshot, {})).tasks[0].completedAt).toBeTypeOf('number');
    await t.mutation(api.undo.restore, { entries: r.undo });
    const snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks[0].status).toBe('todo');
    expect(snap.tasks[0].completedAt).toBeUndefined();
  });

  it('keeps a task\'s Claude draft mark, and leaves it off plain tasks', async () => {
    const t = await setup();
    const ai = await t.mutation(api.tasks.create, { ...task('Drafted', { aiDraft: 'claude' }) });
    const plain = await t.mutation(api.tasks.create, { ...task('Typed') });
    const snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks.find((x) => x._id === ai.taskId)?.aiDraft).toBe('claude');
    expect(snap.tasks.find((x) => x._id === plain.taskId)).not.toHaveProperty('aiDraft');
    await expect(t.mutation(api.tasks.create, { ...task('Other', { aiDraft: 'gpt' }) } as never)).rejects.toThrow();
  });

  it('ignores ids it does not know, such as optimistic placeholders', async () => {
    const t = await setup();
    const r = await t.mutation(api.tasks.setStatus, { ids: ['new_task_1'], status: 'done' });
    expect(r.undo).toEqual([]);
  });
});

describe('projects', () => {
  it('creates, assigns, renames, deletes keeping tasks, and undo brings it all back', async () => {
    const t = await setup();
    const { id } = await t.mutation(api.projects.create, { name: '  Launch week ', color: 'red' });
    const { taskId } = await t.mutation(api.tasks.create, { ...task('Hero', { project: id }) });
    await t.mutation(api.projects.update, { id, name: 'Launch' });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.projects).toMatchObject([{ name: 'Launch', color: 'red', order: 0 }]);
    expect(snap.tasks[0].project).toBe(id);

    const { undo } = await t.mutation(api.projects.remove, { id });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects).toHaveLength(0);
    expect(snap.tasks.map((x) => [x._id, x.project])).toEqual([[taskId, undefined]]);

    const { remap } = await t.mutation(api.undo.restore, { entries: undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects[0].name).toBe('Launch');
    expect(snap.tasks[0].project).toBe(remap[id]);
  });

  it('rejects an empty name', async () => {
    const t = await setup();
    await expect(t.mutation(api.projects.create, { name: '  ', color: 'red' })).rejects.toThrow('Name the project');
  });

  it('sets, clears and undoes an icon, and rejects unknown icons', async () => {
    const t = await setup();
    const { id } = await t.mutation(api.projects.create, { name: 'Site', color: 'red' });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.projects[0].icon).toBeUndefined();

    const set = await t.mutation(api.projects.update, { id, icon: 'rocket', color: 'blue' });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects[0]).toMatchObject({ icon: 'rocket', color: 'blue' });

    const cleared = await t.mutation(api.projects.update, { id, icon: '' });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects[0].icon).toBeUndefined();

    await t.mutation(api.undo.restore, { entries: cleared.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects[0]).toMatchObject({ icon: 'rocket', color: 'blue' });
    await t.mutation(api.undo.restore, { entries: set.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects[0].icon).toBeUndefined();
    expect(snap.projects[0].color).toBe('red');

    await expect(t.mutation(api.projects.update, { id, icon: 'nope' })).rejects.toThrow('Unknown project icon');
    await expect(t.mutation(api.projects.create, { name: 'X', color: 'red', icon: 'nope' })).rejects.toThrow('Unknown project icon');
    const made = await t.mutation(api.projects.create, { name: 'Trip', color: 'red', icon: 'plane' });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.projects.find((p) => p._id === made.id)?.icon).toBe('plane');
  });
});

describe('tags', () => {
  it('creates tags in order, normalizing the name, and undo removes it', async () => {
    const t = await setup();
    const r = await t.mutation(api.tags.create, { name: '  Launch-Week ', color: 'red' });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => [g.name, g.order])).toEqual([['website', 0], ['brand', 1], ['social', 2], ['docs', 3], ['launch-week', 4]]);
    expect(r.id).toBe(snap.tags[4]._id);

    await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'brand', 'social', 'docs']);
  });

  it('rejects empty, duplicate and invalid names', async () => {
    const t = await setup();
    await expect(t.mutation(api.tags.create, { name: '  ', color: 'red' })).rejects.toThrow('Name the tag');
    await expect(t.mutation(api.tags.create, { name: 'Brand', color: 'red' })).rejects.toThrow('already exists');
    await expect(t.mutation(api.tags.create, { name: 'two words', color: 'red' })).rejects.toThrow('letters, numbers and hyphens');
    await expect(t.mutation(api.tags.create, { name: 'x'.repeat(33), color: 'red' })).rejects.toThrow('at most');
    await expect(t.mutation(api.tags.create, { name: 'fresh', color: ' ' })).rejects.toThrow('Pick a color');
    const brand = (await t.query(api.data.snapshot, {})).tags.find((g) => g.name === 'brand')!;
    await expect(t.mutation(api.tags.update, { id: brand._id, name: 'docs' })).rejects.toThrow('already exists');
    await expect(t.mutation(api.tags.update, { id: brand._id, name: '' })).rejects.toThrow('Name the tag');
    await expect(t.mutation(api.tags.update, { id: 'nope', name: 'x' })).rejects.toThrow('no longer exists');
    expect((await t.query(api.data.snapshot, {})).tags).toHaveLength(4);
  });

  it('renaming updates every task and session; undo puts the old name back everywhere', async () => {
    const t = await setup();
    const { sessionId } = await t.mutation(api.sessions.create, { day: '2026-10-09', start: 780, end: 900 });
    await t.mutation(api.sessions.update, { id: sessionId!, title: 'Brand session', tag: 'brand' });
    await t.mutation(api.tasks.create, { ...task('Logo', { tags: ['brand', 'docs'] }) });
    await t.mutation(api.tasks.create, { ...task('Footer', { tags: ['website'] }) });
    const brand = (await t.query(api.data.snapshot, {})).tags.find((g) => g.name === 'brand')!;

    const r = await t.mutation(api.tags.update, { id: brand._id, name: 'Identity' });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'identity', 'social', 'docs']);
    expect(snap.tasks.map((x) => x.tags)).toEqual([['identity', 'docs'], ['website']]);
    expect(snap.sessions[0].tag).toBe('identity');

    await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'brand', 'social', 'docs']);
    expect(snap.tasks.map((x) => x.tags)).toEqual([['brand', 'docs'], ['website']]);
    expect(snap.sessions[0].tag).toBe('brand');
  });

  it('recolors and reorders without touching tasks, and undo reverts it', async () => {
    const t = await setup();
    await t.mutation(api.tasks.create, { ...task('Logo', { tags: ['brand'] }) });
    const brand = (await t.query(api.data.snapshot, {})).tags.find((g) => g.name === 'brand')!;
    const recolor = await t.mutation(api.tags.update, { id: brand._id, color: 'oklch(70% .14 25)' });
    const reorder = await t.mutation(api.tags.update, { id: brand._id, order: -1 });
    expect(recolor.undo).toHaveLength(1);
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['brand', 'website', 'social', 'docs']);
    expect(snap.tags[0].color).toBe('oklch(70% .14 25)');
    expect(snap.tasks[0].tags).toEqual(['brand']);

    await t.mutation(api.undo.restore, { entries: reorder.undo });
    await t.mutation(api.undo.restore, { entries: recolor.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => [g.name, g.color])[1]).toEqual(['brand', 'oklch(70% .14 300)']);
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'brand', 'social', 'docs']);
  });

  it('deleting removes the tag from tasks and sessions, keeps the tasks, and undo brings it all back', async () => {
    const t = await setup();
    const { sessionId } = await t.mutation(api.sessions.create, { day: '2026-10-09', start: 780, end: 900 });
    await t.mutation(api.sessions.update, { id: sessionId!, tag: 'social' });
    await t.mutation(api.tasks.create, { ...task('Post', { tags: ['social', 'brand'] }) });
    await t.mutation(api.tasks.create, { ...task('Other', { tags: ['docs'] }) });
    const social = (await t.query(api.data.snapshot, {})).tags.find((g) => g.name === 'social')!;

    const r = await t.mutation(api.tags.remove, { id: social._id });
    let snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'brand', 'docs']);
    expect(snap.tasks.map((x) => x.tags)).toEqual([['brand'], ['docs']]);
    expect(snap.sessions[0].tag).toBeUndefined();

    const { remap } = await t.mutation(api.undo.restore, { entries: r.undo });
    snap = await t.query(api.data.snapshot, {});
    expect(snap.tags.map((g) => g.name)).toEqual(['website', 'brand', 'social', 'docs']);
    expect(remap[social._id]).toBe(snap.tags[2]._id);
    expect(snap.tasks.map((x) => x.tags)).toEqual([['social', 'brand'], ['docs']]);
    expect(snap.sessions[0].tag).toBe('social');
  });

  it('deleting an unknown tag is a no-op', async () => {
    const t = await setup();
    expect((await t.mutation(api.tags.remove, { id: 'nope' })).undo).toEqual([]);
  });
});

describe('the split snapshot', () => {
  const setCounter = (t: Awaited<ReturnType<typeof setup>>, value: number) => t.run(async (ctx) => {
    const c = await ctx.db.query('counters').withIndex('by_name', (q) => q.eq('name', 'tasks')).unique();
    await ctx.db.patch(c!._id, { value });
  });
  const split = async (t: Awaited<ReturnType<typeof setup>>) => {
    const numbers = await t.query(api.data.numbers, {});
    const parts = new Map<string, unknown>([['data:numbers', numbers], ['data:sessions', await t.query(api.data.sessions, {})], ['data:tags', await t.query(api.data.tags, {})], ['data:projects', await t.query(api.data.projects, {})]]);
    const pages = await Promise.all(Array.from({ length: numbers.pages }, (_, page) => t.query(api.data.tasks, { page })));
    return { numbers, pages, snap: readSnapshot((query, args) => ((args as { page?: number }).page === undefined ? parts.get(getFunctionName(query)) : pages[(args as { page: number }).page]) as never) };
  };

  it('answers what snapshot does, with the tasks in pages of a hundred numbers', async () => {
    const t = await setup();
    await t.mutation(api.tasks.create, task('Draft the brief'));
    await setCounter(t, 98);
    await t.mutation(api.tasks.create, task('Book the venue'));
    await t.mutation(api.tasks.create, task('Send the invites', { tags: ['brand'] }));
    await setCounter(t, 249);
    await t.mutation(api.tasks.create, task('Write the recap'));
    await t.mutation(api.sessions.create, { day: '2026-10-09', start: 600, end: 720 });
    await t.mutation(api.projects.create, { name: 'Launch week', color: 'red' });
    const { numbers, pages, snap } = await split(t);
    expect(numbers).toEqual({ nextNum: 251, pages: 4 });
    expect(pages.map((page) => page.map((x) => x.num))).toEqual([[1, 99], [100], [250], []]);
    expect(snap).toEqual(await t.query(api.data.snapshot, {}));
  });

  it('counts pages past the highest number even when the counter is behind it', async () => {
    const t = await setup();
    await setCounter(t, 140);
    await t.mutation(api.tasks.create, task('Call Ada Example'));
    await setCounter(t, 3);
    expect(await t.query(api.data.numbers, {})).toEqual({ nextNum: 4, pages: 3 });
    expect((await split(t)).snap).toEqual(await t.query(api.data.snapshot, {}));
  });
});
