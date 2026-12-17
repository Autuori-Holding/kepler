/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import schema from './schema';
import { mcpAdapter } from './adapters/mcp';
import { DEFAULT_TOOLS, type McpAgentConfig } from './adapters/mcpClient';
import { agentOf } from './providers/canvas';
import { sealedBefore } from './sealed.fixture';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

vi.mock('@private/convex', async () => ({ default: { agent: (await import('./canvasAgent.fixture')).testAgent } }));
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-15T18:00:00Z');

/** A fake MCP agent at `url`: answers initialize and tools/call, recording each tool call. */
function agentServer(url: string, answer: (name: string, args: any) => unknown) {
  const tools: { name: string; args: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href !== url) return new Response('not here', { status: 404 });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-access');
    const m = JSON.parse(String(init?.body));
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'agent' } };
    if (m.method === 'tools/call') {
      tools.push({ name: m.params.name, args: m.params.arguments });
      const out = answer(m.params.name, m.params.arguments);
      result = typeof out === 'string' ? { isError: true, content: [{ type: 'text', text: out }] } : { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess' } });
  }));
  return tools;
}

const helper: McpAgentConfig = { kind: 'mcp', url: 'https://agent.example/mcp', label: 'Helper', tools: DEFAULT_TOOLS };
const conn = { id: 'c1', kind: 'mcp' as const, label: 'Helper', config: helper, secret: 'secret-access' };

const ev = (n: number, turnId: string, kind: string, extra: object = {}) => ({
  eventId: `e${n}`, cursor: String(n), canvasId: 'cv1', canvasTitle: 'Launch video', chatId: 'ch1', turnId, kind, createdAt: new Date(NOW - 60_000 + n * 1000).toISOString(), ...extra,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const canvasRow = (t: ReturnType<typeof convexTest>, extra: Record<string, unknown> = {}) =>
  t.run(async (ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'user-1', label: 'me@example.com', status: 'active', accessToken: await sealedBefore('secret-access'), refreshToken: await sealedBefore('secret-refresh'), expiresAt: NOW + 3_600_000, createdAt: NOW, ...extra } as never)) as Promise<Id<'connections'>>;

describe(`${CANVAS_NAME} as an MCP agent connection`, () => {
  it('drives a row only through the config written on it, and asks for a reconnect when a row has none', () => {
    expect(agentOf({ agent: canvasAgent() }, 'tok')).toEqual({ ...canvasAgent(), token: 'tok' });
    expect(() => agentOf({}, 'tok')).toThrow(`Connect ${CANVAS_NAME} again in Settings → Integrations`);
  });

  it('syncs through the row’s own config, so any MCP agent with the default tool names works the same way', async () => {
    const t = convexTest(schema, modules);
    const id = await canvasRow(t, { agent: helper });
    const tools = agentServer(helper.url, (name) => (name === 'chat_events_list' ? { events: [ev(1, 't1', 'started'), ev(2, 't1', 'ready', { replyText: 'All done.' })], nextCursor: null } : { accepted: true }));
    await t.action(internal.integrations.syncConnection, { id });
    expect(tools.map((x) => x.name)).toEqual(['chat_events_list']);
    const rows = await t.run((ctx) => ctx.db.query('inbox').collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: CANVAS, kind: 'ready', title: 'All done.', [CANVAS]: { canvasId: 'cv1', chatId: 'ch1', turnId: 't1' } });
    expect((await t.run((ctx) => ctx.db.get(id)))!.status).toBe('active');
  });
});

describe('MCP agent adapter', () => {
  it('can start chats, attach, answer questions and show media; no crews or work items', () => {
    expect(mcpAdapter.capabilities(helper)).toEqual({ start: true, attachments: true, media: true, questions: true, needsYou: true, crew: false, workItems: false, cancel: false });
    expect(mcpAdapter.read).toBeUndefined();
  });

  it('syncs the feed into each chat’s current state and its messages, with files the adapter can sign later', async () => {
    const tools = agentServer(helper.url, () => ({
      events: [
        ev(1, 't1', 'user', { attachments: [{ id: 'up1', kind: 'image', name: 'ref.png', mimeType: 'image/png' }] }),
        ev(2, 't1', 'started'),
        ev(3, 't1', 'ready', { replyText: 'Here is the cut.', outputs: [{ fileId: 'o1', kind: 'video', name: 'cut.mp4' }] }),
        ev(4, 't2', 'started', { chatId: 'ch2', canvasTitle: 'Poster' }),
        ev(5, 't2', 'question', { chatId: 'ch2', canvasTitle: 'Poster', question: { itemId: 'q1', questions: [{ id: 'a', question: 'Which colour?' }] } }),
      ],
      nextCursor: null,
    }));
    const r = await mcpAdapter.sync(conn, '0');
    expect(tools).toEqual([{ name: 'chat_events_list', args: { since: '0', limit: 100 } }]);
    expect(r.cursor).toBe('5');
    expect(r.threads).toEqual([
      { externalId: 'cv1/ch1', title: 'Launch video', status: 'idle', needsYou: false, unread: false, lastActivityAt: NOW - 57_000 },
      { externalId: 'cv1/ch2', title: 'Poster', status: 'waiting', needsYou: true, ask: 'Which colour?', unread: false, lastActivityAt: NOW - 55_000 },
    ]);
    expect(r.events).toEqual([
      { externalId: 't1:you', role: 'user', text: '', at: NOW - 58_000, files: [{ fileId: 'e1/up1', name: 'ref.png', mediaType: 'image/png' }] },
      { externalId: 't1', role: 'agent', text: 'Here is the cut.', at: NOW - 57_000, files: [{ fileId: 'e3/o1', name: 'cut.mp4', mediaType: 'video' }] },
      { externalId: 't2', role: 'agent', text: 'Which colour?', at: NOW - 55_000 },
    ]);
  });

  it('sends under the clientKey, starts and answers chats, reserves uploads and signs media, all by the tool map', async () => {
    const tools = agentServer(helper.url, (name) =>
      name === 'chat_send' ? { accepted: true, status: 'queued' }
      : name === 'chat_start' ? { canvasId: 'cv9', chatId: 'ch9', sessionId: 's', url: 'https://agent.example/cv9' }
      : name === 'upload_create' ? { uploadId: 'u1', putUrl: 'https://put.example/u1', expiresAt: '2026-11-15T18:15:00Z' }
      : name === 'media_url' ? { url: 'https://get.example/o1', expiresAt: NOW + 600_000 }
      : name === 'chat_answer' ? 'bad_request: that question was already answered'
      : { accepted: true });
    expect(await mcpAdapter.send(conn, 'cv1/ch1', { text: 'Shorter please', clientKey: 'k1', files: [{ fileId: 'u1', name: 'a.png' }] })).toEqual({ kind: 'queued' });
    expect(await mcpAdapter.start!(conn, { text: 'Make a poster', title: 'Poster', clientKey: 'k2' })).toEqual({ threadId: 'cv9/ch9' });
    expect(await mcpAdapter.answer!(conn, 'cv1/ch1', { itemId: 'q1', answers: { a: ['Red'] }, clientKey: 'k3' })).toMatchObject({ kind: 'failed', error: 'Helper: bad_request: that question was already answered' });
    expect(await mcpAdapter.upload!(conn, { name: 'a.png', mimeType: 'image/png', bytes: 12.2 })).toEqual({ fileId: 'u1', url: 'https://put.example/u1', expiresAt: '2026-11-15T18:15:00Z' });
    expect(await mcpAdapter.mediaUrl!(conn, 'cv1/ch1', 'e3/o1')).toEqual({ url: 'https://get.example/o1', expiresAt: new Date(NOW + 600_000).toISOString() });
    expect(tools.map((x) => [x.name, x.args])).toEqual([
      ['chat_send', { canvasId: 'cv1', chatId: 'ch1', text: 'Shorter please', requestId: 'k1', attachments: [{ uploadId: 'u1' }] }],
      ['chat_start', { requestId: 'k2', brief: 'Make a poster', title: 'Poster' }],
      ['chat_answer', { canvasId: 'cv1', chatId: 'ch1', itemId: 'q1', requestId: 'k3', answers: { a: ['Red'] } }],
      ['upload_create', { requestId: expect.any(String), name: 'a.png', mimeType: 'image/png', bytes: 12 }],
      ['media_url', { eventId: 'e3', fileId: 'o1' }],
    ]);
    await expect(mcpAdapter.send(conn, 'no-chat', { text: 'x', clientKey: 'k' })).rejects.toThrow('That isn’t a chat this agent knows');
    await expect(mcpAdapter.mediaUrl!(conn, 'cv1/ch1', 'o1')).rejects.toThrow('That file isn’t one this agent knows');
    await expect(mcpAdapter.sync({ ...conn, secret: undefined })).rejects.toThrow('Helper isn’t connected yet');
  });

  it('names the agent in its transport errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    await expect(mcpAdapter.sync(conn)).rejects.toThrow('Helper 401: sign in to Helper again from Kepler settings');
  });
});

describe('agents:connections', () => {
  it('lists nothing with no Capy key and no agent connected', async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.agents.connections, {})).toEqual([]);
  });

  it('lists Capy while its key is set, then each MCP agent with what its chat offers', async () => {
    const t = convexTest(schema, modules);
    const capy = await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: NOW, updatedAt: NOW }));
    const id = await canvasRow(t);
    await canvasRow(t, { accountId: 'user-2', agent: undefined });
    const list = await t.query(api.agents.connections, {});
    expect(list.map((c) => [c.id, c.kind, c.label, c.status, c.capabilities.workItems, c.capabilities.start])).toEqual([
      [capy, 'capy', 'Capy', 'active', true, false],
      [id, 'mcp', CANVAS_NAME, 'active', false, true],
    ]);
    expect(JSON.stringify(list)).not.toContain('secret');
  });
});
