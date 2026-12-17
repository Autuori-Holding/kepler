// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { integrationTables } from './integrationsSchema';
import base from './schema';
import { openToken } from './tokens';
import { sealedBefore } from './sealed.fixture';

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-10-14T18:00:00Z');
const EDIT = 'openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events';
const READ = 'openid email https://www.googleapis.com/auth/calendar.readonly';

interface Call { method: string; url: URL; body: any; auth: string | null }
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
    calls.push({ method, url, body: init?.body ? (String(init.body).startsWith('{') ? JSON.parse(String(init.body)) : String(init.body)) : undefined, auth: new Headers(init?.headers).get('Authorization') });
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
});

const google = (method: string, re: RegExp, route: Route) => routes.push([method, re, route]);
const fail = (status: number, message: string) => () => new Response(JSON.stringify({ error: { message } }), { status });
const writes = () => calls.filter((c) => c.method !== 'GET' && !c.url.href.includes('oauth2'));

/** Google echoes the event back with the fields Kepler sent applied. */
const echo = (id: string, base: object = {}) => (_: URL, init?: RequestInit) => ({ id, status: 'confirmed', htmlLink: `https://calendar.google.com/${id}`, summary: id, ...base, ...JSON.parse(String(init?.body)) });

async function setup(opts: { scope?: string; role?: string; expiresAt?: number } = {}) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const conn = await ctx.db.insert('connections', {
      provider: 'google', accountId: 'g', label: 'mara@example.com', status: 'active', accessToken: await sealedBefore('old-access'), refreshToken: await sealedBefore('the-refresh'),
      expiresAt: opts.expiresAt ?? NOW + 3_600_000, scope: opts.scope ?? EDIT, meta: { timeZone: 'America/New_York' }, createdAt: NOW,
    });
    const cal = await ctx.db.insert('calendars', { connectionId: conn, calendarId: 'me@example.com', name: 'Mara', color: '#4285f4', enabled: true, primary: true, accessRole: opts.role ?? 'owner' });
    const holidays = await ctx.db.insert('calendars', { connectionId: conn, calendarId: 'holidays', name: 'Holidays', color: '#0b8043', enabled: true, primary: false, accessRole: 'reader' });
    const ev = await ctx.db.insert('events', {
      connectionId: conn, calendarId: 'me@example.com', eventId: 'ev1', title: 'Design review', allDay: false,
      start: Date.parse('2026-10-15T16:00:00Z'), end: Date.parse('2026-10-15T17:00:00Z'), day: '2026-10-15', endDay: '2026-10-15',
    });
    const trip = await ctx.db.insert('events', {
      connectionId: conn, calendarId: 'me@example.com', eventId: 'trip', title: 'Trip', allDay: true,
      start: Date.parse('2026-10-20T04:00:00Z'), end: Date.parse('2026-10-22T04:00:00Z'), day: '2026-10-20', endDay: '2026-10-21',
    });
    const holiday = await ctx.db.insert('events', {
      connectionId: conn, calendarId: 'holidays', eventId: 'thanks', title: 'Thanksgiving', allDay: true,
      start: Date.parse('2026-10-12T04:00:00Z'), end: Date.parse('2026-10-13T04:00:00Z'), day: '2026-10-12', endDay: '2026-10-12',
    });
    return { conn, cal, holidays, ev, trip, holiday };
  });
  return { t, ...ids };
}

const row = (t: ReturnType<typeof convexTest>, id: Id<'events'>) => t.run((ctx) => ctx.db.get(id));
const settle = (t: ReturnType<typeof convexTest>) => t.finishAllScheduledFunctions(vi.runAllTimers);

describe('edit permissions', () => {
  it('reports which connections and calendars Kepler can edit', async () => {
    const { t, conn } = await setup();
    await t.run(async (ctx) => ctx.db.insert('connections', { provider: 'google', accountId: 'h', label: 'old@example.com', status: 'active', accessToken: await sealedBefore('x'), scope: READ, createdAt: NOW + 1 }));
    const list = await t.query(api.integrations.list, {});
    expect(list.connections.map((c) => [c.label, c.canEdit])).toEqual([['mara@example.com', true], ['old@example.com', false]]);
    expect(list.calendars.map((c) => [c.name, c.writable])).toEqual([['Mara', true], ['Holidays', false]]);
    const range = await t.query(api.events.range, { from: '2026-10-12', to: '2026-10-21' });
    expect(range.map((e) => [e.title, e.editable])).toEqual([['Thanksgiving', false], ['Design review', true], ['Trip', true]]);
    expect(JSON.stringify(list)).not.toMatch(/access|refresh|"scope"/);
    expect(list.connections[0]._id).toBe(conn);
  });

  it('reconnecting with the events box ticked upgrades the same read-only account', async () => {
    let granted = READ;
    google('POST', /oauth2\.googleapis\.com\/token/, () => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: granted }));
    google('GET', /userinfo/, () => ({ sub: 'g', email: 'mara@example.com' }));
    google('GET', /calendarList/, () => ({ items: [] }));
    const t = convexTest(schema, modules);
    const connect = async () => {
      const state = new URL((await t.mutation(api.integrations.startConnect, { provider: 'google' })).url).searchParams.get('state')!;
      expect((await t.fetch(`/oauth/google/callback?code=c&state=${state}`)).status).toBe(200);
      await settle(t);
      return (await t.query(api.integrations.list, {})).connections;
    };
    expect((await connect()).map((c) => c.canEdit)).toEqual([false]);
    granted = EDIT;
    expect((await connect()).map((c) => c.canEdit)).toEqual([true]);
  });

  it('refuses edits on reader calendars and on connections without the events scope, without calling Google', async () => {
    const reader = await setup();
    await expect(reader.t.action(api.events.update, { id: reader.holiday, title: 'Mine now' })).rejects.toThrow(/Holidays is read-only/);
    await expect(reader.t.mutation(api.events.remove, { id: reader.holiday })).rejects.toThrow(/read-only/);
    await expect(reader.t.action(api.events.create, { calendar: reader.holidays, title: 'x', start: NOW, end: NOW + 3_600_000 })).rejects.toThrow(/read-only/);

    const old = await setup({ scope: READ });
    await expect(old.t.action(api.events.update, { id: old.ev, start: NOW, end: NOW + 3_600_000 })).rejects.toThrow(/Reconnect mara@example.com in Settings to edit its events/);
    expect((await old.t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' }))[0]).toMatchObject({ title: 'Design review', editable: false });
    expect(await row(old.t, old.ev)).toMatchObject({ start: Date.parse('2026-10-15T16:00:00Z') });
    expect(calls).toHaveLength(0);
  });
});

describe('events.update', () => {
  it('moves a timed event: the row moves first, then Google gets a PATCH and its copy is saved', async () => {
    const { t, ev } = await setup();
    const start = Date.parse('2026-10-16T15:30:00Z'), end = Date.parse('2026-10-16T16:30:00Z');
    google('PATCH', /calendars\/me%40example\.com\/events\/ev1$/, async (url, init) => {
      expect(await row(t, ev)).toMatchObject({ start, end, day: '2026-10-16' });
      return echo('ev1', { summary: 'Design review', updated: '2026-10-14T18:00:00Z' })(url, init);
    });
    await t.action(api.events.update, { id: ev, start, end });
    expect(writes()).toEqual([expect.objectContaining({
      method: 'PATCH',
      auth: 'Bearer old-access',
      body: { start: { dateTime: '2026-10-16T15:30:00.000Z', timeZone: 'America/New_York' }, end: { dateTime: '2026-10-16T16:30:00.000Z', timeZone: 'America/New_York' } },
    })]);
    expect(await row(t, ev)).toMatchObject({ title: 'Design review', start, end, day: '2026-10-16', endDay: '2026-10-16', url: 'https://calendar.google.com/ev1' });
  });

  it('renames, and moves all-day events by whole days', async () => {
    const { t, ev, trip } = await setup();
    google('PATCH', /events\/ev1$/, echo('ev1', { start: { dateTime: '2026-10-15T16:00:00Z' }, end: { dateTime: '2026-10-15T17:00:00Z' } }));
    google('PATCH', /events\/trip$/, echo('trip', { summary: 'Trip' }));
    await t.action(api.events.update, { id: ev, title: '  Crit  ' });
    expect(writes()[0].body).toEqual({ summary: 'Crit' });
    expect(await row(t, ev)).toMatchObject({ title: 'Crit', start: Date.parse('2026-10-15T16:00:00Z') });

    await t.action(api.events.update, { id: trip, day: '2026-10-24' });
    expect(writes()[1].body).toEqual({ start: { date: '2026-10-24' }, end: { date: '2026-10-26' } });
    expect(await row(t, trip)).toMatchObject({ allDay: true, day: '2026-10-24', endDay: '2026-10-25', start: Date.parse('2026-10-24T04:00:00Z') });
    await expect(t.action(api.events.update, { id: trip, start: NOW, end: NOW + 1 })).rejects.toThrow(/All-day events move by day/);
  });

  it('edits only the one instance of a recurring event', async () => {
    const { t, conn } = await setup();
    const id = await t.run((ctx) => ctx.db.insert('events', {
      connectionId: conn, calendarId: 'me@example.com', eventId: 'standup_20261015T153000Z', title: 'Standup', allDay: false,
      start: Date.parse('2026-10-15T15:30:00Z'), end: Date.parse('2026-10-15T15:45:00Z'), day: '2026-10-15', endDay: '2026-10-15',
    }));
    google('PATCH', /events\/standup_20261015T153000Z$/, echo('standup_20261015T153000Z', { recurringEventId: 'standup', start: { dateTime: '2026-10-15T15:30:00Z' }, end: { dateTime: '2026-10-15T15:45:00Z' } }));
    await t.action(api.events.update, { id, title: 'Standup (moved)' });
    expect(writes().map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['PATCH /calendar/v3/calendars/me%40example.com/events/standup_20261015T153000Z']);
  });

  it('puts the row back and reports a short error when Google refuses', async () => {
    const { t, ev } = await setup();
    google('PATCH', /events\/ev1$/, fail(403, 'You need to have writer access to this calendar.'));
    await expect(t.action(api.events.update, { id: ev, start: NOW, end: NOW + 3_600_000 })).rejects.toThrow(/Google Calendar didn’t allow this change · You need to have writer access/);
    expect(await row(t, ev)).toMatchObject({ start: Date.parse('2026-10-15T16:00:00Z'), end: Date.parse('2026-10-15T17:00:00Z'), day: '2026-10-15' });
    expect((await row(t, ev))?.heldUntil).toBeUndefined();

    routes = [];
    google('PATCH', /events\/ev1$/, fail(403, 'Request had insufficient authentication scopes.'));
    await expect(t.action(api.events.update, { id: ev, title: 'x' })).rejects.toThrow(/Reconnect Google in Settings to edit events/);
    expect((await row(t, ev))?.title).toBe('Design review');
  });

  it('refreshes an expired token before writing and keeps the new token', async () => {
    const { t, ev, conn } = await setup({ expiresAt: NOW - 1 });
    google('POST', /oauth2\.googleapis\.com\/token/, (_, init) => {
      expect(new URLSearchParams(String(init?.body)).get('grant_type')).toBe('refresh_token');
      return { access_token: 'fresh', expires_in: 3600, scope: EDIT };
    });
    google('PATCH', /events\/ev1$/, echo('ev1', { start: { dateTime: '2026-10-15T16:00:00Z' }, end: { dateTime: '2026-10-15T17:00:00Z' } }));
    await t.action(api.events.update, { id: ev, title: 'Fresh' });
    expect(writes()[0].auth).toBe('Bearer fresh');
    const stored = (await t.run((ctx) => ctx.db.get(conn)))!;
    expect(stored).toMatchObject({ expiresAt: NOW + 3_600_000, scope: EDIT });
    expect(await openToken(stored.accessToken, { table: 'connections', field: 'accessToken', id: conn })).toBe('fresh');
  });
});

describe('events.create', () => {
  it('inserts on Google and keeps Google’s id', async () => {
    const { t, cal } = await setup();
    const start = Date.parse('2026-10-16T20:00:00Z'), end = Date.parse('2026-10-16T21:00:00Z');
    google('POST', /calendars\/me%40example\.com\/events$/, echo('new1'));
    const { id } = await t.action(api.events.create, { calendar: cal, title: 'Coffee', start, end });
    expect(writes()).toEqual([expect.objectContaining({
      method: 'POST',
      body: { summary: 'Coffee', start: { dateTime: '2026-10-16T20:00:00.000Z', timeZone: 'America/New_York' }, end: { dateTime: '2026-10-16T21:00:00.000Z', timeZone: 'America/New_York' }, reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] } },
    })]);
    expect(await row(t, id)).toMatchObject({ eventId: 'new1', title: 'Coffee', start, end, day: '2026-10-16', url: 'https://calendar.google.com/new1' });
    expect((await t.query(api.events.range, { from: '2026-10-16', to: '2026-10-16' })).find((e) => e._id === id)).toMatchObject({ editable: true, calendar: cal });

    google('POST', /calendars\/me%40example\.com\/events$/, echo('new2'));
    routes.reverse();
    const allDay = await t.action(api.events.create, { calendar: cal, title: 'Off', start: Date.parse('2026-10-23T04:00:00Z'), end: Date.parse('2026-10-24T04:00:00Z'), allDay: true });
    expect(writes()[1].body).toEqual({ summary: 'Off', start: { date: '2026-10-23' }, end: { date: '2026-10-24' } });
    expect(await row(t, allDay.id)).toMatchObject({ allDay: true, day: '2026-10-23', endDay: '2026-10-23' });
  });

  it('drops the new row when Google fails', async () => {
    const { t, cal } = await setup();
    google('POST', /events$/, fail(500, 'Backend Error'));
    await expect(t.action(api.events.create, { calendar: cal, title: 'Coffee', start: NOW, end: NOW + 3_600_000 })).rejects.toThrow('Google Calendar 500: Backend Error');
    expect(await t.run((ctx) => ctx.db.query('events').collect())).toHaveLength(3);
  });
});

describe('events.remove', () => {
  it('hides at once, can be undone, and deletes from Google after the undo window', async () => {
    const { t, ev } = await setup();
    google('DELETE', /events\/ev1$/, () => null);
    const titles = async () => (await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' })).map((e) => e.title);

    await t.mutation(api.events.remove, { id: ev });
    expect(await titles()).toEqual([]);
    await t.mutation(api.events.restore, { id: ev });
    expect(await titles()).toEqual(['Design review']);
    await settle(t);
    expect(writes()).toHaveLength(0);

    await t.mutation(api.events.remove, { id: ev });
    await settle(t);
    expect(writes().map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['DELETE /calendar/v3/calendars/me%40example.com/events/ev1']);
    expect(await titles()).toEqual([]);
    await expect(t.mutation(api.events.restore, { id: ev })).rejects.toThrow(/Already deleted/);
  });

  it('brings the event back when Google refuses the delete', async () => {
    const { t, ev } = await setup();
    google('DELETE', /events\/ev1$/, fail(403, 'Forbidden'));
    await t.mutation(api.events.remove, { id: ev });
    await settle(t);
    expect(await row(t, ev)).toMatchObject({ title: 'Design review' });
    expect((await row(t, ev))?.deleted).toBeUndefined();
  });
});

describe('event details', () => {
  const syncWith = (items: () => object[]) => {
    google('GET', /calendarList/, () => ({ items: [{ id: 'me@example.com', summary: 'Mara', backgroundColor: '#4285f4', primary: true, timeZone: 'America/New_York', accessRole: 'owner' }] }));
    google('GET', /calendars\/me%40example\.com\/events\?/, () => ({ items: items() }));
  };
  const review = (extra: object = {}) => ({
    id: 'ev1', summary: 'Design review', start: { dateTime: '2026-10-15T16:00:00Z' }, end: { dateTime: '2026-10-15T17:00:00Z' },
    organizer: { email: 'kai@example.com', displayName: 'Kai Moreau' },
    attendees: [{ email: 'kai@example.com', displayName: 'Kai Moreau', organizer: true, responseStatus: 'accepted' }, { email: 'mara@example.com', self: true, responseStatus: 'needsAction' }],
    description: 'Bring the <b>mockups</b>',
    ...extra,
  });
  const detailRows = (t: ReturnType<typeof convexTest>) => t.run((ctx) => ctx.db.query('eventDetails').collect());

  it('saves guests, organizer and notes beside the event and serves them by id, outside events:range', async () => {
    const { t, ev, conn } = await setup();
    syncWith(() => [review()]);
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await t.query(api.events.details, { id: ev })).toEqual({
      description: 'Bring the mockups',
      organizer: { name: 'Kai Moreau', email: 'kai@example.com' },
      guests: [{ name: 'Kai Moreau', email: 'kai@example.com', rsvp: 'yes', organizer: true }, { email: 'mara@example.com', rsvp: 'waiting', self: true }],
    });
    const [range] = await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' });
    expect(JSON.stringify(range)).not.toMatch(/mockups|kai@example|detail/);
    expect(await t.query(api.events.details, { id: 'nope' })).toBeNull();
  });

  it('rewrites the details only when they change, and drops them with the event', async () => {
    const { t, ev, conn } = await setup();
    let item = review();
    syncWith(() => [item]);
    await t.action(internal.integrations.syncConnection, { id: conn });
    const [first] = await detailRows(t);
    const firstEvent = await row(t, ev);

    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await detailRows(t)).toEqual([first]);
    expect(await row(t, ev)).toEqual(firstEvent);

    item = review({ attendees: [{ email: 'kai@example.com', organizer: true, responseStatus: 'accepted' }, { email: 'mara@example.com', self: true, responseStatus: 'accepted' }] });
    await t.action(internal.integrations.syncConnection, { id: conn });
    const [second] = await detailRows(t);
    expect(second._id).toBe(first._id);
    expect(second.guests?.map((g: { rsvp: string }) => g.rsvp)).toEqual(['yes', 'yes']);
    expect((await row(t, ev))?.detail).not.toBe(firstEvent?.detail);

    item = review({ organizer: { email: 'mara@example.com', self: true }, attendees: undefined, description: undefined });
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await detailRows(t)).toEqual([]);
    expect((await row(t, ev))?.detail).toBeUndefined();

    item = review();
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await detailRows(t)).toHaveLength(1);
    syncWith(() => []);
    routes = routes.slice(-2);
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await row(t, ev)).toBeNull();
    expect(await detailRows(t)).toEqual([]);
  });

  it('writes the details again after an edit replaced the row, and removes them when the account is disconnected', async () => {
    const { t, ev, conn } = await setup();
    syncWith(() => [review()]);
    google('PATCH', /events\/ev1$/, echo('ev1', review()));
    await t.action(internal.integrations.syncConnection, { id: conn });
    await t.action(api.events.update, { id: ev, title: 'Design review v2' });
    expect((await row(t, ev))?.detail).toBeUndefined();
    vi.setSystemTime(NOW + 2 * 60_000);
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect((await row(t, ev))?.detail).toBeTruthy();
    expect(await t.query(api.events.details, { id: ev })).toMatchObject({ description: 'Bring the mockups' });

    await t.mutation(api.integrations.disconnect, { id: conn });
    expect(await detailRows(t)).toEqual([]);
  });
});

describe('sync after an edit', () => {
  const syncWith = (items: () => object[]) => {
    google('GET', /calendarList/, () => ({ items: [
      { id: 'me@example.com', summary: 'Mara', backgroundColor: '#4285f4', primary: true, timeZone: 'America/New_York', accessRole: 'owner' },
      { id: 'holidays', summary: 'Holidays', backgroundColor: '#0b8043', timeZone: 'America/New_York', accessRole: 'reader' },
    ] }));
    google('GET', /calendars\/me%40example\.com\/events\?/, () => ({ items: items() }));
    google('GET', /calendars\/holidays\/events\?/, () => ({ items: [{ id: 'thanks', summary: 'Thanksgiving', start: { date: '2026-10-12' }, end: { date: '2026-10-13' } }] }));
  };
  const at = (iso: string) => ({ dateTime: iso });

  it('keeps the edited time when a sync that asked Google earlier lands, then follows Google again', async () => {
    const { t, ev, conn } = await setup();
    let googleHas = [{ id: 'ev1', summary: 'Design review', start: at('2026-10-15T16:00:00Z'), end: at('2026-10-15T17:00:00Z') }];
    syncWith(() => googleHas);
    google('PATCH', /events\/ev1$/, echo('ev1', { summary: 'Design review' }));
    const start = Date.parse('2026-10-15T19:00:00Z'), end = Date.parse('2026-10-15T20:00:00Z');

    // A sync asks Google first, the edit lands while it runs, then the sync saves its stale copy.
    await t.action(api.events.update, { id: ev, start, end });
    await t.mutation(internal.integrations.saveEvents, {
      id: conn, calendarId: 'me@example.com', fetchedAt: NOW - 1000,
      events: [{ eventId: 'ev1', title: 'Design review', start: Date.parse('2026-10-15T16:00:00Z'), end: Date.parse('2026-10-15T17:00:00Z'), allDay: false, day: '2026-10-15', endDay: '2026-10-15' }],
    });
    expect(await row(t, ev)).toMatchObject({ start, end });

    // A full sync right after: Google still serves the old time from a cache, Kepler keeps the edit.
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await row(t, ev)).toMatchObject({ start, end });

    // Once the hold has passed, Google is the source of truth again (here someone moved it in Google).
    vi.setSystemTime(NOW + 2 * 60_000);
    googleHas = [{ id: 'ev1', summary: 'Design review', start: at('2026-10-15T21:00:00Z'), end: at('2026-10-15T22:00:00Z') }];
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await row(t, ev)).toMatchObject({ start: Date.parse('2026-10-15T21:00:00Z') });
    expect((await row(t, ev))?.heldUntil).toBeUndefined();
  });

  it('does not bring a deleted event back, and drops the tombstone on a later sync', async () => {
    const { t, ev, conn } = await setup();
    syncWith(() => [{ id: 'ev1', summary: 'Design review', start: at('2026-10-15T16:00:00Z'), end: at('2026-10-15T17:00:00Z') }]);
    google('DELETE', /events\/ev1$/, () => null);
    await t.mutation(api.events.remove, { id: ev });
    await settle(t);
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' })).toEqual([]);

    vi.setSystemTime(NOW + 5 * 60_000);
    routes = [];
    syncWith(() => []);
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await row(t, ev)).toBeNull();
  });

  it('keeps a just-created event that an earlier sync did not know about', async () => {
    const { t, cal, conn } = await setup();
    syncWith(() => []);
    google('POST', /events$/, echo('new1'));
    const { id } = await t.action(api.events.create, { calendar: cal, title: 'Coffee', start: NOW, end: NOW + 3_600_000 });
    await t.action(internal.integrations.syncConnection, { id: conn });
    expect(await row(t, id)).toMatchObject({ eventId: 'new1', title: 'Coffee' });
    expect(await t.run((ctx) => ctx.db.query('calendars').collect())).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Holidays', accessRole: 'reader' })]));
  });
});
