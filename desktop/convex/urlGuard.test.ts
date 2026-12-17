// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { HTTPS_ONLY, PRIVATE_URL } from './net';
import { call } from './adapters/mcpClient';
import { generate } from './providers/models';

// What the backend fetches for a user: MCP servers and OpenAI-compatible model servers. Their URLs must be
// public and https on a cloud backend, checked when they're saved and again before each fetch; the apps see them
// masked; and a token that already looks sealed is refused wherever one is pasted.

const modules = import.meta.glob('./**/*.ts');
const SEALED = 'kepler-enc:v2:0a1b2c3d:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB';
const KEYED = 'https://mcp.example.com/fc-1a2b3c4d5e6f7a8b9c0d/v2/mcp?api_key=abc123';

let urls: string[] = [];

/** A server that answers every protocol Kepler speaks here: MCP, OpenAI-compatible model listing and Capy. */
function serve() {
  urls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    urls.push(String(input));
    const url = new URL(String(input));
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'llama3.3' }] });
    if (url.pathname.endsWith('/captains')) return Response.json({ items: [] });
    const m = JSON.parse(String(init.body ?? '{}'));
    if (m.id === undefined) return new Response(null, { status: 202 });
    const result = m.method === 'tools/list' ? { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] } : {};
    return Response.json({ jsonrpc: '2.0', id: m.id, result });
  }));
}

beforeEach(() => {
  vi.stubEnv('KEPLER_ENCRYPTION_KEY', btoa(String.fromCharCode(...new Uint8Array(32).fill(9))));
  vi.stubEnv('CAPY_API_URL', 'https://capy.example.com/api/v1');
  serve();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** A cloud backend, signed in as its owner. */
async function cloud() {
  vi.stubEnv('CONVEX_CLOUD_URL', 'https://happy-otter-123.convex.cloud');
  vi.stubEnv('KEPLER_DEV_OPEN', '');
  const t = convexTest(schema, modules);
  const { userId, sessionId } = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
    await ctx.db.insert('owner', { userId, at: Date.now() });
    return { userId, sessionId: await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 }) };
  });
  return { t, as: t.withIdentity({ subject: `${userId}|${sessionId}` }) };
}

describe('private and plain-http URLs on a cloud backend', () => {
  const PRIVATE = ['https://169.254.169.254/latest', 'https://10.0.0.8/mcp', 'https://2130706433/mcp', 'https://[::ffff:127.0.0.1]/mcp', 'https://printer.local/mcp', 'https://localhost:8000/mcp'];

  it('refuses them when an MCP server or a model server is added, before anything is sent', async () => {
    const { as } = await cloud();
    for (const url of PRIVATE) {
      await expect(as.action(api.toolSources.check, { url, token: '' }), url).rejects.toThrow(PRIVATE_URL);
      await expect(as.action(api.toolSources.connect, { name: 'Docs', url, token: '' }), url).rejects.toThrow(PRIVATE_URL);
      await expect(as.action(api.models.check, { kind: 'openaiCompatible', apiKey: '', baseUrl: url }), url).rejects.toThrow(PRIVATE_URL);
      await expect(as.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: url, model: 'llama3.3' }), url).rejects.toThrow(PRIVATE_URL);
    }
    for (const url of ['http://mcp.example.com/mcp', 'http://localhost:11434/v1']) {
      await expect(as.action(api.toolSources.connect, { name: 'Docs', url, token: '' }), url).rejects.toThrow(HTTPS_ONLY);
      await expect(as.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: url, model: 'llama3.3' }), url).rejects.toThrow(HTTPS_ONLY);
    }
    expect(urls).toEqual([]);
    await as.action(api.toolSources.connect, { name: 'Docs', url: 'https://mcp.example.com/mcp', token: '' });
    await as.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'https://llm.example.com/v1', model: 'llama3.3' });
    expect(urls.length).toBeGreaterThan(0);
  });

  it('refuses a stored row from before the check right before it would fetch', async () => {
    const { t, as } = await cloud();
    const ids = await t.run(async (ctx) => ({
      source: await ctx.db.insert('toolSources', { name: 'Old', url: 'http://10.0.0.8:8000/mcp', token: '', tools: [{ name: 'search' }], createdAt: 1 }),
      model: await ctx.db.insert('modelProviders', { kind: 'openaiCompatible', baseUrl: 'https://169.254.169.254/v1', apiKey: '', model: 'llama3.3', active: true, createdAt: 1 }),
    }));
    await expect(as.action(api.toolSources.tools, { id: ids.source })).rejects.toThrow(HTTPS_ONLY);
    await expect(as.action(api.models.models, { id: ids.model })).rejects.toThrow(PRIVATE_URL);
    expect(urls).toEqual([]);
  });

  it('takes them with KEPLER_ALLOW_PRIVATE_URLS=1', async () => {
    const { as } = await cloud();
    vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
    await as.action(api.toolSources.connect, { name: 'LAN docs', url: 'https://10.0.0.8/mcp', token: '' });
    await as.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llama3.3' });
    expect(urls).toContain('https://10.0.0.8/mcp');
    expect(urls).toContain('http://localhost:11434/v1/models');
  });
});

describe('URLs the apps see', () => {
  it('masks a key in an MCP server’s or a model server’s URL, and keeps the whole one sealed for fetching', async () => {
    const t = convexTest(schema, modules);
    await t.action(api.toolSources.connect, { name: 'Docs', url: KEYED, token: '' });
    await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: '', baseUrl: 'https://llm.example.com/a1B2c3D4e5F6g7H8i9J0k1L2/v1', model: 'llama3.3' });
    const tools = await t.query(api.toolSources.status, {}), models = await t.query(api.models.status, {});
    expect(tools.sources.map((s) => s.url)).toEqual(['https://mcp.example.com/…/v2/mcp?api_key=…']);
    expect(models.providers.map((p) => p.baseUrl)).toEqual(['https://llm.example.com/…/v1']);
    expect((await t.action(api.models.agentOptions, {})).map((o) => o.baseUrl)).toEqual(['https://llm.example.com/…/v1']);
    expect(JSON.stringify([tools, models])).not.toMatch(/fc-1a2b|abc123|a1B2c3D4/);
    const stored = await t.run(async (ctx) => (await ctx.db.query('toolSources').first())!);
    expect(stored.url).toBe('https://mcp.example.com/…/v2/mcp?api_key=…');
    expect(stored.sealedUrl).toMatch(/^kepler-enc:v3:/);
    urls = [];
    await t.action(api.toolSources.tools, { id: tools.sources[0]!._id });
    expect(urls[0]).toBe(KEYED);
  });
});

describe('a token that already looks sealed', () => {
  it('is refused wherever one is pasted, and never stored', async () => {
    const t = convexTest(schema, modules);
    const refused = 'That’s a token Kepler encrypted, not one from the service. Paste the original token.';
    for (const token of [SEALED, ' ' + SEALED.replace('v2', 'v1').replace('0a1b2c3d:', '') + ' ']) {
      await expect(t.action(api.toolSources.connect, { name: 'Docs', url: 'https://mcp.example.com/mcp', token })).rejects.toThrow(refused);
      await expect(t.action(api.models.connect, { kind: 'openai', apiKey: token, model: 'gpt-5.2' })).rejects.toThrow(refused);
      await expect(t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: token, baseUrl: 'https://llm.example.com/v1', model: 'llama3.3' })).rejects.toThrow(refused);
      await expect(t.action(api.agents.connectCapy, { apiKey: token })).rejects.toThrow(refused);
    }
    expect(urls).toEqual([]);
    expect(await t.run(async (ctx) => [...(await ctx.db.query('toolSources').collect()), ...(await ctx.db.query('modelProviders').collect()), ...(await ctx.db.query('agentConnections').collect())])).toEqual([]);
  });
});

describe('every outbound call', () => {
  it('has a time limit and doesn’t follow a redirect: MCP servers, models and MCP agents', async () => {
    const t = convexTest(schema, modules);
    await t.action(api.toolSources.connect, { name: 'Docs', url: 'https://mcp.example.com/mcp', token: 'docs-token' });
    await t.action(api.models.connect, { kind: 'openaiCompatible', apiKey: 'llm-key', baseUrl: 'https://llm.example.com/v1', model: 'llama3.3' });
    await call({ url: 'https://brain.example/api/mcp', label: 'Brain' }, 'brain-token', 'search', {}).catch(() => undefined);
    const inits = vi.mocked(fetch).mock.calls.map(([url, init]) => [new URL(String(url)).host, init!.redirect, init!.signal instanceof AbortSignal]);
    expect(new Set(inits.map(([host]) => host))).toEqual(new Set(['mcp.example.com', 'llm.example.com', 'brain.example']));
    expect(inits.filter(([, redirect, signal]) => redirect !== 'manual' || !signal)).toEqual([]);
  });

  it('gives a model two minutes to answer, and its model list 20 seconds', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))));
    const e = { kind: 'openai' as const, apiKey: 'sk-example', model: 'gpt-5.2' };
    let done: unknown = null;
    void generate(e, [{ role: 'user', content: 'Hi' }]).catch((x: unknown) => (done = x));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(done).toBeNull();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(String(done)).toContain('OpenAI didn’t answer within 120 seconds');
    const t = convexTest(schema, modules);
    const listing = expect(t.action(api.models.check, { kind: e.kind, apiKey: e.apiKey })).rejects.toThrow('OpenAI didn’t answer within 20 seconds');
    await vi.advanceTimersByTimeAsync(20_001);
    await listing;
    vi.useRealTimers();
  });
});
