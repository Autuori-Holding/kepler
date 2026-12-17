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

/** A signed-in phone registered for pushes; each arrival is pushed at once and recorded in `sent`. */
async function deployment() {
  vi.stubEnv('KEPLER_DEV_OPEN', '');
  const sent: { to: string[]; title?: string; badge?: number }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    const msgs = JSON.parse(String(init?.body));
    sent.push(...msgs);
    return new Response(JSON.stringify({ data: msgs.flatMap((m: { to: string[] }) => m.to.map(() => ({ status: 'ok', id: 'x' }))) }), { status: 200 });
  });
  const t = convexTest(schema, modules);
  const { userId, phone } = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
    await ctx.db.insert('owner', { userId, at: Date.now() });
    return { userId, phone: await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 }) };
  });
  const me = t.withIdentity({ subject: userId + '|' + phone });
  await me.mutation(api.push.register, { token: 'ExponentPushToken[mara]' });
  /** Pushes one new item from `provider` and returns what went out. */
  const arrive = async (provider: 'slack' | 'asana') => {
    await t.run(async (ctx) => {
      const connectionId = await ctx.db.insert('connections', { provider, accountId: provider + '-acct', label: provider, status: 'active', accessToken: 'unused', createdAt: Date.now() } as never);
      await ctx.db.insert('inbox', { connectionId, provider, externalId: 'x:' + Math.random(), kind: 'dm', title: 'DM', body: 'the storyboard is in', author: 'Theo', context: 'DM', url: 'https://example.com/x', read: false, archived: false, createdAt: Date.now() } as never);
    });
    sent.length = 0;
    await t.action(internal.push.notify, {});
    return { notified: sent.filter((m) => m.title).length, badged: sent.filter((m) => !m.title).flatMap((m) => m.to) };
  };
  return { t, me, arrive };
}

describe('notification sources', () => {
  it('leave a source you turned off out of pushes, and still update the badge', async () => {
    const { me, arrive } = await deployment();
    await me.mutation(api.prefs.set, { name: 'notifyOff', value: 'slack' });
    expect(await arrive('slack')).toEqual({ notified: 0, badged: ['ExponentPushToken[mara]'] });
    expect((await arrive('asana')).notified).toBe(1);
    await me.mutation(api.prefs.set, { name: 'notifyOff', value: '' });
    expect((await arrive('slack')).notified).toBe(1);
  });

  it('turn one phone off without touching its badge, and back on', async () => {
    const { me, arrive } = await deployment();
    await me.mutation(api.push.setOff, { token: 'ExponentPushToken[mara]', off: true });
    expect(await arrive('slack')).toEqual({ notified: 0, badged: ['ExponentPushToken[mara]'] });
    await me.mutation(api.push.setOff, { token: 'ExponentPushToken[mara]', off: false });
    expect((await arrive('slack')).notified).toBe(1);
    await expect(me.mutation(api.push.setOff, { token: 'ExponentPushToken[nobody]', off: true })).rejects.toThrow(/isn’t registered/);
  });

  it('store only known sources, each once', async () => {
    const { me } = await deployment();
    await me.mutation(api.prefs.set, { name: 'notifyOff', value: 'asana,sessions' });
    await expect(me.mutation(api.prefs.set, { name: 'notifyOff', value: 'email' })).rejects.toThrow(/Unknown setting/);
    await expect(me.mutation(api.prefs.set, { name: 'notifyOff', value: 'slack,slack' })).rejects.toThrow(/Unknown setting/);
    expect((await me.query(api.prefs.get, {})).notifyOff).toBe('asana,sessions');
  });
});
