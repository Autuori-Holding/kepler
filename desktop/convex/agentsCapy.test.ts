/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';
import { sealedBefore } from './sealed.fixture';

const modules = import.meta.glob('./**/*.ts');

/** A fake Capy that knows one key and lists no Captains, recording the key each call used. */
function capy(good = 'capy-saved') {
  const auths: (string | null)[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init: RequestInit = {}) => {
    const auth = new Headers(init.headers).get('Authorization');
    auths.push(auth);
    if (auth !== `Bearer ${good}` && auth !== 'Bearer capy-env') return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }));
  return auths;
}

beforeEach(() => {
  vi.stubEnv('KEPLER_DEV_OPEN', '1');
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
  vi.stubEnv('CAPY_API_URL', 'https://capy.invalid/api/v1');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const row = (t: ReturnType<typeof convexTest>) => t.run((ctx) => ctx.db.query('agentConnections').first());

describe('Capy key in Settings → Agents', () => {
  it('needs a key saved here, even with a CAPY_API_KEY still set on the deployment', async () => {
    vi.stubEnv('CAPY_API_KEY', 'capy-env');
    const t = convexTest(schema, modules), auths = capy();
    expect(await t.query(api.agents.connections, {})).toEqual([]);
    await expect(t.action(api.capy.list, {})).rejects.toThrow('Capy isn’t connected yet');
    expect(auths).toEqual([]);
  });

  it('checks a new key with Capy, stores it sealed, and uses it', async () => {
    const t = convexTest(schema, modules), auths = capy();
    await expect(t.action(api.agents.connectCapy, { apiKey: 'capy-wrong' })).rejects.toThrow('Capy turned the API key down');
    expect(await row(t)).toBeNull();
    await t.action(api.agents.connectCapy, { apiKey: '  capy-saved \n' });
    const saved = (await row(t))!;
    expect(saved.secret).toMatch(/^kepler-enc:v3:/);
    expect(saved.secret).not.toContain('capy-saved');
    auths.length = 0;
    await t.action(api.capy.list, {});
    expect(auths).toEqual(['Bearer capy-saved']);
    const list = await t.query(api.agents.connections, {});
    expect(list[0]).toMatchObject({ id: saved._id, kind: 'capy', label: 'Capy', status: 'active' });
    expect(JSON.stringify(list)).not.toContain('kepler-enc');
  });

  it('stays disconnected after Disconnect until a key is saved again', async () => {
    const t = convexTest(schema, modules);
    capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved' });
    await t.mutation(api.agents.disconnectCapy, {});
    expect(await t.query(api.agents.connections, {})).toEqual([]);
    await expect(t.action(api.capy.list, {})).rejects.toThrow('Capy isn’t connected yet');
  });
});
describe('a Capy action', () => {
  it('opens the saved key for a signed-in owner, and refuses anyone else before calling Capy', async () => {
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    vi.stubEnv('KEPLER_ACCESS_KEY', 'legacy-secret');
    const t = convexTest(schema, modules), auths = capy();
    const { userId, session } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
      await ctx.db.insert('owner', { userId, at: Date.now() });
      return { userId, session: await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 }) };
    });
    await t.mutation(internal.agents.saveCapy, { secret: await sealedBefore('capy-saved') });
    await t.withIdentity({ subject: `${userId}|${session}` }).action(api.capy.list, {});
    expect(auths).toEqual(['Bearer capy-saved']);
    await expect(t.action(api.capy.list, { key: 'legacy-secret' } as never)).rejects.toThrow(/Unexpected field `key`/);
    await expect(t.action(api.capy.list, {})).rejects.toThrow(/^Sign in to Kepler/);
    expect(auths).toHaveLength(1);
  });

  it('turns a caller with no sign-in away before reading Capy’s row', async () => {
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    const t = convexTest(schema, modules), auths = capy();
    const { userId, session } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
      await ctx.db.insert('owner', { userId, at: Date.now() });
      return { userId, session: await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 }) };
    });
    await t.mutation(internal.agents.saveCapy, { secret: await sealedBefore('capy-saved') });
    const read = vi.spyOn((await import('./agents')).capyLoad as unknown as { _handler: (...a: unknown[]) => unknown }, '_handler');
    await expect(t.action(api.capy.list, {})).rejects.toThrow(/^Sign in to Kepler/);
    expect(read).not.toHaveBeenCalled();
    await t.withIdentity({ subject: `${userId}|${session}` }).action(api.capy.list, {});
    expect(read).toHaveBeenCalledTimes(1);
    expect(auths).toEqual(['Bearer capy-saved']);
  });
});
