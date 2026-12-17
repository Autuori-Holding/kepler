// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { integrationTables } from './integrationsSchema';
import base from './schema';
import { sealedBefore } from './sealed.fixture';
import { isSealed, openToken, sealToken, type SealedAt } from './tokens';

/** A token in the format from before key ids, sealed the way Kepler sealed it then. */
async function sealV1(token: string, b64: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token)));
  const b = (u: Uint8Array) => btoa(String.fromCharCode(...u));
  return `kepler-enc:v1:${b(iv)}:${b(ct)}`;
}

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-14T18:00:00Z');
const KEY_A = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const KEY_B = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const AT: SealedAt = { table: 'connections', field: 'accessToken', id: 'row-1' };

let bearers: string[] = [];
let refreshes: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_A);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'google-id');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-secret');
  bearers = [];
  refreshes = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const auth = new Headers(init?.headers).get('Authorization');
    if (auth) bearers.push(auth);
    if (/oauth2\.googleapis\.com\/token/.test(url)) {
      const body = new URLSearchParams(String(init?.body));
      if (body.get('grant_type') === 'refresh_token') {
        refreshes.push(body.get('refresh_token') ?? '');
        return json({ access_token: 'g-access-2', expires_in: 3600 });
      }
      return json({ access_token: 'g-access', refresh_token: 'g-refresh', expires_in: 3600, scope: 'openid https://www.googleapis.com/auth/calendar.readonly' });
    }
    if (/openidconnect\.googleapis\.com\/v1\/userinfo/.test(url)) return json({ sub: '123', email: 'owner@example.com' });
    if (/calendarList/.test(url)) return json({ items: [] });
    return new Response('unmocked', { status: 404 });
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = (t: ReturnType<typeof convexTest>) => t.finishAllScheduledFunctions(vi.runAllTimers);

describe('sealToken and openToken', () => {
  it('round-trip under KEPLER_ENCRYPTION_KEY with a fresh IV each time', async () => {
    const a = await sealToken('xoxp-secret', AT), b = await sealToken('xoxp-secret', AT);
    expect(a).toMatch(/^kepler-enc:v3:[0-9a-f]{8}:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('xoxp');
    expect(await openToken(a, AT)).toBe('xoxp-secret');
    expect(await sealToken(a, AT)).toBe(a);
  });

  it('refuse a plain token, and pass the empty token through', async () => {
    await expect(openToken('ya29.plain', AT)).rejects.toThrow(/stored unencrypted/);
    expect(await sealToken('', AT)).toBe('');
    expect(await openToken('', AT)).toBe('');
  });

  it('refuse a token sealed under another key', async () => {
    const sealed = await sealToken('xoxp-secret', AT);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_B);
    await expect(openToken(sealed, AT)).rejects.toThrow(/doesn’t decrypt/);
  });

  it('refuse a key that is not 32 bytes', async () => {
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', btoa('too short'));
    await expect(sealToken('x', AT)).rejects.toThrow(/32 bytes/);
  });

  it('never store a plain token, even on an open development deployment, and never read a sealed token without the key', async () => {
    const sealed = await sealToken('xoxp-secret', AT);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', '');
    vi.stubEnv('KEPLER_DEV_OPEN', '1');
    await expect(sealToken('xoxp-secret', AT)).rejects.toThrow(/no KEPLER_ENCRYPTION_KEY/);
    await expect(openToken(sealed, AT)).rejects.toThrow(/no KEPLER_ENCRYPTION_KEY/);
  });
});

describe('binding a token to where it is stored', () => {
  it('opens a v3 token only in the table, field and row it was sealed for', async () => {
    const sealed = await sealToken('xoxp-secret', AT);
    expect(await openToken(sealed, AT)).toBe('xoxp-secret');
    for (const elsewhere of [{ ...AT, id: 'row-2' }, { ...AT, field: 'refreshToken' }, { table: 'toolSources', field: 'token', id: 'row-1' }, { ...AT, id: '' }] as SealedAt[]) {
      await expect(openToken(sealed, elsewhere)).rejects.toThrow(/doesn’t decrypt/);
    }
  });

  it('opens a token sealed before its row existed in any row of that table and field, and nowhere else', async () => {
    const waiting = await sealToken('xoxp-secret', { ...AT, id: '' });
    expect(await openToken(waiting, AT)).toBe('xoxp-secret');
    expect(await openToken(waiting, { ...AT, id: 'row-2' })).toBe('xoxp-secret');
    await expect(openToken(waiting, { ...AT, field: 'refreshToken' })).rejects.toThrow(/doesn’t decrypt/);
  });

  it('authenticates the key id: a token whose key id was changed fails', async () => {
    vi.stubEnv('KEPLER_ENCRYPTION_KEY_PREVIOUS', KEY_B);
    const sealed = await sealToken('xoxp-secret', AT);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_B);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY_PREVIOUS', KEY_A);
    const otherKid = (await sealToken('x', AT)).split(':')[2]!;
    await expect(openToken(sealed.replace(/^kepler-enc:v3:[0-9a-f]{8}:/, `kepler-enc:v3:${otherKid}:`), AT)).rejects.toThrow(/doesn’t decrypt/);
    expect(await openToken(sealed, AT)).toBe('xoxp-secret');
  });

  it('still opens v2 and v1 tokens from before binding, in any field, and seals new ones as v3', async () => {
    const v2 = await sealedBefore('ya29.v2'), v1 = await sealV1('ya29.v1', KEY_A);
    expect(v2).toMatch(/^kepler-enc:v2:/);
    for (const at of [AT, { table: 'voiceKeys', field: 'apiKey', id: 'x' }] as SealedAt[]) {
      expect(await openToken(v2, at)).toBe('ya29.v2');
      expect(await openToken(v1, at)).toBe('ya29.v1');
    }
    expect(await sealToken('new', AT)).toMatch(/^kepler-enc:v3:/);
  });
});

describe('rotating KEPLER_ENCRYPTION_KEY', () => {
  const kidOf = (s: string) => s.split(':')[2];

  it('names the key in each token, so the same key gives the same id and another key a different one', async () => {
    const a = await sealToken('x', AT);
    expect(kidOf(await sealToken('y', AT))).toBe(kidOf(a));
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_B);
    expect(kidOf(await sealToken('x', AT))).not.toBe(kidOf(a));
  });

  it('opens a token sealed under KEPLER_ENCRYPTION_KEY_PREVIOUS, and seals new ones only under the new key', async () => {
    const old = await sealToken('xoxp-secret', AT);
    const v1 = await sealV1('ya29.legacy', KEY_A);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_B);
    await expect(openToken(old, AT)).rejects.toThrow(/doesn’t decrypt/);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY_PREVIOUS', KEY_A);
    expect(await openToken(old, AT)).toBe('xoxp-secret');
    expect(await openToken(v1, AT)).toBe('ya29.legacy');
    const fresh = await sealToken('xoxp-secret', AT);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY_PREVIOUS', '');
    expect(await openToken(fresh, AT)).toBe('xoxp-secret');
  });

  it('still opens a v1 token from before key ids under the same key', async () => {
    expect(await openToken(await sealV1('xoxp-legacy', KEY_A), AT)).toBe('xoxp-legacy');
  });

  it('reseal binds every secret in every table to its row under the new key, and staleCount reads 0 after', async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const conn = await ctx.db.insert('connections', { provider: 'google', accountId: 'g', label: 'g', status: 'active', accessToken: await sealedBefore('g-access'), refreshToken: await sealV1('g-refresh', KEY_A), createdAt: NOW });
      const empty = await ctx.db.insert('connections', { provider: 'slack', accountId: 's', label: 's', status: 'active', accessToken: '', createdAt: NOW });
      const agent = await ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: '', status: 'active', createdAt: NOW, updatedAt: NOW });
      await ctx.db.patch(agent, { secret: await sealToken('capy-key', { table: 'agentConnections', field: 'secret', id: agent }) });
      const model = await ctx.db.insert('modelProviders', { kind: 'openai', apiKey: await sealToken('sk-model', { table: 'modelProviders', field: 'apiKey', id: '' }), model: 'gpt', active: true, createdAt: NOW });
      const tool = await ctx.db.insert('toolSources', { name: 'mcp', url: 'https://mcp.example.com/mcp', token: await sealedBefore('mcp-token'), tools: [], createdAt: NOW });
      return { conn, empty, agent, model, tool };
    });
    expect(await t.action(internal.tokens.staleCount, {})).toBe(3);

    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_B);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY_PREVIOUS', KEY_A);
    expect(await t.action(internal.tokens.staleCount, {})).toBe(4);
    expect(await t.action(internal.tokens.reseal, {})).toEqual({ resealed: 5, skipped: 0, failed: 0 });
    expect(await t.action(internal.tokens.staleCount, {})).toBe(0);
    expect(await t.action(internal.tokens.reseal, {})).toEqual({ resealed: 0, skipped: 0, failed: 0 });

    vi.stubEnv('KEPLER_ENCRYPTION_KEY_PREVIOUS', '');
    const rows = await t.run(async (ctx) => ({ conn: (await ctx.db.get(ids.conn))!, empty: (await ctx.db.get(ids.empty))!, agent: (await ctx.db.get(ids.agent))!, model: (await ctx.db.get(ids.model))!, tool: (await ctx.db.get(ids.tool))! }));
    const stored: [string, SealedAt][] = [
      [rows.conn.accessToken, { table: 'connections', field: 'accessToken', id: ids.conn }],
      [rows.conn.refreshToken!, { table: 'connections', field: 'refreshToken', id: ids.conn }],
      [rows.agent.secret!, { table: 'agentConnections', field: 'secret', id: ids.agent }],
      [rows.model.apiKey, { table: 'modelProviders', field: 'apiKey', id: ids.model }],
      [rows.tool.token, { table: 'toolSources', field: 'token', id: ids.tool }],
    ];
    expect(await Promise.all(stored.map(([s, at]) => openToken(s, at)))).toEqual(['g-access', 'g-refresh', 'capy-key', 'sk-model', 'mcp-token']);
    expect(stored.every(([s]) => s.startsWith('kepler-enc:v3:'))).toBe(true);
    await expect(openToken(rows.model.apiKey, { table: 'modelProviders', field: 'apiKey', id: ids.tool })).rejects.toThrow(/doesn’t decrypt/);
    expect(rows.empty.accessToken).toBe('');
  });

  it('leaves rows from before binding working when reseal never runs, and binds them in place when it does', async () => {
    const t = convexTest(schema, modules);
    const v2 = await sealedBefore('g-access');
    const id = await t.run((ctx) => ctx.db.insert('connections', { provider: 'google', accountId: 'g', label: 'owner@example.com', status: 'active', accessToken: v2, expiresAt: NOW + 3_600_000, createdAt: NOW }));
    await t.action(internal.integrations.syncConnection, { id });
    expect(bearers.at(-1)).toBe('Bearer g-access');
    expect((await t.run((ctx) => ctx.db.get(id)))!.accessToken).toBe(v2);
    expect(await t.action(internal.tokens.staleCount, {})).toBe(1);

    expect(await t.action(internal.tokens.reseal, {})).toEqual({ resealed: 1, skipped: 0, failed: 0 });
    const bound = (await t.run((ctx) => ctx.db.get(id)))!.accessToken;
    expect(bound).toMatch(/^kepler-enc:v3:/);
    expect(await openToken(bound, { table: 'connections', field: 'accessToken', id })).toBe('g-access');
    bearers = [];
    await t.action(internal.integrations.syncConnection, { id });
    expect(bearers.at(-1)).toBe('Bearer g-access');
  });

  it('refuses a bound token moved to another row, and reseal leaves it there as failed', async () => {
    const t = convexTest(schema, modules);
    const [a, b] = await t.run(async (ctx) => {
      const row = (accountId: string) => ctx.db.insert('connections', { provider: 'google', accountId, label: accountId, status: 'active', accessToken: '', expiresAt: NOW + 3_600_000, createdAt: NOW });
      const a = await row('a'), b = await row('b');
      const sealed = await sealToken('g-access', { table: 'connections', field: 'accessToken', id: a });
      await ctx.db.patch(a, { accessToken: sealed });
      await ctx.db.patch(b, { accessToken: sealed });
      return [a, b];
    });
    await t.action(internal.integrations.syncConnection, { id: b });
    expect((await t.run((ctx) => ctx.db.get(b)))!).toMatchObject({ status: 'error', error: expect.stringMatching(/doesn’t decrypt/) });
    expect(bearers).toEqual([]);
    expect(await t.action(internal.tokens.reseal, {})).toEqual({ resealed: 0, skipped: 0, failed: 1 });
    await t.action(internal.integrations.syncConnection, { id: a });
    expect(bearers).toEqual(['Bearer g-access']);
  });

  it('reseal leaves a secret no key opens, and a plain one, and counts them', async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_B);
    const lost = await sealToken('sealed-under-a-lost-key', AT);
    vi.stubEnv('KEPLER_ENCRYPTION_KEY', KEY_A);
    await t.run(async (ctx) => {
      await ctx.db.insert('connections', { provider: 'google', accountId: 'lost', label: 'lost', status: 'active', accessToken: lost, createdAt: NOW });
      await ctx.db.insert('connections', { provider: 'google', accountId: 'plain', label: 'plain', status: 'active', accessToken: 'ya29.plain', createdAt: NOW });
    });
    expect(await t.action(internal.tokens.reseal, {})).toEqual({ resealed: 0, skipped: 0, failed: 1 });
    expect(await t.action(internal.tokens.staleCount, {})).toBe(2);
    const stored = await t.run((ctx) => ctx.db.query('connections').collect());
    expect(stored.map((c) => c.accessToken)).toEqual([lost, 'ya29.plain']);
  });

  it('replaceSealed keeps a token a refresh stored meanwhile', async () => {
    const t = convexTest(schema, modules);
    const before = await sealToken('old', AT), refreshed = await sealToken('refreshed', AT), resealed = await sealToken('old', AT);
    const id = await t.run((ctx) => ctx.db.insert('connections', { provider: 'google', accountId: 'g', label: 'g', status: 'active', accessToken: refreshed, createdAt: NOW }));
    expect(await t.mutation(internal.tokens.replaceSealed, { table: 'connections', id, field: 'accessToken', from: before, to: resealed })).toBe(false);
    expect((await t.run((ctx) => ctx.db.get(id)))!.accessToken).toBe(refreshed);
    await expect(t.mutation(internal.tokens.replaceSealed, { table: 'connections', id, field: 'label', from: 'g', to: resealed })).rejects.toThrow(/Not a sealed field/);
  });
});

describe('connection tokens at rest', () => {
  it('a new connection stores sealed tokens and syncs with the plain one', async () => {
    const t = convexTest(schema, modules);
    const state = new URL((await t.mutation(api.integrations.startConnect, { provider: 'google' })).url).searchParams.get('state')!;
    expect((await t.fetch(`/oauth/google/callback?code=the-code&state=${state}`)).status).toBe(200);
    await settle(t);
    const [c] = await t.run((ctx) => ctx.db.query('connections').collect());
    expect(isSealed(c!.accessToken) && isSealed(c!.refreshToken!)).toBe(true);
    expect(JSON.stringify(c)).not.toMatch(/g-access|g-refresh/);
    expect(await openToken(c!.accessToken, { table: 'connections', field: 'accessToken', id: c!._id })).toBe('g-access');
    expect(c!.accessToken).toMatch(/^kepler-enc:v3:/);
    expect(await t.action(internal.tokens.staleCount, {})).toBe(0);
    expect(c!.status).toBe('active');
    expect(bearers.at(-1)).toBe('Bearer g-access');
  });

  it('a refresh sends the plain refresh token and stores the new tokens sealed', async () => {
    const t = convexTest(schema, modules);
    const id = await t.run(async (ctx) => ctx.db.insert('connections', {
      provider: 'google', accountId: 'g', label: 'owner@example.com', status: 'active', accessToken: await sealedBefore('ya29.old'), refreshToken: await sealedBefore('g-refresh'), expiresAt: NOW - 1, createdAt: NOW,
    })) as Id<'connections'>;
    await t.action(internal.integrations.syncConnection, { id });
    expect(refreshes).toEqual(['g-refresh']);
    expect(bearers.at(-1)).toBe('Bearer g-access-2');
    const c = (await t.run((ctx) => ctx.db.get(id)))!;
    expect(c.status).toBe('active');
    expect(await openToken(c.accessToken, { table: 'connections', field: 'accessToken', id })).toBe('g-access-2');
    expect(await openToken(c.refreshToken!, { table: 'connections', field: 'refreshToken', id })).toBe('g-refresh');
    expect(await t.action(internal.tokens.staleCount, {})).toBe(0);
    expect(isSealed(c.accessToken) && isSealed(c.refreshToken!)).toBe(true);
  });

  it('refuses a plain token left on a row, sends nothing with it, and asks you to reconnect', async () => {
    const t = convexTest(schema, modules);
    const row = (accountId: string, extra: object) => t.run((ctx) => ctx.db.insert('connections', { provider: 'google', accountId, label: accountId, status: 'active', createdAt: NOW, ...extra } as never)) as Promise<Id<'connections'>>;
    const access = await row('access', { accessToken: 'ya29.plain', expiresAt: NOW + 3_600_000 });
    const refresh = await row('refresh', { accessToken: await sealedBefore('ya29.old'), refreshToken: 'g-refresh', expiresAt: NOW - 1 });
    for (const id of [access, refresh]) {
      await t.action(internal.integrations.syncConnection, { id });
      expect((await t.run((ctx) => ctx.db.get(id)))!).toMatchObject({ status: 'error', error: expect.stringMatching(/stored unencrypted.*Reconnect/) });
    }
    expect(bearers).toEqual([]);
    expect(refreshes).toEqual([]);
  });

  it('plainCount counts the rows that still hold a plain token, and returns no token', async () => {
    const t = convexTest(schema, modules);
    const row = (accountId: string, extra: object) => t.run((ctx) => ctx.db.insert('connections', { provider: 'google', accountId, label: accountId, status: 'active', createdAt: NOW, ...extra } as never));
    expect(await t.query(internal.tokens.plainCount, {})).toBe(0);
    await row('sealed', { accessToken: await sealedBefore('ya29.sealed'), refreshToken: await sealedBefore('g-refresh') });
    await row('empty', { provider: 'slack', accessToken: '' });
    expect(await t.query(internal.tokens.plainCount, {})).toBe(0);
    await row('access', { accessToken: 'ya29.plain' });
    await row('refresh', { accessToken: await sealedBefore('ya29.sealed'), refreshToken: 'g-refresh' });
    expect(await t.query(internal.tokens.plainCount, {})).toBe(2);
  });

  it('plainCount covers agentConnections, modelProviders and toolSources too', async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert('agentConnections', { kind: 'http', label: 'Agent', secret: 'plain-bearer', status: 'active', createdAt: NOW, updatedAt: NOW });
      await ctx.db.insert('modelProviders', { kind: 'openai', apiKey: 'sk-plain', model: 'gpt', active: true, createdAt: NOW });
      await ctx.db.insert('toolSources', { name: 'mcp', url: 'https://mcp.example.com/mcp', token: 'plain-token', tools: [], createdAt: NOW });
      await ctx.db.insert('toolSources', { name: 'open', url: 'https://open.example.com/mcp', token: '', tools: [], createdAt: NOW });
    });
    expect(await t.query(internal.tokens.plainCount, {})).toBe(3);
  });
});
