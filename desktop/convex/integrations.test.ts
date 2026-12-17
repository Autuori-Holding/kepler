// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { integrationTables } from './integrationsSchema';
import { commentHtml, mentions, storyText, taskGid } from './providers/asana';
import { EVENT_GUESTS, EVENT_NOTES, meetingLink, plainText, toDetails, toEvent } from './providers/google';
import { imageFiles, mutedDm, plain, replyTarget, textOf, verifiedEvent, withMentions } from './providers/slack';
import base from './schema';
import { chatEntries, groupChats } from '../src/shared/agents';
import { MARK_PETALS } from '../src/shared/agentMark';
import { flightGroups } from '../src/shared/inFlight';
import { openToken } from './tokens';
import { sealedBefore } from './sealed.fixture';
import { canvasAgent } from './canvasAgent.fixture';
import { convexOverlay } from './overlay';
import { CANVAS, CANVAS_NAME, CANVAS_ENV } from '../src/shared/canvasAgent';

vi.mock('@private/convex', async () => ({ default: { agent: (await import('./canvasAgent.fixture')).testAgent } }));

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-10-14T18:00:00Z');

type Route = (url: URL, init?: RequestInit) => unknown;
let routes: [RegExp, Route][] = [];
const calls: string[] = [];

function mockFetch(next: [RegExp, Route][]) {
  routes = next;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  calls.length = 0;
  routes = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${url.origin}${url.pathname}`);
    const hit = routes.find(([re]) => re.test(url.href));
    if (!hit) return new Response(JSON.stringify({ error: `unmocked ${url.href}` }), { status: 404 });
    const body = hit[1](url, init);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const env = () => {
  for (const p of ['GOOGLE', 'ASANA', 'SLACK']) {
    vi.stubEnv(`${p}_CLIENT_ID`, `${p.toLowerCase()}-id`);
    vi.stubEnv(`${p}_CLIENT_SECRET`, `${p.toLowerCase()}-secret`);
  }
};

const settle = (t: ReturnType<typeof convexTest>) => t.finishAllScheduledFunctions(vi.runAllTimers);
/** How an instant reads on a wall clock in a zone, by the runtime's own zone rules, so no expectation hard-codes an offset. */
const wallClock = (iso: string, tz: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));

async function connection(t: ReturnType<typeof convexTest>, provider: 'google' | 'asana' | 'slack' | typeof CANVAS, extra: Record<string, unknown> = {}) {
  return t.run(async (ctx) => ctx.db.insert('connections', {
    provider, accountId: `${provider}-acct`, label: `${provider}@example.com`, status: 'active', accessToken: await sealedBefore('secret-access'),
    refreshToken: await sealedBefore('secret-refresh'), createdAt: NOW, ...(provider === CANVAS ? { agent: canvasAgent() } : {}), ...extra,
  } as never)) as Promise<Id<'connections'>>;
}

const gEvent = (id: string, start: object, end: object, extra: object = {}) => ({ id, summary: id, start, end, htmlLink: `https://calendar.google.com/${id}`, status: 'confirmed', ...extra });

describe('integrations.list', () => {
  it('reports configured providers and never returns tokens', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'gid');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'gsecret');
    vi.stubEnv('ASANA_CLIENT_ID', 'only-id');
    const t = convexTest(schema, modules);
    const id = await connection(t, 'google', { meta: { email: 'a@b.c' }, scope: 'calendar', expiresAt: NOW });
    await t.run((ctx) => ctx.db.insert('calendars', { connectionId: id, calendarId: 'primary@x', name: 'Mara', color: '#4285f4', enabled: true, primary: true }));
    const r = await t.query(api.integrations.list, {});
    expect(r.providers).toEqual([
      { provider: 'google', configured: true },
      { provider: 'asana', configured: false },
      { provider: 'slack', configured: false },
      { provider: CANVAS, configured: false },
    ]);
    expect(r.connections).toEqual([{ _id: id, provider: 'google', label: 'google@example.com', status: 'active', canEdit: false }]);
    expect(r.calendars[0]).toMatchObject({ connectionId: id, calendarId: 'primary@x', enabled: true, primary: true });
    expect(JSON.stringify(r)).not.toMatch(/secret|accessToken|refreshToken|scope|meta/);
  });
});

describe('oauth state', () => {
  const googleConnect = (scope = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar.readonly'): [RegExp, Route][] => [
    [/oauth2\.googleapis\.com\/token/, (_, init) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('code')).toBe('the-code');
      expect(body.get('redirect_uri')).toBe('https://example.convex.site/oauth/google/callback');
      return { access_token: 'g-access', refresh_token: 'g-refresh', expires_in: 3600, scope };
    }],
    [/openidconnect\.googleapis\.com\/v1\/userinfo/, () => ({ sub: '123', email: 'mara@example.com' })],
    [/calendarList/, () => ({ items: [] })],
  ];

  it('builds the consent URL and accepts a fresh state exactly once', async () => {
    env();
    mockFetch(googleConnect());
    const t = convexTest(schema, modules);
    const { url } = await t.mutation(api.integrations.startConnect, { provider: 'google' });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'google-id', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', response_type: 'code',
      scope: 'openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events',
      redirect_uri: 'https://example.convex.site/oauth/google/callback',
    });
    const state = u.searchParams.get('state')!;
    expect(state).toMatch(/^[0-9a-f]{48}$/);

    const ok = await t.fetch(`/oauth/google/callback?code=the-code&state=${state}`);
    expect(ok.status).toBe(200);
    const okHtml = await ok.text();
    expect(okHtml).toContain('<h1>Connected. You can close this tab.</h1><p>Google Calendar is syncing to kepler.</p>');
    expect(okHtml).not.toMatch(/[\u2013\u2014]/);
    expect(okHtml).not.toMatch(/border-radius:50%/);
    expect(okHtml).toContain(`<main><svg class="mark" viewBox="0 0 16 16" width="16.45" height="15" aria-hidden="true">${MARK_PETALS.map((p) => `<path d="${p.d}"/>`).join('')}</svg><h1>`);
    expect(okHtml).toContain('.mark{display:block;fill:var(--acc);');
    expect(okHtml).toContain('--acc:#E44DE4}');
    expect(okHtml).toContain('--acc:#FF6FFF}}');
    await settle(t);
    const list = await t.query(api.integrations.list, {});
    expect(list.connections).toMatchObject([{ provider: 'google', label: 'mara@example.com', status: 'active' }]);
    expect(list.connections[0].lastSyncAt).toBe(NOW);

    const again = await t.fetch(`/oauth/google/callback?code=the-code&state=${state}`);
    expect(again.status).toBe(400);
    const againHtml = await again.text();
    expect(againHtml).toContain('expired or was already used');
    expect(againHtml).toContain('<main><svg class="mark"');
    expect(againHtml).toContain('.mark{display:block;fill:#eb5757;');
    expect(againHtml).not.toMatch(/[\u2013\u2014]/);
    expect(await t.run((ctx) => ctx.db.query('oauthStates').collect())).toHaveLength(0);
  });

  it('signs in to Google, Asana and Slack with PKCE, Slack only once SLACK_PKCE is on', async () => {
    env();
    const verifiers: Record<string, string | null> = {};
    const s256 = async (v: string) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const verifier = (name: string) => (_: URL, init?: RequestInit) => void (verifiers[name] = new URLSearchParams(String(init?.body)).get('code_verifier'));
    mockFetch([
      [/oauth2\.googleapis\.com\/token/, (u, init) => (verifier('google')(u, init), { access_token: 'g-access', refresh_token: 'g-refresh', expires_in: 3600, scope: 'openid https://www.googleapis.com/auth/calendar.readonly' })],
      [/openidconnect\.googleapis\.com\/v1\/userinfo/, () => ({ sub: '123', email: 'mara@example.com' })],
      [/app\.asana\.com\/-\/oauth_token/, (u, init) => (verifier('asana')(u, init), { access_token: 'a-access', refresh_token: 'a-refresh', expires_in: 3600 })],
      [/app\.asana\.com\/api\/1\.0\/users\/me/, () => ({ data: { gid: '42', name: 'Mara', email: 'mara@example.com', workspaces: [{ gid: '1', name: 'Acme' }] } })],
      [/slack\.com\/api\/oauth\.v2\.access/, (u, init) => (verifier('slack')(u, init), { ok: true, team: { id: 'T1', name: 'Acme' }, authed_user: { id: 'U1', access_token: 'xoxp-1', scope: 'search:read' } })],
    ]);
    const t = convexTest(schema, modules);
    const connect = async (provider: 'google' | 'asana' | 'slack') => {
      const u = new URL((await t.mutation(api.integrations.startConnect, { provider })).url);
      expect((await t.fetch(`/oauth/${provider}/callback?code=the-code&state=${u.searchParams.get('state')}`)).status).toBe(200);
      return u.searchParams;
    };
    for (const provider of ['google', 'asana'] as const) {
      const q = await connect(provider);
      expect(q.get('code_challenge_method')).toBe('S256');
      expect(verifiers[provider]).toMatch(/^[\w-]{64}$/);
      expect(await s256(verifiers[provider]!)).toBe(q.get('code_challenge'));
    }
    const plainSlack = await connect('slack');
    expect([plainSlack.get('code_challenge'), verifiers.slack]).toEqual([null, null]);
    vi.stubEnv('SLACK_PKCE', '1');
    const slack = await connect('slack');
    expect(await s256(verifiers.slack!)).toBe(slack.get('code_challenge'));
  });

  it('refuses a Google connection when the calendar box was left unticked', async () => {
    env();
    mockFetch(googleConnect('openid https://www.googleapis.com/auth/userinfo.email'));
    const t = convexTest(schema, modules);
    const state = new URL((await t.mutation(api.integrations.startConnect, { provider: 'google' })).url).searchParams.get('state')!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await t.fetch(`/oauth/google/callback?code=the-code&state=${state}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Something went wrong. Try again from Kepler settings.');
    expect(warn.mock.calls.flat().join(' ')).toContain('Calendar access wasn');
    expect((await t.query(api.integrations.list, {})).connections).toHaveLength(0);
    warn.mockRestore();
  });

  it('rejects unknown, expired and cross-provider states, and reconnecting reuses the account', async () => {
    env();
    mockFetch(googleConnect());
    const t = convexTest(schema, modules);
    expect((await t.fetch('/oauth/google/callback?code=the-code&state=nope')).status).toBe(400);

    const stateOf = async (provider: 'google' | 'slack') => new URL((await t.mutation(api.integrations.startConnect, { provider })).url).searchParams.get('state')!;
    const stale = await stateOf('google');
    vi.setSystemTime(NOW + 16 * 60_000);
    expect((await t.fetch(`/oauth/google/callback?code=the-code&state=${stale}`)).status).toBe(400);

    const slackState = await stateOf('slack');
    expect((await t.fetch(`/oauth/google/callback?code=the-code&state=${slackState}`)).status).toBe(400);

    const denied = await stateOf('google');
    const res = await t.fetch(`/oauth/google/callback?error=access_denied&state=${denied}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Access was not granted');

    for (let i = 0; i < 2; i++) {
      const s = await stateOf('google');
      expect((await t.fetch(`/oauth/google/callback?code=the-code&state=${s}`)).status).toBe(200);
    }
    await settle(t);
    expect((await t.query(api.integrations.list, {})).connections).toHaveLength(1);
    expect(calls.filter((c) => c.includes('oauth2.googleapis.com/token'))).toHaveLength(2);
  });

  it('refuses to start when the provider has no credentials', async () => {
    const t = convexTest(schema, modules);
    await expect(t.mutation(api.integrations.startConnect, { provider: 'slack' })).rejects.toThrow(/Slack isn't configured/);
  });

  it('shows a failure page when the token exchange fails', async () => {
    env();
    mockFetch([[/slack\.com\/api\/oauth\.v2\.access/, () => ({ ok: false, error: 'invalid_code' })]]);
    const t = convexTest(schema, modules);
    const state = new URL((await t.mutation(api.integrations.startConnect, { provider: 'slack' })).url).searchParams.get('state')!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await t.fetch(`/oauth/slack/callback?code=bad&state=${state}`);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('Something went wrong. Try again from Kepler settings.');
    expect(html).not.toContain('invalid_code');
    expect(warn.mock.calls.flat().join(' ')).toContain('Slack: invalid_code');
    warn.mockRestore();
    expect(await t.run((ctx) => ctx.db.query('connections').collect())).toHaveLength(0);
  });
});

describe('connecting the Kepler Slack app', () => {
  const slackConnect = (user: string): [RegExp, Route][] => [
    [/slack\.com\/api\/oauth\.v2\.access/, (_, init) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('redirect_uri')).toBe('https://example.convex.site/oauth/slack/callback');
      return { ok: true, team: { id: 'T1', name: 'Acme' }, authed_user: { id: user, access_token: `xoxp-${user}`, scope: 'search:read' } };
    }],
  ];
  const connectApp = async (t: ReturnType<typeof convexTest>) => {
    const state = new URL((await t.mutation(api.integrations.startConnect, { provider: 'slack' })).url).searchParams.get('state')!;
    return t.fetch(`/oauth/slack/callback?code=the-code&state=${state}`);
  };

  it('reconnecting the same Slack user keeps one connection, and its events find it', async () => {
    env();
    mockFetch(slackConnect('U1'));
    const t = convexTest(schema, modules);
    expect((await connectApp(t)).status).toBe(200);
    expect((await connectApp(t)).status).toBe(200);
    const rows = await t.run((ctx) => ctx.db.query('connections').collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ accountId: 'T1:U1', label: 'Acme', status: 'active', meta: { userId: 'U1', teamId: 'T1' } });
    expect(await t.query(internal.slackEvents.connectionFor, { accountId: 'T1:U1' })).toMatchObject({ _id: rows[0]!._id });
    expect(await t.query(internal.slackEvents.connectionFor, { accountId: 'T1:U2' })).toBeNull();
  });

  it('events find a connection saved under an older account id for the same Slack user', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, 'slack', { accountId: 'old:U1', meta: { userId: 'U1', users: {} } });
    expect(await t.query(internal.slackEvents.connectionFor, { accountId: 'T1:U1' })).toMatchObject({ _id: id });
    expect(await t.query(internal.slackEvents.connectionFor, { accountId: 'T1:U2' })).toBeNull();
  });
});

describe('google sync', () => {
  it('mirrors calendars, keys days in the calendar zone, and removes vanished events', async () => {
    env();
    let primaryEvents: object[] = [
      gEvent('late', { dateTime: '2026-10-14T23:30:00-04:00' }, { dateTime: '2026-10-15T00:30:00-04:00' }, { hangoutLink: 'https://meet.google.com/abc', location: 'Studio' }),
      gEvent('offsite', { date: '2026-10-20' }, { date: '2026-10-22' }),
      gEvent('gone', { dateTime: '2026-10-16T10:00:00-04:00' }, { dateTime: '2026-10-16T11:00:00-04:00' }),
      gEvent('cancelled', { dateTime: '2026-10-16T12:00:00-04:00' }, { dateTime: '2026-10-16T13:00:00-04:00' }, { status: 'cancelled' }),
    ];
    mockFetch([
      [/calendarList/, () => ({ items: [
        { id: 'mara@example.com', summary: 'mara@example.com', backgroundColor: '#4285f4', primary: true, timeZone: 'America/New_York' },
        { id: 'team@group', summary: 'Team', backgroundColor: '#0b8043', timeZone: 'Europe/London' },
      ] })],
      [/calendars\/mara%40example\.com\/events/, (url) => {
        expect(url.searchParams.get('singleEvents')).toBe('true');
        expect(wallClock(url.searchParams.get('timeMin')!, 'America/New_York')).toBe('2026-09-30 00:00');
        expect(wallClock(url.searchParams.get('timeMax')!, 'America/New_York')).toBe('2026-12-14 00:00');
        return { items: primaryEvents };
      }],
      [/calendars\/team%40group\/events/, () => ({ items: [gEvent('standup', { dateTime: '2026-10-15T09:00:00-04:00' }, { dateTime: '2026-10-15T09:15:00-04:00' })] })],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'google', { expiresAt: NOW + 3_600_000 });
    await t.mutation(api.integrations.syncNow, { id });
    await settle(t);

    const list = await t.query(api.integrations.list, {});
    expect(list.calendars.map((c) => [c.name, c.enabled, c.color])).toEqual([['mara@example.com', true, '#4285f4'], ['Team', false, '#0b8043']]);
    expect(list.connections[0].color).toBe('#4285f4');
    expect(calls.some((c) => c.includes('team%40group'))).toBe(false);

    const oct14 = await t.query(api.events.range, { from: '2026-10-14', to: '2026-10-14' });
    expect(oct14).toEqual([expect.objectContaining({
      title: 'late', day: '2026-10-14', endDay: '2026-10-15', allDay: false, start: Date.parse('2026-10-15T03:30:00Z'),
      meetUrl: 'https://meet.google.com/abc', location: 'Studio', color: '#4285f4', account: 'google@example.com', calendarName: 'mara@example.com',
    })]);
    const offsite = await t.query(api.events.range, { from: '2026-10-21', to: '2026-10-21' });
    expect(offsite).toEqual([expect.objectContaining({ title: 'offsite', allDay: true, day: '2026-10-20', endDay: '2026-10-21', start: Date.parse('2026-10-20T04:00:00Z'), end: Date.parse('2026-10-22T04:00:00Z') })]);
    expect((await t.query(api.events.range, { from: '2026-10-16', to: '2026-10-16' })).map((e) => e.title)).toEqual(['gone']);

    primaryEvents = primaryEvents.filter((e) => (e as { id: string }).id !== 'gone');
    const team = list.calendars.find((c) => c.name === 'Team')!;
    await t.mutation(api.integrations.setCalendar, { id: team._id, enabled: true, color: '#ff6fff' });
    await settle(t);
    expect((await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-16' })).map((e) => [e.title, e.color])).toEqual([['late', '#4285f4'], ['standup', '#ff6fff']]);

    await t.mutation(api.integrations.setCalendar, { id: team._id, enabled: false });
    expect((await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-16' })).map((e) => e.title)).toEqual(['late']);
    expect(await t.run((ctx) => ctx.db.query('events').collect())).toHaveLength(2);
  });

  it('turns on calendars shared into the account, shows their events read-only, and keeps later choices', async () => {
    env();
    mockFetch([
      [/calendarList/, () => ({ items: [
        { id: 'me@example.com', summary: 'me@example.com', backgroundColor: '#4285f4', primary: true, selected: true, accessRole: 'owner', timeZone: 'America/New_York' },
        { id: 'mara@example.com', summary: 'mara@example.com', backgroundColor: '#0b8043', selected: true, accessRole: 'reader' },
        { id: 'holidays@group', summary: 'Holidays', backgroundColor: '#9e69af', accessRole: 'reader' },
      ] })],
      [/calendars\/me%40example\.com\/events/, () => ({ items: [] })],
      [/calendars\/mara%40example\.com\/events/, () => ({ items: [gEvent('example standup', { dateTime: '2026-10-15T09:00:00-04:00' }, { dateTime: '2026-10-15T09:30:00-04:00' })] })],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'google', { expiresAt: NOW + 3_600_000, scope: 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events' });
    await t.mutation(api.integrations.syncNow, { id });
    await settle(t);

    const list = await t.query(api.integrations.list, {});
    expect(list.calendars.map((c) => [c.name, c.enabled, c.writable])).toEqual([['me@example.com', true, true], ['Holidays', false, false], ['mara@example.com', true, false]]);
    expect(calls.some((c) => c.includes('holidays%40group'))).toBe(false);
    expect((await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' })).map((e) => [e.title, e.calendarName, e.editable])).toEqual([['example standup', 'mara@example.com', false]]);

    const shared = list.calendars.find((c) => c.name === 'mara@example.com')!;
    await t.mutation(api.integrations.setCalendar, { id: shared._id, enabled: false });
    await t.mutation(api.integrations.syncNow, { id });
    await settle(t);
    expect((await t.query(api.integrations.list, {})).calendars.find((c) => c._id === shared._id)?.enabled).toBe(false);
    expect(await t.query(api.events.range, { from: '2026-10-15', to: '2026-10-15' })).toEqual([]);
  });

  it('refreshes an expiring token before syncing, and records then clears errors', async () => {
    env();
    let fail = true;
    mockFetch([
      [/oauth2\.googleapis\.com\/token/, (_, init) => {
        expect(new URLSearchParams(String(init?.body)).get('grant_type')).toBe('refresh_token');
        return { access_token: 'fresh', expires_in: 3600 };
      }],
      [/calendarList/, (_, init) => {
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fresh');
        return fail ? new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 }) : { items: [] };
      }],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'google', { expiresAt: NOW - 1 });
    await t.mutation(api.integrations.syncNow, {});
    await settle(t);
    let c = (await t.query(api.integrations.list, {})).connections[0];
    expect(c).toMatchObject({ status: 'error', error: 'Google Calendar 429: Rate limit exceeded' });
    const stored = (await t.run((ctx) => ctx.db.get(id)))!;
    expect(stored).toMatchObject({ expiresAt: NOW + 3_600_000 });
    expect([await openToken(stored.accessToken, { table: 'connections', field: 'accessToken', id }), await openToken(stored.refreshToken!, { table: 'connections', field: 'refreshToken', id })]).toEqual(['fresh', 'secret-refresh']);

    fail = false;
    await t.mutation(internal.integrations.syncAll, {});
    await settle(t);
    c = (await t.query(api.integrations.list, {})).connections[0];
    expect(c.status).toBe('active');
    expect(c.error).toBeUndefined();
    expect(calls.filter((x) => x.includes('/token'))).toHaveLength(1);
  });
});

describe('events.range', () => {
  it('returns enabled-calendar events overlapping the day range', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, 'google');
    await t.run(async (ctx) => {
      await ctx.db.insert('calendars', { connectionId: id, calendarId: 'a', name: 'Work', color: '#111111', enabled: true, primary: true });
      await ctx.db.insert('calendars', { connectionId: id, calendarId: 'b', name: 'Hidden', color: '#222222', enabled: false, primary: false });
      const ev = (calendarId: string, eventId: string, day: string, endDay: string, start: number) =>
        ctx.db.insert('events', { connectionId: id, calendarId, eventId, title: eventId, start, end: start + 1, allDay: false, day, endDay });
      await ev('a', 'before', '2026-10-09', '2026-10-09', 1);
      await ev('a', 'spans-in', '2026-10-08', '2026-10-10', 2);
      await ev('a', 'inside', '2026-10-11', '2026-10-11', 4);
      await ev('a', 'last-day', '2026-10-12', '2026-10-12', 3);
      await ev('a', 'after', '2026-10-13', '2026-10-13', 5);
      await ev('b', 'disabled', '2026-10-11', '2026-10-11', 6);
      await ev('zzz', 'orphan', '2026-10-11', '2026-10-11', 7);
    });
    const r = await t.query(api.events.range, { from: '2026-10-10', to: '2026-10-12' });
    expect(r.map((e) => e.title)).toEqual(['spans-in', 'last-day', 'inside']);
    expect(r[0]).toMatchObject({ color: '#111111', calendarName: 'Work', account: 'google@example.com' });
    expect(Object.keys(r[0])).not.toContain('connectionId');
    await expect(t.query(api.events.range, { from: '10/10', to: '2026-10-12' })).rejects.toThrow(/YYYY-MM-DD/);
  });
});

describe('inbox', () => {
  const item = (externalId: string, createdAt: number, extra: object = {}) => ({
    externalId, kind: 'mention' as const, title: `Item ${externalId}`, body: 'Can you look?', author: 'Ana', context: '#design', url: `https://slack.com/${externalId}`, createdAt, ...extra,
  });

  it('upserts by external id, archives without resurrecting, and turns items into tasks', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.data.init, {});
    const id = await connection(t, 'slack');
    const added = await t.mutation(internal.inbox.upsert, { provider: 'slack', connectionId: id, accountId: 'T1:U1', items: [item('a', 1), item('b', 3), item('c', 2)] });
    expect(added).toBe(3);
    let list = await t.query(api.inbox.list, {});
    expect(list.map((i) => i.title)).toEqual(['Item b', 'Item c', 'Item a']);
    expect(list[0]).toMatchObject({ provider: 'slack', externalId: 'T1:U1:b', read: false, archived: false });
    expect(await t.query(api.inbox.unreadCount, {})).toBe(3);

    await t.mutation(api.inbox.setRead, { ids: [list[0]._id], read: true });
    await t.mutation(api.inbox.archive, { ids: [list[1]._id], archived: true });
    expect(await t.query(api.inbox.unreadCount, {})).toBe(1);

    const again = await t.mutation(internal.inbox.upsert, {
      provider: 'slack', connectionId: id, accountId: 'T1:U1',
      items: [item('a', 1), item('b', 99, { body: 'Edited' }), item('c', 2, { body: 'Edited too' })],
    });
    expect(again).toBe(0);
    list = await t.query(api.inbox.list, {});
    expect(list.map((i) => [i.title, i.body, i.read, i.createdAt])).toEqual([['Item b', 'Edited', true, 3], ['Item a', 'Can you look?', false, 1]]);
    const archived = await t.run((ctx) => ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').eq('externalId', 'T1:U1:c')).unique());
    expect(archived).toMatchObject({ archived: true, body: 'Can you look?' });

    const first = await t.mutation(api.inbox.toTask, { id: list[1]._id });
    expect(await t.mutation(api.inbox.toTask, { id: list[1]._id })).toEqual(first);
    const snap = await t.query(api.data.snapshot, {});
    expect(snap.tasks).toEqual([expect.objectContaining({ _id: first.taskId, title: 'Item a', link: 'https://slack.com/a', notes: 'Can you look?', status: 'todo', num: 1 })]);
    expect((await t.query(api.inbox.list, {})).find((i) => i._id === list[1]._id)).toMatchObject({ taskId: first.taskId, read: true });

    await t.mutation(api.inbox.archive, { ids: [list[0]._id], archived: true });
    await t.mutation(api.inbox.archive, { ids: [list[0]._id], archived: false });
    expect((await t.query(api.inbox.list, {})).map((i) => i.title)).toEqual(['Item b', 'Item a']);
  });
});

describe('slack and asana sync', () => {
  it('turns Slack mentions into inbox items and caches author lookups', async () => {
    env();
    let ok = false;
    const ts = (NOW - 3_600_000) / 1000;
    mockFetch([
      [/search\.messages/, (url) => {
        expect(url.searchParams.get('sort')).toBe('timestamp');
        if (!ok) return { ok: false, error: 'token_revoked' };
        if (url.searchParams.get('query') === 'is:dm -from:me') return { ok: true, messages: { matches: [
          { ts: `${ts - 30}.000300`, user: 'U2', text: 'are you around?', channel: { id: 'D1', name: 'U2', is_im: true }, permalink: 'https://x.slack.com/p3' },
          { ts: `${ts - 60}.000200`, user: 'U2', text: '<@U1> ping', channel: { id: 'D1', name: 'U2', is_im: true }, permalink: 'https://x.slack.com/p2' },
        ] } };
        expect(url.searchParams.get('query')).toBe('<@U1>');
        return { ok: true, messages: { matches: [
          { ts: `${ts}.000100`, user: 'U2', text: 'hey <@U1> can you check <https://firecrawl.dev|the hero> in <#C9|launch>? &amp; thanks', channel: { id: 'C1', name: 'design' }, permalink: 'https://x.slack.com/p1' },
          { ts: `${ts - 60}.000200`, user: 'U2', text: '<@U1> ping', channel: { id: 'D1', name: 'U2', is_im: true }, permalink: 'https://x.slack.com/p2' },
          { ts: `${(NOW - 20 * 86_400_000) / 1000}`, user: 'U2', text: '<@U1> old', channel: { id: 'C1', name: 'design' }, permalink: 'https://x.slack.com/old' },
        ] } };
      }],
      [/users\.info/, (url) => ({ ok: true, user: { name: url.searchParams.get('user'), profile: { display_name: url.searchParams.get('user') === 'U1' ? 'mara' : 'ana', image_48: 'https://a/48.png' } } })],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'slack', { meta: { userId: 'U1', teamId: 'T1' }, accountId: 'T1:U1' });
    await t.action(internal.integrations.syncConnection, { id });
    expect((await t.query(api.integrations.list, {})).connections[0]).toMatchObject({ status: 'error', error: 'Slack search.messages: token_revoked' });

    ok = true;
    await t.action(internal.integrations.syncConnection, { id });
    await t.action(internal.integrations.syncConnection, { id });
    expect((await t.query(api.integrations.list, {})).connections[0]).toMatchObject({ status: 'active', lastSyncAt: NOW });
    const list = await t.query(api.inbox.list, {});
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      kind: 'mention', author: 'ana', authorAvatar: 'https://a/48.png', context: '#design', url: 'https://x.slack.com/p1',
      body: 'hey @mara can you check <https://firecrawl.dev|the hero> in #launch? & thanks', createdAt: NOW - 3_600_000,
    });
    expect(list[1]).toMatchObject({ kind: 'dm', externalId: 'T1:U1:D1:dm', context: 'Direct message', body: 'are you around?', url: 'https://x.slack.com/p3' });
    expect(calls.filter((c) => c.includes('users.info'))).toHaveLength(2);
  });

  it('keeps one DM item per conversation that each new message brings back unread', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, 'slack', { meta: { userId: 'U1', teamId: 'T1' }, accountId: 'T1:U1' });
    const dm = (ts: string, body: string) => ({ ts, item: { externalId: 'D1:dm', kind: 'dm' as const, title: body, body, author: 'ana', context: 'Direct message', url: 'https://x', createdAt: Math.round(Number(ts) * 1000) } });
    const get = () => t.run((ctx) => ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').eq('externalId', 'T1:U1:D1:dm')).unique());
    expect(await t.mutation(internal.inbox.upsertDm, { connectionId: id, accountId: 'T1:U1', dms: [dm('100.000100', 'hi')] })).toBe(1);
    expect(await get()).toMatchObject({ body: 'hi', read: false, threadSeen: '100.000099' });
    await t.mutation(internal.inbox.upsertDm, { connectionId: id, accountId: 'T1:U1', dms: [dm('101.000000', 'you there?')] });
    expect(await get()).toMatchObject({ body: 'you there?', threadSeen: '100.000099' });
    expect(await t.mutation(internal.inbox.upsertDm, { connectionId: id, accountId: 'T1:U1', dms: [dm('100.000100', 'hi')] })).toBe(0);
    await t.mutation(internal.inbox.dmAnswered, { accountId: 'T1:U1', channel: 'D1', ts: '102.000000' });
    expect(await get()).toMatchObject({ read: true, threadSeen: '102.000000' });
    await t.mutation(api.inbox.archive, { ids: [(await get())!._id], archived: true });
    await t.mutation(internal.inbox.upsertDm, { connectionId: id, accountId: 'T1:U1', dms: [dm('103.000000', 'one more thing')] });
    expect(await get()).toMatchObject({ body: 'one more thing', read: false, archived: false, threadSeen: '102.999999' });
  });

  describe('a sync right after you open an item never brings it back unread', () => {
    const ts = (secondsAgo: number) => (NOW / 1000 - secondsAgo).toFixed(6);
    const reply = (at: string, text = 'on it') => ({ ts: at, author: 'Ben', text });
    const open = async (t: ReturnType<typeof convexTest>, id: Id<'inbox'>, seen: string) => {
      await t.mutation(api.inbox.seeThread, { id, ts: seen });
      await t.mutation(api.inbox.setRead, { ids: [id], read: true });
    };

    it('mention threads: a reply the open item already showed only updates the preview', async () => {
      const t = convexTest(schema, modules);
      const c = await connection(t, 'slack', { accountId: 'T1:U1' });
      const root = ts(600);
      await t.mutation(internal.inbox.upsert, { provider: 'slack', connectionId: c, accountId: 'T1:U1', items: [{ externalId: `C1:${root}`, kind: 'mention', title: 'Can you look?', body: 'Can you look?', author: 'Ana', context: '#design', url: `https://x.slack.com/archives/C1/p${root.replace('.', '')}`, createdAt: NOW - 600_000 }] });
      const id = (await t.query(api.inbox.list, {}))[0]!._id as Id<'inbox'>;
      // The sync read the thread (and its new reply) from Slack; meanwhile you clicked the item and its pane showed that reply.
      await open(t, id, ts(60));
      await t.mutation(internal.inbox.threadReply, { id, latest: reply(ts(60)) });
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ read: true, latest: { ts: ts(60) }, createdAt: NOW - 600_000 });
      await t.mutation(internal.inbox.threadReply, { id, latest: reply(ts(30), 'one more') });
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ read: false, latest: { ts: ts(30), text: 'one more' } });
    });

    it('threads you took part in: a reply you saw in the pane keeps the item read, even with an older preview stored', async () => {
      const t = convexTest(schema, modules);
      const c = await connection(t, 'slack', { accountId: 'T1:U1' });
      const root = ts(3600);
      const arrive = (latest: ReturnType<typeof reply>) => t.mutation(internal.inbox.authoredThreadReply, { connectionId: c, accountId: 'T1:U1', channel: 'C1', ts: root, title: 'Launch plan', author: 'Mara', context: '#launch', url: 'https://x.slack.com/p1', latest });
      await arrive(reply(ts(300)));
      const id = (await t.query(api.inbox.list, {}))[0]!._id as Id<'inbox'>;
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ read: false, latest: { ts: ts(300) } });
      await open(t, id, ts(60));
      await arrive(reply(ts(60), 'shipped'));
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ read: true, latest: { ts: ts(60), text: 'shipped' } });
      await arrive(reply(ts(10), 'and the docs'));
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ read: false, latest: { ts: ts(10) } });
    });

    it('DMs and mentions: the event and the fallback sync delivering the same message leave a read item read', async () => {
      const t = convexTest(schema, modules);
      const c = await connection(t, 'slack', { accountId: 'T1:U1' });
      const dm = { ts: ts(30), item: { externalId: 'D1:dm', kind: 'dm' as const, title: 'hi', body: 'hi', author: 'ana', context: 'Direct message', url: 'https://x', createdAt: Math.round(Number(ts(30)) * 1000) } };
      await t.mutation(internal.inbox.upsertDm, { connectionId: c, accountId: 'T1:U1', dms: [dm] });
      const id = (await t.query(api.inbox.list, {}))[0]!._id as Id<'inbox'>;
      await t.mutation(api.inbox.setRead, { ids: [id], read: true });
      expect(await t.mutation(internal.inbox.upsertDm, { connectionId: c, accountId: 'T1:U1', dms: [dm] })).toBe(0);
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ read: true });
      expect(await t.query(api.inbox.unreadCount, {})).toBe(0);
    });
  });

  it('accepts only correctly signed, fresh Slack events', async () => {
    const body = '{"type":"url_verification","challenge":"c"}';
    const sign = async (ts: string) => {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('shh'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return `v0=${[...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${ts}:${body}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    };
    const now = 1_792_000_000_000, ts = String(now / 1000);
    expect(await verifiedEvent('shh', ts, await sign(ts), body, now)).toBe(true);
    expect(await verifiedEvent('other', ts, await sign(ts), body, now)).toBe(false);
    expect(await verifiedEvent('shh', ts, await sign(ts), body, now + 600_000)).toBe(false);
    expect(await verifiedEvent('shh', ts, null, body, now)).toBe(false);
    for (const odd of ['NaN', '1792000000.5', ' 1792000000', '0x6ad0e000', '1792000000e0', '']) expect(await verifiedEvent('shh', odd, await sign(odd), body, now), odd).toBe(false);
  });

  it('answers 400 to a correctly signed Slack event whose body isn’t a JSON object', async () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', 'shh');
    const t = convexTest(schema, modules);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('shh'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    for (const body of ['not json', 'null', '"text"']) {
      const ts = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${[...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${ts}:${body}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
      expect((await t.fetch('/slack/events', { method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': signature } })).status, body).toBe(400);
    }
  });

  describe('Slack channel events', () => {
    const SECRET = 'shh';
    const post = async (t: ReturnType<typeof convexTest>, event: Record<string, unknown>) => {
      const body = JSON.stringify({ type: 'event_callback', team_id: 'T1', authorizations: [{ user_id: 'U1', is_bot: false }], event: { type: 'message', ...event } });
      const ts = String(Math.floor(NOW / 1000));
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signature = `v0=${[...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${ts}:${body}`)))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
      const res = await t.fetch('/slack/events', { method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': signature } });
      await settle(t);
      return res.status;
    };
    const at = (offsetS: number) => (NOW / 1000 + offsetS).toFixed(6);
    const setup = async () => {
      vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
      mockFetch([
        [/users\.info/, (url) => ({ ok: true, user: { id: url.searchParams.get('user'), profile: { display_name: url.searchParams.get('user') === 'U2' ? 'ana' : 'mara' } } })],
        [/conversations\.info/, () => ({ ok: true, channel: { id: 'C1', name: 'design' } })],
        [/chat\.getPermalink/, (url) => ({ ok: true, permalink: `https://x.slack.com/archives/C1/p${url.searchParams.get('message_ts')!.replace('.', '')}` })],
        [/conversations\.replies/, (url) => ({ ok: true, messages: [{ ts: url.searchParams.get('ts'), user: 'U1', text: 'shipping the hero today' }] })],
      ]);
      const t = convexTest(schema, modules);
      const id = await connection(t, 'slack', { meta: { userId: 'U1', teamId: 'T1', users: {} }, accountId: 'T1:U1' });
      return { t, id };
    };
    const rows = (t: ReturnType<typeof convexTest>) => t.run((ctx) => ctx.db.query('inbox').collect());

    it('turns a channel message that mentions you into its Inbox item at once, without a search', async () => {
      const { t } = await setup();
      expect(await post(t, { channel_type: 'channel', channel: 'C1', user: 'U2', ts: at(-2), text: 'hey <@U1> can you look?' })).toBe(200);
      expect(await rows(t)).toMatchObject([{ kind: 'mention', externalId: 'T1:U1:C1:' + at(-2), author: 'ana', context: '#design', body: 'hey @mara can you look?', read: false, url: 'https://x.slack.com/archives/C1/p' + at(-2).replace('.', '') }]);
      expect(calls.some((c) => c.includes('search.messages'))).toBe(false);
    });

    it('drops channel messages that are yours, mention nobody, or reply in a thread Kepler does not follow, before reading anything', async () => {
      const { t } = await setup();
      expect(await post(t, { channel_type: 'channel', channel: 'C1', user: 'U2', ts: at(-3), text: 'lunch?' })).toBe(200);
      expect(await post(t, { channel_type: 'group', channel: 'G1', user: 'U1', ts: at(-2), text: 'note to <@U1>' })).toBe(200);
      expect(await post(t, { channel_type: 'channel', channel: 'C1', user: 'U2', ts: at(-1), thread_ts: at(-90), parent_user_id: 'U3', text: 'agreed' })).toBe(200);
      expect(await post(t, { channel_type: 'channel', channel: 'C1', user: 'U2', subtype: 'message_changed', ts: at(0), text: '<@U1>' })).toBe(200);
      expect(await rows(t)).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('brings back the mention whose thread someone replied in, and adds a thread you started once someone replies', async () => {
      const { t, id } = await setup();
      const root = at(-600);
      await t.mutation(internal.inbox.upsert, { provider: 'slack', connectionId: id, accountId: 'T1:U1', items: [{ externalId: `C1:${root}`, kind: 'mention', title: 'hey', body: 'hey', author: 'ana', context: '#design', url: `https://x.slack.com/archives/C1/p${root.replace('.', '')}`, createdAt: Math.round(Number(root) * 1000) }] });
      const [mention] = await rows(t);
      await t.mutation(api.inbox.setRead, { ids: [mention!._id], read: true });
      await post(t, { channel_type: 'channel', channel: 'C1', user: 'U2', ts: at(-1), thread_ts: root, parent_user_id: 'U2', text: 'any update?' });
      expect((await rows(t)).find((r) => r._id === mention!._id)).toMatchObject({ read: false, latest: { ts: at(-1), author: 'ana', text: 'any update?' }, createdAt: Math.round(Number(at(-1)) * 1000) });

      const mine = at(-300);
      await post(t, { channel_type: 'channel', channel: 'C2', user: 'U2', ts: at(-1), thread_ts: mine, parent_user_id: 'U1', text: 'looks good' });
      expect((await rows(t)).find((r) => r.kind === 'thread')).toMatchObject({ externalId: `T1:U1:C2:${mine}`, title: 'shipping the hero today', author: 'mara', context: '#design', read: false, latest: { ts: at(-1), author: 'ana', text: 'looks good' } });
    });
  });

  it('collects assigned Asana tasks, mentions, and others\' recent comments and completions', async () => {
    env();
    const recent = new Date(NOW - 3_600_000).toISOString();
    mockFetch([
      [/users\/me/, () => ({ data: { gid: '42', name: 'Mara Quinn', email: 'mara@example.com', workspaces: [{ gid: 'W1', name: 'Firecrawl' }] } })],
      [/\/tasks\?assignee=me/, (url) => {
        expect(url.searchParams.get('completed_since')).not.toBe('now');
        return { data: [{ gid: 'T0', completed: true, name: 'Shipped demo', permalink_url: 'https://app.asana.com/0/1/T0', modified_at: recent, created_by: { gid: '7', name: 'Ana' }, memberships: [{ project: { name: 'Website' } }] }, { gid: 'T1', name: 'Hero illustration', notes: 'Make it pop', permalink_url: 'https://app.asana.com/0/1/T1', modified_at: recent, created_by: { gid: '7', name: 'Ana' }, memberships: [{ project: { name: 'Website' } }] }], next_page: null };
      }],
      [/tasks\/search/, () => new Response(JSON.stringify({ errors: [{ message: 'Search is a premium feature' }] }), { status: 402 })],
      [/tasks\/T1\/stories/, () => ({ data: [
        { gid: 'S1', resource_subtype: 'comment_added', created_at: new Date(NOW - 7_200_000).toISOString(), created_by: { gid: '7', name: 'Ana' }, text: '@Mara Quinn thoughts?', html_text: '<body><a data-asana-gid="42" data-asana-type="user">@Mara Quinn</a> thoughts?</body>' },
        { gid: 'S2', resource_subtype: 'comment_added', created_at: recent, created_by: { gid: '7', name: 'Ana' }, text: 'no mention', html_text: '<body>no mention</body>' },
        { gid: 'S3', resource_subtype: 'comment_added', created_at: recent, created_by: { gid: '42', name: 'Mara Quinn' }, text: '@Mara Quinn note to self', html_text: '<body><a data-asana-gid="42">@Mara Quinn</a></body>' },
        { gid: 'S4', resource_subtype: 'assigned', created_at: recent, created_by: { gid: '7', name: 'Ana' }, text: 'assigned to Mara', html_text: '' },
        { gid: 'S5', resource_subtype: 'comment_added', created_at: new Date(NOW - 5 * 86_400_000).toISOString(), created_by: { gid: '7', name: 'Ana' }, text: 'old chatter', html_text: '<body>old chatter</body>' },
      ] })],
      [/tasks\/T0\/stories/, () => ({ data: [
        { gid: 'S6', resource_subtype: 'marked_complete', created_at: recent, created_by: { gid: '7', name: 'Ana' }, text: 'marked this task complete' },
      ] })],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'asana', { accountId: '42', meta: { userGid: '42', name: 'Mara Quinn', workspaces: [{ gid: 'W1', name: 'Firecrawl' }] } });
    await t.action(internal.integrations.syncConnection, { id });
    expect((await t.query(api.integrations.list, {})).connections[0].status).toBe('active');
    const list = await t.query(api.inbox.list, {});
    expect(list.map((i) => [i.kind, i.externalId, i.title, i.author, i.context])).toEqual([
      ['comment', '42:story:S2', 'Hero illustration', 'Ana', 'Website'],
      ['completed', '42:story:S6', 'Shipped demo', 'Ana', 'Website'],
      ['assigned', '42:task:T1', 'Hero illustration', 'Ana', 'Website'],
      ['mention', '42:story:S1', 'Hero illustration', 'Ana', 'Website'],
    ]);
    expect(calls.some((c) => c.includes('users/me'))).toBe(false);
  });
});

describe('reactions to your posts', () => {
  const by = (...names: string[]) => names.map((name) => ({ name, avatar: `https://a/${name}.png` }));
  const input = (reactions: { name: string; image?: string; by: { name: string; avatar?: string }[] }[], extra: object = {}) => ({
    externalId: 'C1:100.000100:reactions', title: 'Shipped the hero', body: 'Shipped the hero', context: '#design', url: 'https://x.slack.com/p100', postedAt: NOW - 7_200_000, reactions, ...extra,
  });
  const make = () => convexTest(schema, modules);
  const get = (t: ReturnType<typeof make>) => t.run((ctx) => ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', 'slack').eq('externalId', 'T1:U1:C1:100.000100:reactions')).unique());

  it('keeps one item per message that a new reaction brings back unread, led by whoever added it', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, 'slack', { accountId: 'T1:U1' });
    const up = (reactions: Parameters<typeof input>[0], quiet = false, extra: object = {}) =>
      t.mutation(internal.inbox.upsertReactions, { provider: 'slack', connectionId: id, accountId: 'T1:U1', quiet, items: [input(reactions, extra)] });

    expect(await up([{ name: '+1', by: by('Ana') }], true)).toBe(1);
    expect(await get(t)).toMatchObject({ kind: 'reaction', author: 'Ana', authorAvatar: 'https://a/Ana.png', read: true, createdAt: NOW - 7_200_000 });

    vi.setSystemTime(NOW + 60_000);
    expect(await up([{ name: '+1', by: by('Ana', 'Ben') }, { name: 'parrot', image: 'https://e/parrot.gif', by: by('Cy') }])).toBe(1);
    expect(await get(t)).toMatchObject({ author: 'Cy and 2 others', authorAvatar: 'https://a/Cy.png', read: false, createdAt: NOW + 60_000, title: 'Shipped the hero' });

    await t.mutation(api.inbox.setRead, { ids: [(await get(t))!._id], read: true });
    vi.setSystemTime(NOW + 120_000);
    expect(await up([{ name: '+1', by: by('Ana') }, { name: 'parrot', image: 'https://e/parrot.gif', by: by('Cy') }], false, { body: 'Shipped the hero (edited)' })).toBe(0);
    expect(await get(t)).toMatchObject({ author: 'Cy and Ana', read: true, createdAt: NOW + 60_000, body: 'Shipped the hero (edited)' });

    expect(await up([{ name: 'heart', by: by('Ana') }, { name: '+1', by: by('Ana') }, { name: 'parrot', image: 'https://e/parrot.gif', by: by('Cy') }])).toBe(1);
    expect(await get(t)).toMatchObject({ author: 'Ana and Cy', read: false, createdAt: NOW + 120_000 });

    await t.mutation(api.inbox.archive, { ids: [(await get(t))!._id], archived: true });
    expect(await up([{ name: 'tada', by: by('Dee') }])).toBe(0);
    expect(await get(t)).toMatchObject({ archived: true, author: 'Ana and Cy' });
  });

  it('adds nothing for messages only you reacted to', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, 'slack', { accountId: 'T1:U1' });
    expect(await t.mutation(internal.inbox.upsertReactions, { provider: 'slack', connectionId: id, accountId: 'T1:U1', quiet: false, items: [input([])] })).toBe(0);
    expect(await get(t)).toBeNull();
  });

  it('finds reactions on your Slack messages in the threads sync reads and your recent DMs', async () => {
    env();
    const ts = `${(NOW - 3_600_000) / 1000}.000100`, dmTs = `${(NOW - 1_800_000) / 1000}.000200`;
    mockFetch([
      [/search\.messages/, (url) => {
        if (url.searchParams.get('query') !== 'from:me') return { ok: true, messages: { matches: [] } };
        return { ok: true, messages: { matches: [
          { ts: dmTs, user: 'U1', text: 'sounds good', channel: { id: 'D1', name: 'U2', is_im: true }, permalink: 'https://x.slack.com/archives/D1/p2' },
          { ts, user: 'U1', text: 'Shipped the hero, thanks <@U2>', channel: { id: 'C1', name: 'design' }, permalink: 'https://x.slack.com/archives/C1/p1' },
          { ts: `${(NOW - 5 * 86_400_000) / 1000}.000300`, user: 'U1', text: 'too old', channel: { id: 'C1', name: 'design' }, permalink: 'https://x.slack.com/archives/C1/p0' },
        ] } };
      }],
      [/conversations\.replies/, (url) => {
        expect(url.searchParams.get('ts')).toBe(ts);
        return { ok: true, messages: [{ ts, user: 'U1', text: 'Shipped the hero, thanks <@U2>', reactions: [{ name: '+1', count: 2, users: ['U1', 'U2'] }, { name: 'partyparrot', count: 1, users: ['U3'] }, { name: 'eyes', count: 1, users: ['U1'] }] }] };
      }],
      [/conversations\.history/, (url) => {
        expect(url.searchParams.get('channel')).toBe('D1');
        return { ok: true, messages: [{ ts: dmTs, user: 'U1', text: 'sounds good', reactions: [{ name: 'heart', count: 1, users: ['U2'] }] }] };
      }],
      [/users\.info/, (url) => ({ ok: true, user: { name: url.searchParams.get('user'), profile: { display_name: { U1: 'mara', U2: 'ana', U3: 'ben' }[url.searchParams.get('user')!], image_48: `https://a/${url.searchParams.get('user')}.png` } } })],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'slack', { accountId: 'T1:U1', meta: { userId: 'U1', teamId: 'T1', emoji: { partyparrot: 'https://e/pp.gif' } } });
    await t.action(internal.integrations.syncConnection, { id });
    const conn = await t.run((ctx) => ctx.db.get(id));
    expect(conn).toMatchObject({ status: 'active', meta: { reactionsAt: NOW } });
    let list = await t.query(api.inbox.list, {});
    expect(list.map((i) => [i.kind, i.externalId, i.read, i.createdAt])).toEqual([
      ['reaction', `T1:U1:D1:${dmTs}:reactions`, true, Math.round(Number(dmTs) * 1000)],
      ['reaction', `T1:U1:C1:${ts}:reactions`, true, Math.round(Number(ts) * 1000)],
    ]);
    expect(list[1]).toMatchObject({
      author: 'ben and ana', authorAvatar: 'https://a/U3.png', title: 'Shipped the hero, thanks @ana', context: '#design', url: 'https://x.slack.com/archives/C1/p1',
      reactions: [{ name: '+1', by: [{ name: 'ana', avatar: 'https://a/U2.png' }] }, { name: 'partyparrot', image: 'https://e/pp.gif', by: [{ name: 'ben', avatar: 'https://a/U3.png' }] }],
    });
    expect(list[0]).toMatchObject({ author: 'ana', context: 'Direct message', reactions: [{ name: 'heart', by: [{ name: 'ana' }] }] });
    expect(calls.filter((c) => c.includes('conversations.replies'))).toHaveLength(1);
    expect(calls.filter((c) => c.includes('conversations.history'))).toHaveLength(1);

    await t.mutation(api.inbox.archive, { ids: [list[0]!._id], archived: true });
    await t.action(internal.integrations.syncConnection, { id });
    list = await t.query(api.inbox.list, {});
    expect(list.map((i) => [i.externalId, i.read])).toEqual([[`T1:U1:C1:${ts}:reactions`, true]]);
  });

  it('turns likes on your Asana comments and tasks into reactions, rechecking comments from the last 3 days', async () => {
    env();
    const recent = new Date(NOW - 3_600_000).toISOString(), old = new Date(NOW - 86_400_000).toISOString();
    const ana = { gid: '7', name: 'Ana', photo: { image_60x60: 'https://a/ana.png' } };
    let storyReads = 0;
    mockFetch([
      [/\/tasks\?assignee=me/, (url) => {
        expect(url.searchParams.get('opt_fields')).toContain('likes.user.name');
        return { data: [
          { gid: 'T1', name: 'Hero illustration', permalink_url: 'https://app.asana.com/0/1/T1', created_at: old, modified_at: old, created_by: { gid: '7', name: 'Ana' }, memberships: [{ project: { name: 'Website' } }] },
          { gid: 'T2', name: 'Launch post', permalink_url: 'https://app.asana.com/0/1/T2', created_at: old, modified_at: old, created_by: { gid: '42', name: 'Mara Quinn' }, memberships: [{ project: { name: 'Website' } }], likes: [{ user: ana }, { user: { gid: '42', name: 'Mara Quinn' } }] },
        ] };
      }],
      [/tasks\/search/, () => ({ data: [] })],
      [/tasks\/T1\/stories/, (url) => {
        storyReads++;
        expect(url.searchParams.get('opt_fields')).toContain('likes.user.photo.image_60x60');
        return { data: [
          { gid: 'S1', resource_subtype: 'comment_added', created_at: recent, created_by: { gid: '42', name: 'Mara Quinn' }, text: 'Done, take a look', html_text: '<body>Done, take a look</body>', likes: [{ user: ana }] },
        ] };
      }],
      [/tasks\/T2\/stories/, () => ({ data: [] })],
    ]);
    const t = convexTest(schema, modules);
    const id = await connection(t, 'asana', { accountId: '42', lastSyncAt: NOW - 120_000, meta: { userGid: '42', name: 'Mara Quinn', workspaces: [{ gid: 'W1', name: 'Firecrawl' }], reactionsAt: 1, commented: { T1: NOW - 3_600_000, T9: NOW - 4 * 86_400_000 } } });
    await t.action(internal.integrations.syncConnection, { id });
    expect(storyReads).toBe(1);
    expect(calls.filter((c) => c.includes('/stories'))).toHaveLength(1);
    const list = await t.query(api.inbox.list, {});
    expect(list.map((i) => [i.kind, i.externalId, i.author, i.title, i.body, i.read]).sort()).toEqual([
      ['reaction', '42:reaction:story:S1', 'Ana', 'Hero illustration', 'Done, take a look', false],
      ['reaction', '42:reaction:task:T2', 'Ana', 'Launch post', '', false],
    ]);
    expect(list.find((i) => i.externalId === '42:reaction:story:S1')).toMatchObject({ authorAvatar: 'https://a/ana.png', reactions: [{ name: '+1', by: [{ name: 'Ana', avatar: 'https://a/ana.png' }] }] });
    expect((await t.run((ctx) => ctx.db.get(id)))?.meta).toMatchObject({ commented: { T1: NOW - 3_600_000 }, reactionsAt: 1 });
    expect(taskGid('42:reaction:task:123', '')).toBe('123');
  });
});

describe('disconnect', () => {
  it('deletes the connection and everything it synced, leaving other accounts alone', async () => {
    const t = convexTest(schema, modules);
    const [a, b] = [await connection(t, 'google'), await connection(t, 'google', { accountId: 'other' })];
    await t.run(async (ctx) => {
      for (const id of [a, b]) {
        await ctx.db.insert('calendars', { connectionId: id, calendarId: 'c', name: 'C', color: '#000000', enabled: true, primary: true });
        await ctx.db.insert('events', { connectionId: id, calendarId: 'c', eventId: 'e', title: 'E', start: 0, end: 1, allDay: false, day: '2026-10-14', endDay: '2026-10-14' });
        await ctx.db.insert('inbox', { provider: 'google', connectionId: id, externalId: `${id}`, kind: 'mention', title: 'x', body: '', author: '', context: '', url: '', createdAt: 0, read: false, archived: false });
      }
    });
    await t.mutation(api.integrations.disconnect, { id: a });
    const left = await t.run(async (ctx) => ({
      connections: (await ctx.db.query('connections').collect()).map((c) => c._id),
      calendars: (await ctx.db.query('calendars').collect()).map((c) => c.connectionId),
      events: (await ctx.db.query('events').collect()).map((c) => c.connectionId),
      inbox: (await ctx.db.query('inbox').collect()).map((c) => c.connectionId),
    }));
    expect(left).toEqual({ connections: [b], calendars: [b], events: [b], inbox: [b] });
    expect(await t.mutation(api.integrations.disconnect, { id: a })).toBeNull();
  });

  it('revokes the tokens at Google, Slack and Asana, and disconnects even when revoking fails', async () => {
    env();
    const revoked: [string, string | null, string | null][] = [];
    const body = (init?: RequestInit) => new URLSearchParams(String(init?.body));
    mockFetch([
      [/oauth2\.googleapis\.com\/revoke/, (_, init) => (revoked.push(['google', body(init).get('token'), null]), {})],
      [/slack\.com\/api\/auth\.revoke/, (_, init) => (revoked.push(['slack', null, new Headers(init?.headers).get('Authorization')]), { ok: true, revoked: true })],
      [/app\.asana\.com\/-\/oauth_revoke/, (_, init) => (revoked.push(['asana', body(init).get('token'), body(init).get('client_secret')]), new Response('nope', { status: 500 }))],
    ]);
    const t = convexTest(schema, modules);
    const ids = [await connection(t, 'google'), await connection(t, 'slack'), await connection(t, 'asana'), await connection(t, CANVAS)];
    for (const id of ids) await t.mutation(api.integrations.disconnect, { id });
    await settle(t);
    expect(revoked.sort(([a], [b]) => a.localeCompare(b))).toEqual([['asana', 'secret-refresh', 'asana-secret'], ['google', 'secret-refresh', null], ['slack', null, 'Bearer secret-access']]);
    expect(await t.run((ctx) => ctx.db.query('connections').collect())).toEqual([]);
  });
});

describe('provider parsing', () => {
  it('normalizes Google events into local day keys', () => {
    expect(toEvent(gEvent('x', { dateTime: '2026-11-01T01:30:00-04:00' }, { dateTime: '2026-11-01T02:00:00-05:00' }), 'America/New_York'))
      .toMatchObject({ day: '2026-11-01', endDay: '2026-11-01', allDay: false });
    expect(toEvent(gEvent('y', { date: '2026-10-14' }, { date: '2026-10-15' }), 'America/New_York'))
      .toMatchObject({ day: '2026-10-14', endDay: '2026-10-14', start: Date.parse('2026-10-14T04:00:00Z'), end: Date.parse('2026-10-15T04:00:00Z') });
    expect(toEvent(gEvent('z', { dateTime: '2026-10-14T09:00:00Z' }, { dateTime: '2026-10-14T10:00:00Z' }, { attendees: [{ self: true, responseStatus: 'declined' }] }), 'Europe/London'))
      .toMatchObject({ day: '2026-10-14', status: 'declined' });
    expect(toEvent({ id: 'w', eventType: 'workingLocation', start: { date: '2026-10-14' }, end: { date: '2026-10-15' } }, 'UTC')).toBeNull();
  });

  it('finds meeting links in conferencing data, location or description', () => {
    const at = { dateTime: '2026-10-14T09:00:00Z' }, to = { dateTime: '2026-10-14T10:00:00Z' };
    expect(toEvent(gEvent('m', at, to, { hangoutLink: 'https://meet.google.com/abc-defg-hij' }), 'UTC')?.meetUrl).toBe('https://meet.google.com/abc-defg-hij');
    expect(toEvent(gEvent('z', at, to, { location: 'https://us02web.zoom.us/j/123?pwd=x' }), 'UTC')?.meetUrl).toBe('https://us02web.zoom.us/j/123?pwd=x');
    expect(meetingLink('Join: <a href="https://teams.microsoft.com/l/meetup-join/19%3a1?a=1&amp;b=2">here</a>')).toBe('https://teams.microsoft.com/l/meetup-join/19%3a1?a=1&b=2');
    expect(toEvent(gEvent('n', at, to, { location: 'Office' }), 'UTC')?.meetUrl).toBeUndefined();
  });

  it('keeps the guests, organizer, notes and a different time zone the event list already carries', () => {
    const at = { dateTime: '2026-10-14T09:00:00+01:00', timeZone: 'Europe/London' }, to = { dateTime: '2026-10-14T10:00:00+01:00', timeZone: 'Europe/London' };
    const e = gEvent('g', at, to, {
      organizer: { email: 'kai@example.com', displayName: 'Kai Moreau' },
      attendees: [
        { email: 'kai@example.com', displayName: 'Kai Moreau', organizer: true, responseStatus: 'accepted' },
        { email: 'mara@example.com', self: true, responseStatus: 'tentative' },
        { email: 'ana@example.com', displayName: '  ', responseStatus: 'declined', optional: true },
        { email: 'noor@example.com', responseStatus: 'needsAction' },
        { email: 'room-4@example.com', displayName: 'Room 4', resource: true, responseStatus: 'accepted' },
      ],
      description: 'Agenda<br><ul><li>Budget &amp; hiring</li><li><a href="https://example.com/doc">Plan</a></li></ul>',
    });
    expect(toDetails(e, 'America/New_York')).toEqual({
      description: 'Agenda\n• Budget & hiring\n• Plan (https://example.com/doc)',
      organizer: { name: 'Kai Moreau', email: 'kai@example.com' },
      guests: [
        { name: 'Kai Moreau', email: 'kai@example.com', rsvp: 'yes', organizer: true },
        { email: 'mara@example.com', rsvp: 'maybe', self: true },
        { email: 'ana@example.com', rsvp: 'no', optional: true },
        { email: 'noor@example.com', rsvp: 'waiting' },
      ],
      timeZone: 'Europe/London',
    });
    expect(toDetails(e, 'Europe/London')?.timeZone).toBeUndefined();
  });

  it('keeps no details for a plain event of your own, and caps long guest lists and notes', () => {
    const at = { dateTime: '2026-10-14T09:00:00Z' }, to = { dateTime: '2026-10-14T10:00:00Z' };
    expect(toDetails(gEvent('p', at, to, { organizer: { email: 'mara@example.com', self: true }, attendees: [] }), 'UTC')).toBeUndefined();
    expect(toDetails(gEvent('a', { date: '2026-10-14' }, { date: '2026-10-15' }, { start: { date: '2026-10-14', timeZone: 'Europe/London' } }), 'UTC')).toBeUndefined();
    const crowd = Array.from({ length: 70 }, (_, i) => ({ email: `p${i}@example.com`, responseStatus: 'accepted' }));
    const big = toDetails(gEvent('c', at, to, { attendees: crowd, description: 'x'.repeat(5000) }), 'UTC')!;
    expect(big.guests).toHaveLength(EVENT_GUESTS);
    expect(big.guestCount).toBe(70);
    expect(big.description).toHaveLength(EVENT_NOTES);
    expect(big.description?.endsWith('…')).toBe(true);
  });

  it('reads notes as plain text', () => {
    expect(plainText('Line one\r\nLine two')).toBe('Line one\nLine two');
    expect(plainText('<p>Hi&nbsp;team,</p><p></p><p></p><p>See <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a></p>')).toBe('Hi team,\n\nSee https://example.com/a?b=1&c=2');
    expect(plainText('<b>Bold</b> &lt;not a tag&gt; &#8212; &#x2713; 1 < 2')).toBe('Bold <not a tag> — ✓ 1 < 2');
    expect(plainText('<a href="mailto:a@example.com">Mail</a>')).toBe('Mail');
  });

  it('detects Asana mentions and cleans Slack text', () => {
    expect(mentions({ html_text: '<a href="https://app.asana.com/0/profile/42">@R</a>' }, '42', 'Mara')).toBe(true);
    expect(mentions({ html_text: '<a data-asana-gid="420">@Someone</a>', text: '@Someone' }, '42', 'Mara')).toBe(false);
    expect(mentions({ text: 'cc @mara quinn' }, '42', 'Mara Quinn')).toBe(true);
    expect(plain('<!here> <@U1|mara> see <mailto:a@b.c|a@b.c> &lt;3', {})).toBe('@here @mara see <mailto:a@b.c|a@b.c> <3');
  });

  it('keeps Slack\'s labelled links for the app to draw, and resolves mentions, channels and bare links as before', () => {
    const users = { U1: { name: 'Mara Quinn' } };
    expect(plain('<@U1> posted <https://firecrawl.dev/blog/launch?a=1&amp;b=2|the launch post> in <#C9|team-marketing>', users)).toBe('@Mara Quinn posted <https://firecrawl.dev/blog/launch?a=1&b=2|the launch post> in #team-marketing');
    expect(plain('see <https://firecrawl.dev> and <#C9|>', users)).toBe('see https://firecrawl.dev and #');
    expect(plain('<!subteam^S1|@design> <tel:5551234|call me>', users)).toBe('@design call me');
  });
});

describe('slack imageFiles', () => {
  it('keeps hosted images, originals unless huge, up to four', () => {
    const img = (id: string, extra: object = {}) => ({ id, mimetype: 'image/jpeg', mode: 'hosted', url_private: `https://files/${id}`, original_w: 708, original_h: 2000, ...extra });
    const files = [
      img('a', { size: 9_000_000, thumb_720: 'https://t/a720', thumb_720_w: 255, thumb_720_h: 720, thumb_360: 'https://t/a360' }),
      img('b'),
      { id: 'pdf', mimetype: 'application/pdf', mode: 'hosted', url_private: 'https://files/pdf' },
      img('ext', { is_external: true }),
      img('c'), img('d'), img('e'),
    ];
    expect(imageFiles(files)).toEqual([
      { id: 'a', src: 'https://t/a720', width: 255, height: 720 },
      { id: 'b', src: 'https://files/b', width: 708, height: 2000 },
      { id: 'c', src: 'https://files/c', width: 708, height: 2000 },
      { id: 'd', src: 'https://files/d', width: 708, height: 2000 },
    ]);
    expect(imageFiles(undefined)).toBeUndefined();
  });
});

describe('reply targets', () => {
  it('reads an AI app reply from its blocks as Markdown, and leaves people on Slack text', () => {
    const rich = { type: 'rich_text', elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Fields:\n' }] },
      { type: 'rich_text_list', style: 'bullet', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'From search: ', style: { bold: true } }, { type: 'text', text: 'name' }] }] },
    ] };
    expect(textOf({ bot_id: 'B1', text: 'Fields: - **From search:** name', blocks: [rich] })).toEqual({ text: 'Fields:\n- **From search:** name', md: true });
    expect(textOf({ bot_id: 'B1', text: 'x', blocks: [{ type: 'markdown', text: '# Hi\n\n- a' }] })).toEqual({ text: '# Hi\n\n- a', md: true });
    expect(textOf({ user: 'U1', text: 'hey *there*', blocks: [rich] })).toEqual({ text: 'hey *there*' });
  });

  it('replies in the Slack thread, or starts one under a top-level message', () => {
    expect(replyTarget('T1:U1:C9:1700.0002', 'https://x.slack.com/archives/C9/p17000002?thread_ts=1699.0001&cid=C9')).toEqual({ channel: 'C9', threadTs: '1699.0001' });
    expect(replyTarget('T1:U1:C9:1700.0002', 'https://x.slack.com/archives/C9/p17000002')).toEqual({ channel: 'C9', threadTs: '1700.0002' });
    expect(replyTarget('T1:U1:D1:dm', 'https://x.slack.com/archives/D1/p17000002')).toEqual({ channel: 'D1' });
    expect(replyTarget('bad', '')).toBeNull();
    expect(mutedDm({ bot_profile: { name: 'Asana' } }, {})).toBe(true);
    expect(mutedDm({ user: 'U9' }, { U9: { name: 'Google Calendar' } })).toBe(true);
    expect(mutedDm({ user: 'U2' }, { U2: { name: 'Theo' } })).toBe(false);
  });
  it('finds the Asana task for task and story items', () => {
    expect(taskGid('42:task:123', '')).toBe('123');
    expect(taskGid('42:story:9', 'https://app.asana.com/0/555/777')).toBe('777');
    expect(taskGid('42:story:9', 'https://app.asana.com/1/1/project/2/task/888')).toBe('888');
    expect(taskGid('42:story:9', 'https://example.com')).toBeNull();
  });
});

describe('asana storyText', () => {
  it('keeps mention and task names, bullets lists and decodes entities', () => {
    const html = '<body>Thanks <a href="https://app.asana.com/0/profile/1" data-asana-gid="1" data-asana-type="user">@Iris Vale</a> &amp; see <a href="https://x.dev/a">https://x.dev/a</a><ul><li>one</li><li>two</li></ul></body>';
    expect(storyText({ html_text: html, text: 'ignored' })).toBe('Thanks @Iris Vale & see https://x.dev/a\n• one\n• two');
    expect(storyText({ text: ' plain ' })).toBe('plain');
  });
});

describe('reply mentions', () => {
  const people = [{ id: 'U1', name: 'Sol' }, { id: 'U2', name: 'Sol Park' }];
  it('turns picked @names into Slack mentions, longest first', () => {
    expect(withMentions('@Sol Park and @Sol, thoughts?', people)).toBe('<@U2> and <@U1>, thoughts?');
  });
  it('builds Asana comment HTML with mention links and escaped text', () => {
    expect(commentHtml('@Sol <b> & co', [{ id: '42', name: 'Sol' }])).toBe('<body><a data-asana-gid="42"/> &lt;b&gt; &amp; co</body>');
  });
});

describe(CANVAS, () => {
  const ev = (n: number, turnId: string, kind: string, extra: object = {}) => ({
    eventId: `e${n}`, cursor: String(n), sessionId: 's1', canvasId: 'cv/1', canvasTitle: 'Launch video', chatId: 'ch1', turnId, kind,
    createdAt: new Date(NOW - 60_000 + n * 1000).toISOString(), ...extra,
  });
  let events: object[] = [];
  let sessions: object[] | 'missing' | 'refused' | 'down' = [];
  const tools: { name: string; args: any }[] = [];
  const MEDIA = { url: 'https://signed.example/v.mp4', expiresAt: '2026-10-14T18:10:00Z', posterUrl: 'https://signed.example/p.jpg' };
  let media: object = MEDIA;
  const mcp = (sse = false): [RegExp, Route] => [/brain\.example\/api\/mcp\?preset=direct$/, (_u, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-access');
    const m = JSON.parse(String(init?.body));
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'agent' } };
    if (m.method === 'tools/call') {
      tools.push({ name: m.params.name, args: m.params.arguments });
      const a = m.params.arguments;
      if (m.params.name === 'lumen_session_list' && typeof sessions === 'string') {
        if (sessions === 'down') return new Response('upstream timeout', { status: 503 });
        const body = sessions === 'missing' ? { error: { code: -32602, message: 'MCP error -32602: Tool lumen_session_list not found' } } : { result: { isError: true, content: [{ type: 'text', text: 'lumen_forbidden: not allowed' }] } };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...body }), { headers: { 'Content-Type': 'application/json' } });
      }
      const out = m.params.name === 'lumen_session_list' ? { sessions }
        : m.params.name === 'lumen_chat_events_list'
        ? (() => { const after = events.filter((e: any) => !a.since || Number(e.cursor) > Number(a.since)).slice(0, a.limit); return { events: after, nextCursor: null }; })()
        : m.params.name === 'lumen_chat_media_url' ? media
        : { accepted: true, sessionId: 's1' };
      result = sse ? { content: [{ type: 'text', text: JSON.stringify(out) }] } : { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
    return sse
      ? new Response(`event: message\ndata: ${body}\n\n`, { headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess' } })
      : new Response(body, { headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess' } });
  }];
  beforeEach(() => { events = []; sessions = []; media = MEDIA; tools.length = 0; vi.stubEnv(`${CANVAS_ENV}_CLIENT_ID`, 'agent-public'); });

  it('connects with PKCE and no client secret', async () => {
    const t = convexTest(schema, modules);
    const { url } = await t.mutation(api.integrations.startConnect, { provider: CANVAS });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://brain.example/api/auth/oauth2/authorize');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'agent-public', code_challenge_method: 'S256', scope: 'openid email offline_access mcp:tools',
      resource: 'https://brain.example/api/mcp', redirect_uri: `https://example.convex.site/oauth/${CANVAS}/callback`,
    });
    const challenge = u.searchParams.get('code_challenge')!;
    let verifier = '';
    const idToken = `x.${btoa(JSON.stringify({ sub: 'user-1', email: 'mara@example.com' })).replace(/=+$/, '')}.y`;
    mockFetch([[/oauth2\/token$/, (_u, init) => {
      const b = new URLSearchParams(String(init?.body));
      expect(b.get('client_secret')).toBeNull();
      expect(b.get('client_id')).toBe('agent-public');
      verifier = b.get('code_verifier')!;
      return { access_token: 'at', refresh_token: 'rt', expires_in: 3600, id_token: idToken, scope: 'openid email offline_access mcp:tools' };
    }], mcp()]);
    const res = await t.fetch(`/oauth/${CANVAS}/callback?code=c&state=${u.searchParams.get('state')}`);
    expect(res.status).toBe(200);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    expect(btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')).toBe(challenge);
    const c = (await t.run((ctx) => ctx.db.query('connections').collect()))[0]!;
    expect(c).toMatchObject({ provider: CANVAS, accountId: 'user-1', label: 'mara@example.com' });
    expect(c.agent).toEqual(convexOverlay.agent?.().config);
    expect([await openToken(c.accessToken, { table: 'connections', field: 'accessToken', id: c._id }), await openToken(c.refreshToken!, { table: 'connections', field: 'refreshToken', id: c._id })]).toEqual(['at', 'rt']);
    expect(await t.run((ctx) => ctx.db.query('oauthStates').collect())).toEqual([]);
  });

  it('asks you to reconnect only when the sign-in fails; any other failure is a sync failure', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
    mockFetch([[/brain\.example\/api\/mcp/, () => new Response('{"error":"validation_error"}', { status: 400 })]]);
    await t.action(internal.integrations.syncConnection, { id });
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: 'error', errorAt: NOW, error: expect.stringContaining('validation_error') });
    expect((await t.run((ctx) => ctx.db.get(id)))!.signedOut).toBeUndefined();
    mockFetch([[/brain\.example\/api\/mcp/, () => new Response('', { status: 401 })]]);
    await t.action(internal.integrations.syncConnection, { id });
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: 'error', signedOut: true });
    mockFetch([mcp()]);
    await t.action(internal.integrations.syncConnection, { id });
    const ok = (await t.run((ctx) => ctx.db.get(id)))!;
    expect(ok.status).toBe('active');
    expect(ok.signedOut ?? ok.errorAt).toBeUndefined();
  });

  it('ends a turn left working when its workspace restarted into a new chat, and logs the drift', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
    const at = (ago: number) => new Date(NOW - ago * 60_000).toISOString();
    events = [ev(1, 'tA', 'ready', { replyText: 'Both windows are built.', createdAt: at(90) }), ev(2, 'tB', 'started', { createdAt: at(60) })];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockFetch([mcp()]);
    await t.action(internal.integrations.syncConnection, { id });
    const byTurn = async () => Object.fromEntries((await t.run((ctx) => ctx.db.query('inbox').collect())).map((i) => [i[CANVAS]!.turnId, i]));
    expect((await byTurn()).tB).toMatchObject({ kind: 'working', [CANVAS]: { chatId: 'ch1' } });
    expect((await byTurn()).tB![CANVAS]!.endedAt).toBeUndefined();

    events.push(ev(3, 'tC', 'started', { sessionId: 's2', chatId: 'ch2', createdAt: at(30) }), ev(4, 'tC', 'ready', { sessionId: 's2', chatId: 'ch2', replyText: 'I picked the splice back up.', createdAt: at(20) }));
    await t.action(internal.integrations.syncConnection, { id });
    const after = await byTurn();
    expect(after.tB).toMatchObject({ kind: 'working', [CANVAS]: { chatId: 'ch1', endedAt: NOW - 30 * 60_000, endReason: 'session_replaced' } });
    expect(after.tC).toMatchObject({ kind: 'ready', [CANVAS]: { chatId: 'ch2' } });
    expect(after.tC![CANVAS]!.endedAt).toBeUndefined();
    expect(warn.mock.calls.flat().join(' ')).toContain('agent drift: turn tB');
    expect(tools.map((x) => x.name)).toEqual(['lumen_chat_events_list', 'lumen_session_list', 'lumen_chat_events_list']);
    warn.mockRestore();
  });

  describe(`checks working turns against ${CANVAS_NAME}’s own session states`, () => {
    const at = (ago: number) => new Date(NOW - ago * 60_000).toISOString();
    const session = (state: string, reason: string | null, stoppedAgo?: number) => ({ session_id: 's1', principal_id: 1, state, state_reason: reason, epoch: 1, harness: 'claude', harnesses: {}, requested_at: at(120), ready_at: at(119), last_activity_at: at(20), hard_cap_at: null, stopped_at: stoppedAgo === undefined ? null : at(stoppedAgo).replace('T', ' ').replace('Z', '+00') });
    const turnA = async (t: ReturnType<typeof convexTest>) => (await t.run((ctx) => ctx.db.query('inbox').collect())).find((i) => i[CANVAS]!.turnId === 'tA')!;
    const inFlight = async (t: ReturnType<typeof convexTest>) => flightGroups([], [], groupChats(await t.run((ctx) => ctx.db.query('inbox').collect()) as never, NOW), NOW).flatMap((g) => g.rows.map((r) => r.key));

    it.each([
      ['stopped', 'stopped_by_owner', 7, { endedAt: NOW - 7 * 60_000, endReason: 'stopped_by_owner' }],
      ['failed', 'harness_crashed', 6, { endedAt: NOW - 6 * 60_000, endReason: 'harness_crashed' }],
      ['stopping', null, undefined, { endedAt: NOW, endReason: 'session_stopping' }],
    ])('ends a turn whose session is %s, logs the drift, and the chat leaves In flight', async (state, reason, stoppedAgo, ended) => {
      const t = convexTest(schema, modules);
      const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
      events = [ev(1, 'tA', 'started', { createdAt: at(13) }), ev(2, 'tA', 'started', { replyText: '5 min in. Now: running a command.', createdAt: at(8) })];
      sessions = [session(state, reason, stoppedAgo)];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockFetch([mcp()]);
      await t.action(internal.integrations.syncConnection, { id });
      expect(await turnA(t)).toMatchObject({ kind: 'working', [CANVAS]: ended });
      expect(await inFlight(t)).toEqual([]);
      expect(warn.mock.calls.flat().join(' ')).toContain(`agent drift: turn tA in "Launch video" was working by its events, but its session s1 is ${state}`);
      expect(tools.map((x) => x.name)).toEqual(['lumen_chat_events_list', 'lumen_session_list']);
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: 'active' });
      warn.mockRestore();
    });

    it('confirms a quiet turn whose session still runs, then skips the check until LIVE_CHECK passes again', async () => {
      const t = convexTest(schema, modules);
      const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
      events = [ev(1, 'tA', 'started', { createdAt: at(40) })];
      sessions = [session('ready', null)];
      mockFetch([mcp()]);
      await t.action(internal.integrations.syncConnection, { id });
      expect((await turnA(t))[CANVAS]).toMatchObject({ liveAt: NOW });
      expect((await turnA(t))[CANVAS]!.endedAt).toBeUndefined();
      expect(await inFlight(t)).toEqual([`${CANVAS}:cv/1:ch1`]);
      tools.length = 0;
      await t.action(internal.integrations.syncConnection, { id });
      expect(tools.map((x) => x.name)).toEqual(['lumen_chat_events_list']);
    });

    it('never reads session states for a turn an event confirmed within LIVE_CHECK', async () => {
      const t = convexTest(schema, modules);
      const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
      events = [ev(1, 'tA', 'started', { createdAt: at(2) })];
      sessions = [session('stopped', 'stopped_by_owner', 1)];
      mockFetch([mcp()]);
      await t.action(internal.integrations.syncConnection, { id });
      expect(tools.map((x) => x.name)).toEqual(['lumen_chat_events_list']);
      expect((await turnA(t))[CANVAS]!.endedAt).toBeUndefined();
    });

    it('leaves a turn as it is when its session isn’t listed or the read is refused, and the sync still succeeds', async () => {
      const t = convexTest(schema, modules);
      const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
      events = [ev(1, 'tA', 'started', { createdAt: at(10) })];
      sessions = [{ ...session('stopped', 'stopped_by_owner', 5), session_id: 'other' }];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockFetch([mcp()]);
      await t.action(internal.integrations.syncConnection, { id });
      expect((await turnA(t))[CANVAS]!.endedAt ?? (await turnA(t))[CANVAS]!.liveAt).toBeUndefined();
      sessions = 'refused';
      await t.action(internal.integrations.syncConnection, { id });
      expect((await turnA(t))[CANVAS]!.endedAt ?? (await turnA(t))[CANVAS]!.liveAt).toBeUndefined();
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: 'active' });
      expect(warn.mock.calls.flat().join(' ')).toContain(`${CANVAS}: session states unavailable`);
      expect(await inFlight(t)).toEqual([`${CANVAS}:cv/1:ch1`]);
      warn.mockRestore();
    });

    it.each([['missing from the preset', 'missing'], ['not allowed', 'refused']] as const)('stops asking for an hour once the tool is %s, then asks again on its own and works when allowed', async (_why, refusal) => {
      const t = convexTest(schema, modules);
      const id = await connection(t, CANVAS, { expiresAt: NOW + 3 * 3_600_000 });
      events = [ev(1, 'tA', 'started', { createdAt: at(10) })];
      sessions = refusal;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockFetch([mcp()]);
      const asked = () => tools.filter((x) => x.name === 'lumen_session_list').length;
      await t.action(internal.integrations.syncConnection, { id });
      expect(asked()).toBe(1);
      expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: 'active', meta: { sessionsOffUntil: NOW + 3_600_000 } });
      expect(warn.mock.calls.flat().join(' ')).toContain('not asking again for an hour');
      vi.setSystemTime(NOW + 59 * 60_000);
      await t.action(internal.integrations.syncConnection, { id });
      expect(asked()).toBe(1);
      expect((await t.run((ctx) => ctx.db.get(id)))!.meta).toMatchObject({ sessionsOffUntil: NOW + 3_600_000 });
      vi.setSystemTime(NOW + 61 * 60_000);
      sessions = [session('ready', null)];
      await t.action(internal.integrations.syncConnection, { id });
      expect(asked()).toBe(2);
      expect((await turnA(t))[CANVAS]).toMatchObject({ liveAt: NOW + 61 * 60_000 });
      expect((await t.run((ctx) => ctx.db.get(id)))!.meta).not.toHaveProperty('sessionsOffUntil');
      warn.mockRestore();
    });

    it('asks again on the next sync when the read fails on the way rather than being refused', async () => {
      const t = convexTest(schema, modules);
      const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
      events = [ev(1, 'tA', 'started', { createdAt: at(10) })];
      sessions = 'down';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockFetch([mcp()]);
      await t.action(internal.integrations.syncConnection, { id });
      expect((await t.run((ctx) => ctx.db.get(id)))!.meta).not.toHaveProperty('sessionsOffUntil');
      sessions = [session('stopped', 'stopped_by_owner', 2)];
      await t.action(internal.integrations.syncConnection, { id });
      expect(tools.filter((x) => x.name === 'lumen_session_list')).toHaveLength(2);
      expect(await turnA(t)).toMatchObject({ [CANVAS]: { endedAt: NOW - 2 * 60_000, endReason: 'stopped_by_owner' } });
      warn.mockRestore();
    });
  });

  it('turns events into one item per turn and resumes from the cursor', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
    events = [
      ev(1, 'tA', 'started'),
      ev(2, 'tA', 'ready', { replyText: 'Here is the cut.', outputs: [{ fileId: 'f'.repeat(64), kind: 'video', name: 'cut.mp4', bytes: 9, width: 1920, height: 1080, durationSeconds: 12.5 }, { fileId: 'a'.repeat(64), kind: 'audio', name: 'score.mp3', bytes: 4, durationSeconds: 95 }, { fileId: 'z'.repeat(64), kind: 'model', name: 'scene.glb' }] }),
      ev(3, 'tB', 'started'),
    ];
    mockFetch([mcp(true)]);
    await t.action(internal.integrations.syncConnection, { id });
    const items = async () => (await t.run((ctx) => ctx.db.query('inbox').collect())).sort((a, b) => a.externalId.localeCompare(b.externalId));
    let [a, b] = await items();
    expect(a).toMatchObject({ provider: CANVAS, kind: 'ready', read: false, title: 'Here is the cut.', context: 'Launch video', body: 'Here is the cut.', url: 'https://brain.example/canvas/#canvas/cv%2F1', externalId: `${CANVAS}-acct:turn:tA` });
    expect(a![CANVAS]).toMatchObject({ eventId: 'e2', canvasId: 'cv/1', chatId: 'ch1', outputs: [{ kind: 'video', durationSeconds: 12.5 }, { kind: 'audio', name: 'score.mp3', durationSeconds: 95 }] });
    expect(a![CANVAS]!.outputs).toHaveLength(2);
    expect(b).toMatchObject({ kind: 'working', read: true, title: 'Working…', body: '' });
    expect(a![CANVAS]?.startedAt).toBeLessThan(a!.createdAt);
    const startedB = b!.createdAt;
    const meta = (await t.run((ctx) => ctx.db.get(id)))!.meta as { cursor: string };
    expect(meta.cursor).toBe('3');

    events.push(ev(4, 'tB', 'question', { question: { itemId: 'q1', turnId: 'tB', questions: [{ id: 'size', question: 'Which aspect?', options: [{ label: '16:9' }, { label: '9:16' }] }, { id: 'key', question: 'API key?', isSecret: true }] } }), ev(5, 'tA', 'started'));
    tools.length = 0;
    await t.action(internal.integrations.syncConnection, { id });
    expect(tools[0]).toEqual({ name: 'lumen_chat_events_list', args: { since: '3', limit: 100 } });
    [a, b] = await items();
    expect(a).toMatchObject({ kind: 'ready', [CANVAS]: { eventId: 'e2' } });
    expect(b).toMatchObject({ kind: 'question', read: false, body: 'Which aspect?\nAPI key?', [CANVAS]: { question: { itemId: 'q1' }, startedAt: startedB } });

    await t.action(api.inbox.canvasAnswer, { id: b!._id, answers: { size: ['9:16'], key: ['sk-123'] } });
    expect(tools.at(-1)).toMatchObject({ name: 'lumen_chat_answer', args: { canvasId: 'cv/1', chatId: 'ch1', itemId: 'q1', answers: { size: ['9:16'], key: ['sk-123'] } } });
    expect(tools.at(-1)!.args.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    [, b] = await items();
    expect(b![CANVAS]).toMatchObject({ answers: { size: ['9:16'] } });
    expect(JSON.stringify(b)).not.toContain('sk-123');
    await expect(t.action(api.inbox.canvasAnswer, { id: b!._id, answers: { size: ['16:9'] } })).rejects.toThrow(/already answered/);

    await expect(t.action(api.inbox.canvasMedia, { id: a!._id, fileId: 'nope' })).rejects.toThrow(/isn’t part/);
    const m = await t.action(api.inbox.canvasMedia, { id: a!._id, fileId: 'f'.repeat(64) });
    expect(m).toEqual({ url: 'https://signed.example/v.mp4', expiresAt: Date.parse('2026-10-14T18:10:00Z'), posterUrl: 'https://signed.example/p.jpg' });
    expect(tools.at(-1)).toEqual({ name: 'lumen_chat_media_url', args: { eventId: 'e2', fileId: 'f'.repeat(64) } });
    for (const url of ['file://halcyon.example/share/v.mp4', 'file:///Users/mara/.ssh/id_ed25519', 'http://signed.example/v.mp4', 'javascript:alert(1)', 'not a url']) {
      media = { ...MEDIA, url };
      await expect(t.action(api.inbox.canvasMedia, { id: a!._id, fileId: 'f'.repeat(64) }), url).rejects.toThrow(/isn’t https/);
    }
    media = { ...MEDIA, posterUrl: 'file://halcyon.example/share/p.jpg' };
    expect(await t.action(api.inbox.canvasMedia, { id: a!._id, fileId: 'f'.repeat(64) })).toEqual({ url: 'https://signed.example/v.mp4', expiresAt: Date.parse('2026-10-14T18:10:00Z') });
    media = MEDIA;

    await t.action(api.inbox.reply, { id: a!._id, text: 'Make it shorter', requestId: 'req-1' });
    expect(tools.at(-1)).toMatchObject({ name: 'lumen_chat_send', args: { canvasId: 'cv/1', chatId: 'ch1', text: 'Make it shorter', requestId: 'req-1' } });
    [a] = await items();
    expect(a!.comments?.at(-1)).toMatchObject({ author: 'You', text: 'Make it shorter' });

    const shot = { uploadId: '00000000-1111-4111-8111-000000000007' };
    await t.action(api.inbox.reply, { id: a!._id, text: 'Match this frame', requestId: 'req-2', attachments: [shot] });
    expect(tools.at(-1)).toEqual({ name: 'lumen_chat_send', args: { canvasId: 'cv/1', chatId: 'ch1', text: 'Match this frame', requestId: 'req-2', attachments: [shot] } });
    [a] = await items();
    expect(a!.comments?.at(-1)).toMatchObject({ author: 'You', text: 'Match this frame\n\n📎 1 attachment' });
    const sends = tools.length;
    await expect(t.action(api.inbox.reply, { id: a!._id, text: ' ', attachments: [shot] })).rejects.toThrow(/Write a message/);
    await expect(t.action(api.inbox.reply, { id: a!._id, text: 'x', attachments: [{ uploadId: 'not-uploaded' }] })).rejects.toThrow(/didn’t finish uploading/);
    expect(tools.length).toBe(sends);
  });

  it('keeps the files you sent from user events on their turn, and skips kinds it does not know without stopping', async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
    const file = (c: string, kind = 'image', name = `${c}.png`) => ({ id: c.repeat(64), kind, mimeType: kind === 'video' ? 'video/mp4' : 'image/png', name });
    const user = (n: number, turnId: string, attachments: object[]) => ev(n, turnId, 'user', { replyText: null, question: null, outputs: [], attachments });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    events = [
      ev(1, 'tA', 'started'),
      ev(2, 'tA', 'ready', { replyText: 'Here is the cut.', outputs: [{ fileId: 'f'.repeat(64), kind: 'video', name: 'cut.mp4', bytes: 9 }] }),
      user(3, 'tA', [file('a'), file('z', 'model', 'scene.glb')]),
      user(4, 'tB', [file('b', 'video', 'clip.mp4')]),
      ev(5, 'tB', 'compacted'),
    ];
    mockFetch([mcp()]);
    await t.action(internal.integrations.syncConnection, { id });
    const byTurn = async () => Object.fromEntries((await t.run((ctx) => ctx.db.query('inbox').collect())).map((i) => [i[CANVAS]!.turnId, i]));
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: 'active', meta: { cursor: '5' } });
    let rows = await byTurn();
    expect(rows.tA).toMatchObject({ kind: 'ready', body: 'Here is the cut.', [CANVAS]: { eventId: 'e2', outputs: [{ fileId: 'f'.repeat(64) }], attachments: [{ eventId: 'e3', fileId: 'a'.repeat(64), kind: 'image', name: 'a.png', mimeType: 'image/png' }] } });
    expect(rows.tB).toMatchObject({ kind: 'working', title: 'Working…', [CANVAS]: { attachments: [{ eventId: 'e4', fileId: 'b'.repeat(64), kind: 'video' }] } });
    expect(warn.mock.calls.flat().join(' ')).toContain('compacted');

    events.push(ev(6, 'tB', 'started'), user(7, 'tA', [file('a'), file('c')]), ev(8, 'tB', 'ready', { replyText: 'Trimmed.' }), user(9, 'tB', [file('b', 'video', 'clip.mp4')]));
    await t.action(internal.integrations.syncConnection, { id });
    rows = await byTurn();
    expect(rows.tA).toMatchObject({ kind: 'ready', body: 'Here is the cut.', [CANVAS]: { eventId: 'e2' } });
    expect(rows.tA![CANVAS]!.attachments!.map((a) => [a.eventId, a.fileId[0]])).toEqual([['e3', 'a'], ['e7', 'c']]);
    expect(rows.tB).toMatchObject({ kind: 'ready', body: 'Trimmed.', [CANVAS]: { eventId: 'e8' } });
    expect(rows.tB![CANVAS]!.attachments!.map((a) => a.eventId)).toEqual(['e4']);

    const m = await t.action(api.inbox.canvasMedia, { id: rows.tA!._id, fileId: 'c'.repeat(64) });
    expect(m.url).toBe('https://signed.example/v.mp4');
    expect(tools.at(-1)).toEqual({ name: 'lumen_chat_media_url', args: { eventId: 'e7', fileId: 'c'.repeat(64) } });
    await t.action(api.inbox.canvasMedia, { id: rows.tA!._id, fileId: 'f'.repeat(64) });
    expect(tools.at(-1)).toEqual({ name: 'lumen_chat_media_url', args: { eventId: 'e2', fileId: 'f'.repeat(64) } });
    await expect(t.action(api.inbox.canvasMedia, { id: rows.tA!._id, fileId: 'b'.repeat(64) })).rejects.toThrow(/isn’t part/);
    warn.mockRestore();
  });

  it(`shows a message ${CANVAS_NAME} queued behind a running turn as yours, once, and clears it as each next turn starts`, async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
    const queued = (n: number, requestId: string, replyText: string, attachments: object[] = []) => ev(n, requestId, 'user', { replyText, question: null, outputs: [], attachments, queued: true, requestId });
    const rows = async () => (await t.run((ctx) => ctx.db.query('inbox').collect())).sort((a, b) => a.createdAt - b.createdAt);
    const chat = async () => groupChats(await rows() as never, NOW)[0]!;
    const yours = async () => chatEntries(await chat(), false, NOW).flatMap((e) => (e.kind === 'you' ? [`${e.text}${e.queued ? ' (queued)' : ''}`] : [e.turn[CANVAS]!.turnId]));
    mockFetch([mcp()]);
    events = [ev(1, 'tA', 'started')];
    await t.action(internal.integrations.syncConnection, { id });
    const [a] = await rows();
    await t.action(api.inbox.reply, { id: a!._id, text: 'Bigger logo', requestId: 'req-1' });
    expect(tools.at(-1)).toMatchObject({ name: 'lumen_chat_send', args: { text: 'Bigger logo', requestId: 'req-1' } });

    events.push(queued(2, 'req-1', 'Bigger logo', [{ id: 'q'.repeat(64), kind: 'image', mimeType: 'image/png', name: 'ref.png' }]), queued(3, 'req-2', 'And a vertical cut'));
    await t.action(internal.integrations.syncConnection, { id });
    expect((await rows()).map((i) => i[CANVAS]!.turnId)).toEqual(['tA']);
    expect((await rows())[0]!.comments).toMatchObject([
      { author: 'You', text: 'Bigger logo', requestId: 'req-1', queued: true, files: [{ eventId: 'e2', fileId: 'q'.repeat(64), kind: 'image', name: 'ref.png' }] },
      { author: 'You', text: 'And a vertical cut', requestId: 'req-2', queued: true },
    ]);
    expect(await yours()).toEqual(['tA', 'Bigger logo (queued)', 'And a vertical cut (queued)']);
    expect(await chat()).toMatchObject({ queued: 2 });
    await t.mutation(internal.inbox.canvasSent, { id: a!._id, text: 'And a vertical cut', requestId: 'req-2' });
    expect((await rows())[0]!.comments).toHaveLength(2);
    expect((await t.action(api.inbox.canvasMedia, { id: a!._id, fileId: 'q'.repeat(64) })).url).toBe('https://signed.example/v.mp4');
    expect(tools.at(-1)).toEqual({ name: 'lumen_chat_media_url', args: { eventId: 'e2', fileId: 'q'.repeat(64) } });

    events.push(ev(4, 'tA', 'started', { replyText: '2 min in.' }), ev(5, 'tA', 'ready', { replyText: 'Done.' }), ev(6, 'tB', 'started'));
    await t.action(internal.integrations.syncConnection, { id });
    expect(await yours()).toEqual(['tA', 'Bigger logo', 'tB', 'And a vertical cut (queued)']);
    expect((await rows())[0]!.comments![0]).toMatchObject({ ranTurn: 'tB' });
    expect((await rows())[0]!.comments![0]).not.toHaveProperty('queued');

    events.push(ev(7, 'tB', 'ready', { replyText: 'Bigger.' }), ev(8, 'tC', 'started'), ev(9, 'tC', 'ready', { replyText: 'Vertical.' }));
    await t.action(internal.integrations.syncConnection, { id });
    expect(await yours()).toEqual(['tA', 'Bigger logo', 'tB', 'And a vertical cut', 'tC']);
    expect(await rows()).toHaveLength(3);
    expect((await chat()).queued).toBeUndefined();
  });

  it(`adds a message ${CANVAS_NAME} queued and Kepler sent, to the turn that was running, even when the sync reads it first`, async () => {
    const t = convexTest(schema, modules);
    const id = await connection(t, CANVAS, { expiresAt: NOW + 3_600_000 });
    mockFetch([mcp()]);
    events = [ev(1, 'tA', 'started'), ev(2, 'req-1', 'user', { replyText: 'Bigger logo', attachments: [], queued: true, requestId: 'req-1' })];
    await t.action(internal.integrations.syncConnection, { id });
    const [a] = await t.run((ctx) => ctx.db.query('inbox').collect());
    expect(a!.comments).toMatchObject([{ text: 'Bigger logo', requestId: 'req-1', queued: true }]);
    await t.mutation(internal.inbox.canvasSent, { id: a!._id, text: 'Bigger logo', requestId: 'req-1' });
    expect((await t.run((ctx) => ctx.db.get(a!._id)))!.comments).toHaveLength(1);
  });
});

describe('Phone push', () => {
  const sent: any[] = [];
  beforeEach(() => {
    sent.length = 0;
    mockFetch([[/exp\.host\/--\/api\/v2\/push\/send$/, (_u, init) => {
      const msgs = JSON.parse(String(init?.body));
      sent.push(...msgs);
      return { data: msgs.flatMap((m: any) => m.to.map((to: string) => (to.includes('gone') ? { status: 'error', details: { error: 'DeviceNotRegistered', expoPushToken: to } } : { status: 'ok', id: 'x' }))) };
    }]]);
  });
  const item = (extra: object) => ({ provider: 'slack', externalId: `a:${Math.random()}`, kind: 'mention', title: 'Ship it', body: 'Ship it today', author: 'Theo', context: '#launch', url: 'https://slack.com/x', read: false, archived: false, createdAt: NOW - 60_000, ...extra });

  it('pushes each arrival once with the unread badge, then keeps the badge in step', async () => {
    const t = convexTest(schema, modules);
    const conn = await connection(t, 'slack');
    await expect(t.mutation(api.push.register, { token: 'nope' })).rejects.toThrow(/Expo push token/);
    await t.mutation(api.push.register, { token: 'ExponentPushToken[phone]' });
    await t.mutation(api.push.register, { token: 'ExponentPushToken[gone]' });
    const ids = await t.run(async (ctx) => [
      await ctx.db.insert('inbox', item({ connectionId: conn }) as never),
      await ctx.db.insert('inbox', item({ connectionId: conn, createdAt: NOW - 3_600_000, title: 'old' }) as never),
    ]);
    await settle(t);
    expect(sent.filter((m) => m.title)).toEqual([{ to: ['ExponentPushToken[phone]', 'ExponentPushToken[gone]'], title: 'Theo · #launch', body: 'Ship it today', badge: 2, sound: 'default', _contentAvailable: true, data: { id: ids[0], handled: [] } }]);
    expect((await t.run((ctx) => ctx.db.query('pushTokens').collect())).map((x) => x.token)).toEqual(['ExponentPushToken[phone]']);

    sent.length = 0;
    await t.action(internal.push.notify, {});
    expect(sent).toEqual([]);

    await t.mutation(api.inbox.setRead, { ids: [ids[0]!], read: true });
    await settle(t);
    expect(sent).toEqual([{ to: ['ExponentPushToken[phone]'], badge: 1, _contentAvailable: true, data: { handled: [ids[0]] } }]);
  });

  it('stops pushing to a phone that unregisters, and ignores one it never knew', async () => {
    const t = convexTest(schema, modules);
    const conn = await connection(t, 'slack');
    await t.mutation(api.push.register, { token: 'ExponentPushToken[left]' });
    await t.mutation(api.push.register, { token: 'ExponentPushToken[stays]' });
    await t.mutation(api.push.unregister, { token: 'ExponentPushToken[left]' });
    await t.mutation(api.push.unregister, { token: 'ExponentPushToken[never]' });
    await settle(t);
    sent.length = 0;
    await t.run((ctx) => ctx.db.insert('inbox', item({ connectionId: conn }) as never));
    await t.action(internal.push.notify, {});
    expect(sent.map((m) => m.to)).toEqual([['ExponentPushToken[stays]']]);
  });

  it('sends a paused phone only the badge until the pause ends', async () => {
    const t = convexTest(schema, modules);
    const conn = await connection(t, 'slack');
    await t.mutation(api.push.register, { token: 'ExponentPushToken[quiet]' });
    await t.mutation(api.push.register, { token: 'ExponentPushToken[loud]' });
    await expect(t.mutation(api.push.pause, { token: 'ExponentPushToken[other]', until: NOW + 3_600_000 })).rejects.toThrow(/isn’t registered/);
    await t.mutation(api.push.pause, { token: 'ExponentPushToken[quiet]', until: NOW + 3_600_000 });
    await settle(t);
    sent.length = 0;
    await t.run((ctx) => ctx.db.insert('inbox', item({ connectionId: conn }) as never));
    await t.action(internal.push.notify, {});
    expect(sent).toEqual([
      { to: ['ExponentPushToken[loud]'], title: 'Theo · #launch', body: 'Ship it today', badge: 1, sound: 'default', _contentAvailable: true, data: { id: expect.any(String), handled: [] } },
      { to: ['ExponentPushToken[quiet]'], badge: 1, _contentAvailable: true, data: { handled: [] } },
    ]);

    await t.mutation(api.push.pause, { token: 'ExponentPushToken[quiet]', until: 0 });
    sent.length = 0;
    await t.run((ctx) => ctx.db.insert('inbox', item({ connectionId: conn }) as never));
    await t.action(internal.push.notify, {});
    expect(sent.filter((m) => m.title).map((m) => m.to)).toEqual([['ExponentPushToken[quiet]', 'ExponentPushToken[loud]']]);
  });
});

describe('agents', () => {
  const turn = (conn: Id<'connections'>, n: number, canvasId: string, kind: string, extra: object = {}) => ({
    provider: CANVAS, connectionId: conn, externalId: `agent-acct:turn:${canvasId}-${n}`, kind, title: `Turn ${n}`, body: '', author: CANVAS_NAME,
    context: canvasId, url: 'https://brain.example/canvas/', createdAt: NOW - n * 1000, read: kind === 'working', archived: false,
    [CANVAS]: { eventId: `e${n}`, canvasId, chatId: 'ch1', turnId: `${canvasId}-${n}`, outputs: [] }, ...extra,
  });

  it(`lists every ${CANVAS_NAME} turn through by_external, past the Inbox’s 300-row cap and including archived ones`, async () => {
    const t = convexTest(schema, modules);
    const canvasConn = await connection(t, CANVAS), slackConn = await connection(t, 'slack');
    await t.run(async (ctx) => {
      for (let n = 0; n < 310; n++) await ctx.db.insert('inbox', { provider: 'slack', connectionId: slackConn, externalId: `s${n}`, kind: 'mention', title: 's', body: '', author: 'Ana', context: '#x', url: '', createdAt: NOW, read: false, archived: false });
      await ctx.db.insert('inbox', turn(canvasConn, 400, 'old', 'ready') as never);
      await ctx.db.insert('inbox', turn(canvasConn, 1, 'cv', 'ready', { archived: true, read: true }) as never);
    });
    expect((await t.query(api.inbox.list, {})).some((i) => i.provider === CANVAS)).toBe(false);
    const rows = await t.query(api.agents.list, {});
    expect(rows.map((r) => r[CANVAS]!.canvasId).sort()).toEqual(['cv', 'old']);
    expect(rows.every((r) => r.provider === CANVAS)).toBe(true);
  });

  it('review marks every turn of one chat seen (or unread) and leaves other chats alone', async () => {
    const t = convexTest(schema, modules);
    const c = await connection(t, CANVAS);
    await t.run(async (ctx) => {
      await ctx.db.insert('inbox', turn(c, 3, 'a', 'ready') as never);
      await ctx.db.insert('inbox', turn(c, 2, 'a', 'failed') as never);
      await ctx.db.insert('inbox', turn(c, 1, 'b', 'ready') as never);
    });
    const read = async () => Object.fromEntries((await t.query(api.agents.list, {})).map((r) => [r.externalId.split(':').pop(), r.read]));
    await t.mutation(api.agents.review, { canvasId: 'a', chatId: 'ch1' });
    expect(await read()).toEqual({ 'a-3': true, 'a-2': true, 'b-1': false });
    await t.mutation(api.agents.review, { canvasId: 'a', chatId: 'ch1', read: false });
    expect(await read()).toEqual({ 'a-3': false, 'a-2': false, 'b-1': false });
    await t.mutation(api.agents.review, { canvasId: 'a', chatId: 'other' });
    expect(await read()).toEqual({ 'a-3': false, 'a-2': false, 'b-1': false });
  });

  it('archives a chat until its next turn, and links it to a task', async () => {
    const t = convexTest(schema, modules);
    const c = await connection(t, CANVAS);
    await t.run((ctx) => ctx.db.insert('inbox', turn(c, 5, 'a', 'ready') as never));
    await t.mutation(api.agents.archive, { canvasId: 'a', chatId: 'ch1', archived: true });
    expect(await t.query(api.agents.list, {})).toMatchObject([{ archived: true, read: true }]);
    await t.mutation(internal.inbox.upsertCanvas, { connectionId: c, accountId: 'agent-acct', items: [{ externalId: 'turn:a-6', kind: 'working', title: 'Working…', body: '', author: CANVAS_NAME, context: 'a', url: '', createdAt: NOW, [CANVAS]: { eventId: 'e6', canvasId: 'a', chatId: 'ch1', turnId: 'a-6', outputs: [] } }] });
    const rows = await t.query(api.agents.list, {});
    expect(rows.find((r) => r[CANVAS]!.turnId === 'a-6')).toMatchObject({ archived: false });
    await t.mutation(api.agents.setTask, { canvasId: 'a', chatId: 'ch1', taskId: 'task1' });
    expect((await t.query(api.agents.list, {})).map((r) => r.taskId)).toEqual(['task1', 'task1']);
    await t.mutation(api.agents.setTask, { canvasId: 'a', chatId: 'ch1', taskId: null });
    expect((await t.query(api.agents.list, {})).map((r) => r.taskId)).toEqual([undefined, undefined]);
  });

  it(`leaves ${CANVAS_NAME} working and finished turns out of the Inbox unread count`, async () => {
    const t = convexTest(schema, modules);
    const c = await connection(t, CANVAS), s = await connection(t, 'slack');
    await t.run(async (ctx) => {
      await ctx.db.insert('inbox', { provider: 'slack', connectionId: s, externalId: 's1', kind: 'mention', title: 's', body: '', author: 'Ana', context: '#x', url: '', createdAt: NOW, read: false, archived: false });
      await ctx.db.insert('inbox', turn(c, 1, 'ready', 'ready') as never);
      await ctx.db.insert('inbox', turn(c, 2, 'q', 'question', { [CANVAS]: { eventId: 'q', canvasId: 'q', chatId: 'ch1', turnId: 'q', outputs: [], question: { itemId: 'i', questions: [{ id: 'x', question: 'Which?' }] } } }) as never);
      await ctx.db.insert('inbox', turn(c, 3, 'f', 'failed') as never);
    });
    expect(await t.query(api.inbox.unreadCount, {})).toBe(3);
  });
});
