// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A deployment with an owner and two signed-in sessions, made directly (auth.test.ts covers signing in itself). */
async function owned() {
  vi.stubEnv('KEPLER_DEV_OPEN', '');
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
    await ctx.db.insert('owner', { userId, at: Date.now() });
    const mac = await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 });
    const laptop = await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 });
    await ctx.db.insert('authRefreshTokens', { sessionId: laptop, expirationTime: Date.now() + 3_600_000 });
    return { userId, mac, laptop };
  });
  return { t, ...ids, as: (session: string) => t.withIdentity({ subject: `${ids.userId}|${session}` }) };
}

describe('account.me', () => {
  it('names the owner and their profile, for the owner’s session only', async () => {
    const { t, mac, as } = await owned();
    await t.run(async (ctx) => {
      await ctx.db.insert('prefs', { name: 'profileName', value: 'Mara Quinn' });
      await ctx.db.insert('prefs', { name: 'profileTitle', value: 'Studio Lumen' });
    });
    const me = { email: 'owner@example.com', name: 'Mara Quinn', title: 'Studio Lumen', photo: '' };
    expect(await as(mac).query(api.account.me, {})).toEqual(me);
    await expect(t.query(api.account.me, {})).rejects.toThrow(/^Sign in to Kepler/);
  });

  it('answers no email on an open development deployment with no owner yet', async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.account.me, {})).toEqual({ email: null, name: '', title: '', photo: '' });
  });
});

describe('Settings → Devices', () => {
  it('lists the owner’s sessions, this one first and named', async () => {
    const { t, mac, laptop, as } = await owned();
    await as(mac).mutation(api.account.nameDevice, { name: '  Studio Mac  ' });
    const list = await as(mac).query(api.account.devices, {});
    expect(list.map((d) => [d.id, d.name, d.current])).toEqual([
      [mac, 'Studio Mac', true],
      [laptop, 'Unnamed device', false],
    ]);
    await expect(t.query(api.account.devices, {})).rejects.toThrow(/^Sign in to Kepler/);
  });

  it('signs one device out: its session, tokens and name go, and its next call is refused', async () => {
    const { t, mac, laptop, as } = await owned();
    await as(laptop).mutation(api.account.nameDevice, { name: 'Laptop' });
    await as(mac).mutation(api.account.signOutDevice, { id: laptop });
    expect((await as(mac).query(api.account.devices, {})).map((d) => d.id)).toEqual([mac]);
    expect(await t.run(async (ctx) => [(await ctx.db.query('authRefreshTokens').collect()).length, (await ctx.db.query('devices').collect()).length])).toEqual([0, 0]);
    await expect(as(laptop).query(api.data.snapshot, {})).rejects.toThrow(/^Sign in to Kepler/);
    await as(mac).mutation(api.data.init, {});
  });

  it('signs out only the owner’s devices, and only for a signed-in caller', async () => {
    const { t, mac, laptop, as } = await owned();
    const stranger = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', { email: 'someone@example.com' });
      return ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 });
    });
    await expect(t.mutation(api.account.signOutDevice, { id: laptop })).rejects.toThrow(/^Sign in to Kepler/);
    expect(await t.run((ctx) => ctx.db.get(laptop))).not.toBeNull();
    await as(mac).mutation(api.account.signOutDevice, { id: stranger });
    expect(await t.run((ctx) => ctx.db.get(stranger))).not.toBeNull();
    await as(mac).mutation(api.account.signOutDevice, { id: laptop });
    expect(await t.run((ctx) => ctx.db.get(laptop))).toBeNull();
  });

  it('refuses to name a device for a caller without a session', async () => {
    const { t } = await owned();
    await expect(t.mutation(api.account.nameDevice, { name: 'Key Mac' })).rejects.toThrow(/^Sign in to Kepler/);
    expect(await t.run((ctx) => ctx.db.query('devices').collect())).toEqual([]);
  });
});
