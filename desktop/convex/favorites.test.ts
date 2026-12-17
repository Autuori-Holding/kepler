// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { CANVAS } from '../src/shared/canvasAgent';

const modules = import.meta.glob('./**/*.ts');

afterEach(() => {
  vi.unstubAllEnvs();
});

async function deployment() {
  vi.stubEnv('KEPLER_DEV_OPEN', '');
  const t = convexTest(schema, modules);
  const { userId, session } = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
    await ctx.db.insert('owner', { userId, at: Date.now() });
    return { userId, session: await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 }) };
  });
  return t.withIdentity({ subject: `${userId}|${session}` });
}

describe('favorites pref', () => {
  it('keeps your favorite conversations in order, so another Mac sees the same list', async () => {
    const t = await deployment();
    const list = JSON.stringify(['capy:c1', `${CANVAS}:a1`, 'kepler:y1']);
    await t.mutation(api.prefs.set, { name: 'favorites', value: '[]', ifUnset: true });
    await t.mutation(api.prefs.set, { name: 'favorites', value: list });
    expect(await t.query(api.prefs.get, {})).toEqual({ favorites: list });
    await t.mutation(api.prefs.set, { name: 'favorites', value: '[]', ifUnset: true });
    expect((await t.query(api.prefs.get, {})).favorites).toBe(list);
  });

  it('still takes an older Mac’s list with a local: key, which a newer client drops when it reads the list', async () => {
    const t = await deployment();
    const list = JSON.stringify(['capy:c1', 'local:conn:th1']);
    await t.mutation(api.prefs.set, { name: 'favorites', value: list });
    expect(await t.query(api.prefs.get, {})).toEqual({ favorites: list });
  });

  it('refuses a list with anything that is not a conversation, a repeat, or too many', async () => {
    const t = await deployment();
    for (const value of ['{}', 'nope', JSON.stringify(['task:1']), JSON.stringify(['capy:a', 'capy:a']), JSON.stringify(Array.from({ length: 21 }, (_, i) => 'capy:' + i))])
      await expect(t.mutation(api.prefs.set, { name: 'favorites', value })).rejects.toThrow(/Unknown setting/);
    expect(await t.query(api.prefs.get, {})).toEqual({});
  });
});
