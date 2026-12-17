// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { integrationTables } from './integrationsSchema';
import { toEvent } from './providers/google';
import base from './schema';
import { sealedBefore } from './sealed.fixture';

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-10-14T18:00:00Z');
const EDIT = 'openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events';
const EVENTS = /calendars\/me%40example\.com\/events/;

interface Call { method: string; url: URL; body: any }
type Route = (url: URL, init?: RequestInit) => unknown;
let routes: [string, RegExp, Route][] = [];
const calls: Call[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubEnv('GOOGLE_CLIENT_ID', 'gid');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'gsecret');
  calls.length = 0;
  routes = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const hit = routes.find(([m, re]) => m === method && re.test(url.href));
    if (!hit) return new Response(JSON.stringify({ error: { message: `unmocked ${method} ${url.href}` } }), { status: 404 });
    const body = await hit[2](url, init);
    if (body instanceof Response) return body;
    if (body === null) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const google = (method: string, re: RegExp, route: Route) => routes.push([method, re, route]);
const fail = (status: number, message: string) => () => new Response(JSON.stringify({ error: { message } }), { status });
const writes = () => calls.filter((c) => c.method !== 'GET');
const echo = (_: URL, init?: RequestInit) => ({ status: 'confirmed', ...JSON.parse(String(init?.body)) });
/** Google accepts every write, the way a calendar with nothing of Kepler's on it would. */
const accept = () => {
  google('POST', EVENTS, echo);
  google('PATCH', EVENTS, echo);
  google('DELETE', EVENTS, () => null);
};
const hex = (id: string) => Array.from(id, (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
const at = (iso: string) => ({ dateTime: new Date(iso).toISOString(), timeZone: 'America/New_York' });
/** How an instant reads on a wall clock in a zone, by the runtime's own zone rules, so no expectation hard-codes an offset. */
const wallClock = (iso: string, tz: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));

async function setup(timeZone = 'America/New_York') {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const conn = await ctx.db.insert('connections', {
      provider: 'google', accountId: 'g', label: 'mara@example.com', status: 'active', accessToken: await sealedBefore('access'), refreshToken: await sealedBefore('refresh'),
      expiresAt: NOW + 3_600_000, scope: EDIT, meta: { timeZone }, createdAt: NOW,
    });
    const cal = await ctx.db.insert('calendars', { connectionId: conn, calendarId: 'me@example.com', name: 'Mara', color: '#4285f4', enabled: true, primary: true, accessRole: 'owner' });
    const holidays = await ctx.db.insert('calendars', { connectionId: conn, calendarId: 'holidays', name: 'Holidays', color: '#0b8043', enabled: true, primary: false, accessRole: 'reader' });
    return { conn, cal, holidays };
  });
  return { t, ...ids };
}

type T = ReturnType<typeof convexTest>;
const settle = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);
const session = (t: T, id: string) => t.run((ctx) => ctx.db.get(id as Id<'sessions'>));
const newSession = async (t: T, day = '2026-10-15', start = 600, end = 660) => (await t.mutation(api.sessions.create, { day, start, end })).sessionId!;

describe('task sessions on a Google calendar', () => {
  it('is off until a calendar is picked, and only writable calendars can be', async () => {
    const { t, cal, holidays } = await setup();
    await newSession(t);
    await settle(t);
    expect(calls).toHaveLength(0);
    await expect(t.mutation(api.mirror.setCalendar, { id: holidays })).rejects.toThrow(/Holidays is read-only/);
    await t.mutation(api.mirror.setCalendar, { id: cal });
    expect((await t.query(api.integrations.list, {})).calendars.map((c) => [c.name, c.sessions])).toEqual([['Mara', true], ['Holidays', undefined]]);
  });

  it('creates an event for a new session, marked as kepler\'s, and patches it as the session is renamed and filled', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await newSession(t);
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({
      method: 'POST',
      body: {
        id: hex(id),
        summary: 'New session',
        start: at('2026-10-15T14:00:00Z'),
        end: at('2026-10-15T15:00:00Z'),
        status: 'confirmed',
        reminders: { useDefault: false },
        extendedProperties: { private: { keplerSession: id } },
      },
    })]);
    expect((await session(t, id))?.mirror).toEqual({ calendar: cal, eventId: hex(id), synced: expect.any(String) });

    calls.length = 0;
    const task = { title: 'Hero mockups', status: 'todo' as const, priority: 0, tags: [], length: 60, notes: '', link: '' };
    await t.mutation(api.tasks.create, { task, sessionId: id });
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({ method: 'PATCH', body: expect.objectContaining({ summary: 'Hero mockups' }) })]);
    expect(writes()[0].url.pathname).toMatch(new RegExp(`/events/${hex(id)}$`));

    calls.length = 0;
    await t.mutation(api.tasks.create, { task: { ...task, title: 'Logo' }, sessionId: id });
    await settle(t);
    expect(writes().map((w) => w.body.summary)).toEqual(['2 tasks']);

    calls.length = 0;
    await t.mutation(api.sessions.update, { id, title: 'Website' });
    await t.mutation(api.sessions.update, { id, title: 'Website day' });
    await settle(t);
    expect(writes().map((w) => [w.method, w.body.summary])).toEqual([['PATCH', 'Website day']]);

    calls.length = 0;
    await t.mutation(api.sessions.toggleTag, { id, tag: 'brand' });
    await settle(t);
    expect(writes()).toHaveLength(0);
  });

  // America/Denver leaves daylight time on 1 Nov 2026, between the session's day and the day it moves to. The times are
  // checked as wall-clock readings, so the test holds whatever zone rules the runtime ships.
  it('patches the times when a session moves, in the calendar\'s zone across a DST change', async () => {
    const { t, cal } = await setup('America/Denver');
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await newSession(t);
    await settle(t);
    calls.length = 0;
    await t.mutation(api.sessions.move, { id, day: '2026-11-01', start: 600, end: 690 });
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({
      method: 'PATCH',
      body: expect.objectContaining({ start: { dateTime: expect.any(String), timeZone: 'America/Denver' }, end: { dateTime: expect.any(String), timeZone: 'America/Denver' } }),
    })]);
    const { start, end } = writes()[0].body;
    expect([wallClock(start.dateTime, 'America/Denver'), wallClock(end.dateTime, 'America/Denver')]).toEqual(['2026-11-01 10:00', '2026-11-01 11:30']);
  });

  it('deletes the event with its session, and an undo brings back a new one', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await newSession(t);
    await settle(t);
    calls.length = 0;
    const { undo } = await t.mutation(api.sessions.remove, { id });
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({ method: 'DELETE' })]);
    expect(writes()[0].url.pathname).toMatch(new RegExp(`/events/${hex(id)}$`));

    calls.length = 0;
    const { remap } = await t.mutation(api.undo.restore, { entries: undo });
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({ method: 'POST', body: expect.objectContaining({ id: hex(remap[id]) }) })]);
    expect((await session(t, remap[id]))?.mirror?.eventId).toBe(hex(remap[id]));
  });

  it('backfills sessions from today on when turned on, and removes every event it made when turned off', async () => {
    const { t, cal } = await setup();
    accept();
    const past = await newSession(t, '2026-10-13');
    const today = await newSession(t, '2026-10-14', 900, 960);
    const later = await newSession(t, '2026-10-20');
    await t.mutation(api.mirror.setCalendar, { id: cal });
    await settle(t);
    expect(writes().map((w) => [w.method, w.body.id]).sort()).toEqual([['POST', hex(today)], ['POST', hex(later)]].sort());
    expect((await session(t, past))?.mirror).toBeUndefined();

    calls.length = 0;
    await t.mutation(api.mirror.setCalendar, { id: null });
    await settle(t);
    expect(writes().map((w) => [w.method, w.url.pathname.split('/').pop()]).sort()).toEqual([['DELETE', hex(later)], ['DELETE', hex(today)]].sort());
    expect((await session(t, today))?.mirror).toBeUndefined();
    expect((await session(t, later))?.mirror).toBeUndefined();
  });

  it('keeps one session off the calendar when asked, and puts it back', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await newSession(t);
    await settle(t);
    calls.length = 0;
    await t.mutation(api.sessions.update, { id, unmirrored: true });
    await settle(t);
    expect(writes().map((w) => w.method)).toEqual(['DELETE']);
    expect(await session(t, id)).toMatchObject({ unmirrored: true });
    expect((await session(t, id))?.mirror).toBeUndefined();

    calls.length = 0;
    await t.mutation(api.sessions.move, { id, day: '2026-10-16', start: 600, end: 660 });
    await settle(t);
    expect(writes()).toHaveLength(0);

    routes = [];
    google('POST', EVENTS, fail(409, 'The requested identifier already exists.'));
    google('PATCH', EVENTS, echo);
    await t.mutation(api.sessions.update, { id, unmirrored: false });
    await settle(t);
    expect(writes().map((w) => [w.method, w.body.status])).toEqual([['POST', 'confirmed'], ['PATCH', 'confirmed']]);
    expect((await session(t, id))?.unmirrored).toBeUndefined();
    expect((await session(t, id))?.mirror?.eventId).toBe(hex(id));
  });

  it('leaves the session op alone when Google fails, and the next edit tries again', async () => {
    const { t, cal } = await setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    google('POST', EVENTS, fail(500, 'Backend Error'));
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await newSession(t);
    await settle(t);
    expect(await session(t, id)).toMatchObject({ day: '2026-10-15', start: 600 });
    expect((await session(t, id))?.mirror).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/Couldn't mirror session .*Backend Error/));

    routes = [];
    accept();
    calls.length = 0;
    await t.mutation(api.sessions.move, { id, day: '2026-10-15', start: 630, end: 690 });
    await settle(t);
    expect(writes().map((w) => w.method)).toEqual(['POST']);
    expect((await session(t, id))?.mirror?.eventId).toBe(hex(id));
  });

  it('never syncs its own session events back into kepler', async () => {
    const { t, conn } = await setup();
    const own = { id: 'abc', summary: 'Website', status: 'confirmed', start: { dateTime: '2026-10-15T10:00:00-04:00' }, end: { dateTime: '2026-10-15T11:00:00-04:00' }, extendedProperties: { private: { keplerSession: 's1' } } };
    const real = { ...own, id: 'real', summary: 'Design review', extendedProperties: undefined };
    expect(toEvent(own, 'America/New_York')).toBeNull();
    google('GET', /calendarList/, () => ({ items: [{ id: 'me@example.com', summary: 'Mara', backgroundColor: '#4285f4', primary: true, accessRole: 'owner', timeZone: 'America/New_York' }] }));
    google('GET', EVENTS, () => ({ items: [own, real] }));
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect((await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' })).map((e) => e.title)).toEqual(['Design review']);
  });
});

describe('a draft session from the calendar', () => {
  const draft = async (t: T) => (await t.mutation(api.sessions.create, { day: '2026-10-15', start: 600, end: 660, draft: true })).sessionId!;

  it('stays off Google while it is a draft, and is created there once when kept', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await draft(t);
    await t.mutation(api.sessions.rename, { id, title: 'Design review' });
    await t.mutation(api.sessions.move, { id, day: '2026-10-15', start: 600, end: 720 });
    await settle(t);
    expect(writes()).toHaveLength(0);
    expect(await session(t, id)).toMatchObject({ draft: true, title: 'Design review' });
    expect((await session(t, id))?.mirror).toBeUndefined();

    await t.mutation(api.sessions.keep, { id });
    await t.mutation(api.sessions.keep, { id });
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({ id: hex(id), summary: 'Design review', end: at('2026-10-15T16:00:00Z') }),
    })]);
    expect((await session(t, id))?.draft).toBeUndefined();
    expect((await session(t, id))?.mirror?.eventId).toBe(hex(id));

    calls.length = 0;
    await t.mutation(api.sessions.update, { id, title: 'Design review v2' });
    await settle(t);
    expect(writes().map((w) => [w.method, w.body.summary])).toEqual([['PATCH', 'Design review v2']]);
  });

  it('never reaches Google when it is discarded', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await draft(t);
    await settle(t);
    await t.mutation(api.sessions.remove, { id });
    await settle(t);
    expect(calls).toHaveLength(0);
    expect(await session(t, id)).toBeNull();
  });

  it('stays off Google when its toggle is turned off before it is kept, and goes on when turned back on', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await draft(t);
    await t.mutation(api.sessions.update, { id, unmirrored: true });
    await t.mutation(api.sessions.keep, { id });
    await settle(t);
    expect(writes()).toHaveLength(0);

    await t.mutation(api.sessions.update, { id, unmirrored: false });
    await settle(t);
    expect(writes().map((w) => [w.method, w.body.id])).toEqual([['POST', hex(id)]]);
  });

  it('goes to the calendar picked after it was kept, and is skipped by a backfill while it is a draft', async () => {
    const { t, cal } = await setup();
    accept();
    const id = await draft(t);
    await t.mutation(api.mirror.setCalendar, { id: cal });
    await settle(t);
    expect(writes()).toHaveLength(0);

    await t.mutation(api.mirror.setCalendar, { id: null });
    await t.mutation(api.sessions.keep, { id });
    await t.mutation(api.mirror.setCalendar, { id: cal });
    await settle(t);
    expect(writes().map((w) => [w.method, w.body.id])).toEqual([['POST', hex(id)]]);
  });

  it('stays kept when an edit made while it was a draft is undone', async () => {
    const { t, cal } = await setup();
    accept();
    await t.mutation(api.mirror.setCalendar, { id: cal });
    const id = await draft(t);
    const { undo } = await t.mutation(api.sessions.move, { id, day: '2026-10-15', start: 600, end: 720 });
    await t.mutation(api.sessions.keep, { id });
    await settle(t);
    calls.length = 0;
    await t.mutation(api.undo.restore, { entries: undo });
    await settle(t);
    expect(writes()).toEqual([expect.objectContaining({ method: 'PATCH', body: expect.objectContaining({ end: at('2026-10-15T15:00:00Z') }) })]);
    expect(await session(t, id)).toMatchObject({ end: 660, mirror: expect.objectContaining({ eventId: hex(id) }) });
    expect((await session(t, id))?.draft).toBeUndefined();
  });
});
