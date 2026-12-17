/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';
import { CAPY_SERVER_MOVED } from './adapters/capy';
import { sealedBefore } from './sealed.fixture';

// The opt-in Capy server (Settings → Agents → Capy → Advanced) on the backend. Left out, every request and stored value
// is what Kepler sent and stored before it existed. Set, every Capy call goes to its API, its stock avatars come from its
// web address, and the key is sealed with its API address, so the key never goes anywhere else. example.com stands in
// for any other Capy.

const modules = import.meta.glob('./**/*.ts');
const SERVER = { web: 'https://capy.example.com', api: 'https://api.capy.example.com/api/v1' };

/** A fake Capy that knows one key, recording every URL and key it was sent, and lists one Captain with a stock avatar. */
function capy(good = 'capy-saved') {
  const calls: { url: string; auth: string | null }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const auth = new Headers(init.headers).get('Authorization');
    calls.push({ url: String(input), auth });
    if (auth !== `Bearer ${good}`) return new Response('{}', { status: 401 });
    if (String(input).endsWith('/captains')) return Response.json({ items: [{ id: 'cap1', name: 'Halcyon', authorId: 'u', status: 'idle', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: '2026-11-04T10:00:00Z', avatar: { kind: 'avatar', value: 'capy-avatar-3' } }] });
    return Response.json({ items: [] });
  }));
  return calls;
}

beforeEach(() => {
  vi.stubEnv('KEPLER_DEV_OPEN', '1');
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', btoa(String.fromCharCode(...new Uint8Array(32).fill(5))));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const row = (t: ReturnType<typeof convexTest>) => t.run((ctx) => ctx.db.query('agentConnections').first());
const urls = (calls: { url: string }[]) => [...new Set(calls.map((c) => c.url.replace(/\/captains.*$/, '/captains')))];

describe('Capy with no Capy server set', () => {
  it('sends and stores exactly what it did before the setting existed', async () => {
    vi.stubEnv('CAPY_API_URL', '');
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved' });
    expect(calls).toEqual([{ url: 'https://api.capy.ai/api/v1/captains', auth: 'Bearer capy-saved' }]);
    const saved = (await row(t))!;
    expect(Object.keys(saved).sort()).toEqual(['_creationTime', '_id', 'createdAt', 'kind', 'label', 'secret', 'status', 'updatedAt']);
    expect(saved).toMatchObject({ kind: 'capy', label: 'Capy', status: 'active' });
    expect(saved.secret).toMatch(/^kepler-enc:v3:/);
    const [listed] = await t.query(api.agents.connections, {});
    expect(listed).not.toHaveProperty('server');
    calls.length = 0;
    const [c] = await t.action(api.capy.list, {});
    expect(urls(calls)).toEqual(['https://api.capy.ai/api/v1/captains']);
    expect(c!.avatar).toEqual({ image: 'https://capy.ai/avatars/capy-avatar-3.png' });
  });

  it('keeps using CAPY_API_URL, and an empty server sent by an app counts as none', async () => {
    vi.stubEnv('CAPY_API_URL', 'https://capy-api.example.net/api/v1/');
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: { web: ' ', api: '' } });
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: { web: 'https://capy.ai', api: 'https://api.capy.ai/api/v1/' } });
    await t.action(api.capy.list, {});
    expect(urls(calls)).toEqual(['https://capy-api.example.net/api/v1/captains']);
    expect(await row(t)).not.toHaveProperty('server');
  });

  it('still opens a key stored before v3 (#750)', async () => {
    const t = convexTest(schema, modules), calls = capy();
    await t.mutation(internal.agents.saveCapy, { secret: await sealedBefore('capy-saved') });
    await t.action(api.capy.list, {});
    expect(calls.map((c) => c.auth)).toEqual(['Bearer capy-saved']);
  });
});

describe('Capy with a Capy server set', () => {
  beforeEach(() => vi.stubEnv('CAPY_API_URL', 'https://capy-api.example.net/api/v1'));

  it('checks the key there, stores the server, and sends every call there, ahead of CAPY_API_URL', async () => {
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: { web: 'https://capy.example.com/', api: 'https://api.capy.example.com/api/v1/' } });
    const saved = (await row(t))!;
    expect(saved.server).toEqual(SERVER);
    expect(saved.secret).toMatch(/^kepler-enc:v3:/);
    expect(saved.secret).not.toContain('capy-saved');
    expect(await t.query(api.agents.connections, {})).toMatchObject([{ kind: 'capy', server: SERVER }]);
    const [c] = await t.action(api.capy.list, {});
    expect(c!.avatar).toEqual({ image: 'https://capy.example.com/avatars/capy-avatar-3.png' });
    expect(urls(calls)).toEqual(['https://api.capy.example.com/api/v1/captains']);
    expect(calls.every((x) => x.auth === 'Bearer capy-saved')).toBe(true);
  });

  it('names the server that turned a key down', async () => {
    const t = convexTest(schema, modules);
    capy();
    await expect(t.action(api.agents.connectCapy, { apiKey: 'capy-prod-key', server: SERVER })).rejects.toThrow('Capy turned the API key down at api.capy.example.com. A key works only on the Capy server it was made on.');
    await expect(t.action(api.agents.connectCapy, { apiKey: 'capy-prod-key' })).rejects.toThrow('Capy turned the API key down at capy-api.example.net.');
    expect(await row(t)).toBeNull();
  });

  it('refuses a server that isn’t two public https addresses, before sending the key anywhere', async () => {
    const t = convexTest(schema, modules), calls = capy();
    for (const [server, why] of [
      [{ web: 'http://capy.example.com', api: SERVER.api }, 'full https://'],
      [{ web: SERVER.web, api: 'http://api.capy.example.com/api/v1' }, 'full https://'],
      [{ web: SERVER.web, api: '' }, 'or neither'],
      [{ web: 'https://capy.example.com/drive', api: SERVER.api }, 'no path'],
      [{ web: SERVER.web, api: 'https://10.0.0.8/api/v1' }, 'private or local address'],
      [{ web: 'https://localhost', api: SERVER.api }, 'private or local address'],
    ] as const)
      await expect(t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server }), JSON.stringify(server)).rejects.toThrow(why);
    expect(calls).toEqual([]);
    expect(await row(t)).toBeNull();
  });

  it('never sends a key to a server other than the one it was saved for, until the key is entered again', async () => {
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: SERVER });
    const saved = (await row(t))!;
    calls.length = 0;
    await t.run((ctx) => ctx.db.patch(saved._id, { server: { web: SERVER.web, api: 'https://elsewhere.example.org/api/v1' } }));
    await expect(t.action(api.capy.list, {})).rejects.toThrow(CAPY_SERVER_MOVED);
    await t.run((ctx) => ctx.db.patch(saved._id, { server: undefined }));
    await expect(t.action(api.capy.list, {})).rejects.toThrow(CAPY_SERVER_MOVED);
    expect(calls).toEqual([]);
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: { web: SERVER.web, api: 'https://elsewhere.example.org/api/v1' } });
    await t.action(api.capy.list, {});
    expect(urls(calls)).toEqual(['https://elsewhere.example.org/api/v1/captains']);
  });

  it('never sends a key saved for Capy’s own servers to a server added to its row later', async () => {
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved' });
    const saved = (await row(t))!;
    calls.length = 0;
    await t.run((ctx) => ctx.db.patch(saved._id, { server: SERVER }));
    await expect(t.action(api.capy.list, {})).rejects.toThrow(CAPY_SERVER_MOVED);
    expect(calls).toEqual([]);
  });

  it('keeps the binding through tokens:reseal, and forgets the server on Disconnect', async () => {
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: SERVER });
    await t.action(internal.tokens.reseal, {});
    calls.length = 0;
    await t.action(api.capy.list, {});
    expect(urls(calls)).toEqual(['https://api.capy.example.com/api/v1/captains']);
    await t.mutation(api.agents.disconnectCapy, {});
    const left = (await row(t))!;
    expect(left).not.toHaveProperty('server');
    expect(left).not.toHaveProperty('secret');
  });

  it('goes back to Capy’s own servers when the key is saved with the server cleared', async () => {
    const t = convexTest(schema, modules), calls = capy();
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved', server: SERVER });
    await t.action(api.agents.connectCapy, { apiKey: 'capy-saved' });
    expect(await row(t)).not.toHaveProperty('server');
    calls.length = 0;
    await t.action(api.capy.list, {});
    expect(urls(calls)).toEqual(['https://capy-api.example.net/api/v1/captains']);
  });
});
