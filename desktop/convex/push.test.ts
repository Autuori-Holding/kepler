// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** A deployment with an owner signed in on a Mac and a phone; pushes are recorded in `sent`. */
async function deployment() {
  vi.stubEnv('KEPLER_DEV_OPEN', '');
  const sent: { to: string[]; title?: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    const msgs = JSON.parse(String(init?.body));
    sent.push(...msgs);
    return new Response(JSON.stringify({ data: msgs.flatMap((m: { to: string[] }) => m.to.map(() => ({ status: 'ok', id: 'x' }))) }), { status: 200 });
  });
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
    await ctx.db.insert('owner', { userId, at: Date.now() });
    const mac = await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 });
    const phone = await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 });
    return { userId, mac, phone };
  });
  const as = (session: string) => t.withIdentity({ subject: `${ids.userId}|${session}` });
  /** The tokens the next push goes to. */
  const pushedTo = async () => {
    await t.run(async (ctx) => ctx.db.insert('inbox', { connectionId: (await ctx.db.query('connections').first())?._id ?? (await ctx.db.insert('connections', { provider: 'slack', accountId: 'slack-acct', label: 'Slack', status: 'active', accessToken: 'unused', createdAt: Date.now() } as never)), provider: 'slack', externalId: `x:${Math.random()}`, kind: 'dm', title: 'DM', body: 'secret plans', author: 'Theo', context: 'DM', url: 'https://slack.com/x', read: false, archived: false, createdAt: Date.now() } as never));
    sent.length = 0;
    await t.action(internal.push.notify, {});
    return sent.filter((m) => m.title).flatMap((m) => m.to).sort();
  };
  /** A phone row left from before this release: bound to the retired access key's fingerprint, or to nothing. */
  const leftover = (token: string, keyTag?: string) => t.run((ctx) => ctx.db.insert('pushTokens', { token, createdAt: Date.now(), ...(keyTag ? { keyTag } : {}) }));
  return { t, as, pushedTo, leftover, ...ids };
}

describe('push tokens follow whoever registered them', () => {
  it('stops pushing to a phone added by a device once that device is signed out', async () => {
    const { t, as, mac, phone, pushedTo } = await deployment();
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[mine]' });
    await as(mac).mutation(api.account.signOutDevice, { id: phone });
    expect(await t.run((ctx) => ctx.db.query('pushTokens').collect())).toEqual([]);
    expect(await pushedTo()).toEqual([]);
  });

  it('drops a phone whose session ended some other way, before pushing to it', async () => {
    const { t, as, phone, pushedTo } = await deployment();
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[mine]' });
    await t.run(async (ctx) => ctx.db.delete(phone));
    expect(await pushedTo()).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query('pushTokens').collect())).toEqual([]);
  });

  it('drops phones the access key added, and phones from before Kepler kept track, at the next push', async () => {
    const { t, as, phone, pushedTo, leftover } = await deployment();
    await leftover('ExponentPushToken[keyed]', '0a1b2c3d4e5f');
    await leftover('ExponentPushToken[untracked]');
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[mine]' });
    expect(await pushedTo()).toEqual(['ExponentPushToken[mine]']);
    expect((await t.run((ctx) => ctx.db.query('pushTokens').collect())).map((r) => r.token)).toEqual(['ExponentPushToken[mine]']);
  });

  it('binds a key-added phone to the session once the signed-in phone registers it again', async () => {
    const { t, as, mac, phone, pushedTo, leftover } = await deployment();
    await leftover('ExponentPushToken[mine]', '0a1b2c3d4e5f');
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[mine]', name: 'Mara’s phone' });
    const [row] = await t.run((ctx) => ctx.db.query('pushTokens').collect());
    expect(row).toMatchObject({ sessionId: phone, name: 'Mara’s phone' });
    expect(row?.keyTag).toBeUndefined();
    expect(await pushedTo()).toEqual(['ExponentPushToken[mine]']);
    await as(mac).mutation(api.account.signOutDevice, { id: phone });
    expect(await pushedTo()).toEqual([]);
  });

  it('adds no phone for a caller without a session, key or not', async () => {
    const { t } = await deployment();
    vi.stubEnv('KEPLER_ACCESS_KEY', 'old-key');
    await expect(t.mutation(api.push.register, { token: 'ExponentPushToken[planted]' })).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.mutation(api.push.register, { key: 'old-key', token: 'ExponentPushToken[planted]' } as never)).rejects.toThrow(/Unexpected field `key`/);
    expect(await t.run((ctx) => ctx.db.query('pushTokens').collect())).toEqual([]);
  });
});

describe('Settings → Devices: phones receiving notifications', () => {
  it('lists every phone with how it was added and never the whole token, and Remove stops its pushes', async () => {
    const { t, as, mac, phone, pushedTo, leftover } = await deployment();
    await as(phone).mutation(api.account.nameDevice, { name: 'Phone session' });
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[abcdef123456]', name: '  Mara’s phone  ' });
    await leftover('ExpoPushToken[zzzz9876]');
    const list = await as(mac).query(api.push.phones, {});
    expect(list.map(({ name, via, device, tail }) => ({ name, via, device, tail })).sort((a, b) => a.tail.localeCompare(b.tail))).toEqual([
      { name: 'Mara’s phone', via: 'session', device: 'Phone session', tail: '3456' },
      { name: '', via: 'unknown', device: undefined, tail: '9876' },
    ]);
    expect(JSON.stringify(list)).not.toMatch(/PushToken|abcdef|zzzz/);
    await expect(t.query(api.push.phones, {})).rejects.toThrow(/^Sign in to Kepler/);
    await as(mac).mutation(api.push.remove, { id: list.find((p) => p.via === 'unknown')!.id });
    expect(await pushedTo()).toEqual(['ExponentPushToken[abcdef123456]']);
    await expect(t.mutation(api.push.remove, { id: list[0]!.id })).rejects.toThrow(/^Sign in to Kepler/);
  });
});

describe('push text follows the Language setting', () => {
  it('writes each phone its own language on System, and every phone the picked one otherwise', async () => {
    const { t, as, mac, phone, pushedTo } = await deployment();
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[es]', language: 'es' });
    await as(mac).mutation(api.push.register, { token: 'ExponentPushToken[old]' });
    const sent: { to: string[]; title?: string }[] = [];
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => (sent.push(...JSON.parse(String(init?.body))), send(url, init)));
    const titles = async () => {
      await pushedTo();
      for (let n = 0; n < 3; n++) await t.run(async (ctx) => ctx.db.insert('inbox', { connectionId: (await ctx.db.query('connections').first())!._id, provider: 'slack', externalId: `y:${Math.random()}`, kind: 'dm', title: 'DM', body: 'more plans', author: 'Ana', context: 'DM', url: 'https://slack.com/y', read: false, archived: false, createdAt: Date.now() } as never));
      sent.length = 0;
      await pushedTo();
      return sent.filter((m) => m.title).map((m) => [m.to.join(), m.title]);
    };
    const system = await titles();
    expect(system.map(([to]) => to).sort()).toEqual(['ExponentPushToken[es]', 'ExponentPushToken[old]']);
    expect(new Set(system.map(([, title]) => title)).size).toBe(2);
    await as(phone).mutation(api.prefs.set, { name: 'language', value: 'de' });
    const picked = await titles();
    expect(picked.map(([to]) => to)).toEqual(['ExponentPushToken[es],ExponentPushToken[old]']);
    expect(picked[0]?.[1]).not.toEqual(system.find(([to]) => to === 'ExponentPushToken[old]')?.[1]);
    expect(await t.run(async (ctx) => (await ctx.db.query('pushTokens').collect()).map((p) => p.language ?? 'none').sort())).toEqual(['es', 'none']);
  });
});

describe('Expo access token', () => {
  it('sends EXPO_ACCESS_TOKEN as a bearer token when it is set, and no Authorization header when it is not', async () => {
    const { as, phone, pushedTo } = await deployment();
    await as(phone).mutation(api.push.register, { token: 'ExponentPushToken[mine]' });
    const send = globalThis.fetch, auth: (string | null)[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => (auth.push(new Headers(init?.headers).get('authorization')), send(url, init)));
    expect(await pushedTo()).toEqual(['ExponentPushToken[mine]']);
    vi.stubEnv('EXPO_ACCESS_TOKEN', 'expo-token-example');
    expect(await pushedTo()).toEqual(['ExponentPushToken[mine]']);
    expect(auth).toEqual([null, 'Bearer expo-token-example']);
  });
});
