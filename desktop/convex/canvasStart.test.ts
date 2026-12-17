// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { integrationTables } from './integrationsSchema';
import { START_SILENCE } from './canvasStart';
import base from './schema';
import { sealedBefore } from './sealed.fixture';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME, CANVAS_ENV } from '../src/shared/canvasAgent';

const schema = defineSchema({ ...base.tables, ...integrationTables });
vi.mock('@private/convex', async () => ({ default: { agent: (await import('./canvasAgent.fixture')).testAgent } }));
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-10-21T18:00:00Z');

let events: object[] = [];
let tools: { name: string; args: any }[] = [];
/** What lumen_chat_start and lumen_canvases_list answer; a string is the server's refusal ({ ok: false, error, message }). */
let startReply: (args: any) => object | string = () => ({});
let canvasesReply: object | string = { canvases: [] };
const starts = new Map<string, object>();

const ev = (n: number, turnId: string, kind: string, extra: object = {}) => ({
  eventId: `e${n}`, cursor: String(n), sessionId: '11111111-1111-4111-8111-111111111111', canvasId: 'cv-new', canvasTitle: 'Plushie ad', chatId: 'ch-new', turnId, kind,
  createdAt: new Date(Date.now() - 2000 + n).toISOString(), replyText: null, question: null, outputs: [], answeredAt: null, ...extra,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubEnv(`${CANVAS_ENV}_CLIENT_ID`, 'agent-public');
  events = [];
  tools = [];
  starts.clear();
  canvasesReply = { canvases: [] };
  startReply = (a) => {
    const prev = starts.get(a.requestId);
    if (prev) return prev;
    const out = { canvasId: a.canvasId ?? 'cv-new', chatId: 'ch-new', sessionId: '11111111-1111-4111-8111-111111111111', url: `https://brain.example/canvas/#canvas/${a.canvasId ?? 'cv-new'}` };
    starts.set(a.requestId, out);
    return out;
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!/brain\.example\/api\/mcp\?preset=direct$/.test(url)) return new Response('unmocked', { status: 404 });
    const m = JSON.parse(String(init?.body));
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'agent' } };
    if (m.method === 'tools/call') {
      const a = m.params.arguments;
      tools.push({ name: m.params.name, args: a });
      const out = m.params.name === 'lumen_chat_start' ? startReply(a)
        : m.params.name === 'lumen_upload_create' ? { uploadId: `00000000-1111-4111-8111-${a.requestId.padStart(12, '0').slice(-12)}`, putUrl: 'https://storage.googleapis.com/inbox/x?sig=1', expiresAt: '2026-10-21T18:15:00Z' }
        : m.params.name === 'lumen_canvases_list' ? canvasesReply
        : { events: events.filter((e: any) => !a.since || Number(e.cursor) > Number(a.since)), nextCursor: null };
      result = typeof out === 'string'
        ? { isError: true, content: [{ type: 'text', text: out }] }
        : { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess' } });
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const refusal = (error: string, message: string) => JSON.stringify({ ok: false, error, message });

async function setup() {
  const t = convexTest(schema, modules);
  const id = await t.run(async (ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: 'mara@example.com', status: 'active', accessToken: await sealedBefore('secret-access'), refreshToken: await sealedBefore('r'), createdAt: NOW, expiresAt: NOW + 3_600_000 }));
  const rows = async () => (await t.run((ctx) => ctx.db.query('inbox').collect())).sort((a, b) => a.createdAt - b.createdAt);
  const sync = () => t.action(internal.integrations.syncConnection, { id });
  return { t, id, rows, sync };
}

describe('canvasStart.start', () => {
  it('starts once per requestId: a double tap and a retry make one provisional Working row that carries the brief', async () => {
    const { t, rows } = await setup();
    const args = { requestId: 'kepler-r1', brief: '  test from Kepler, ignore  ', title: 'Kepler test' };
    const [a, b] = await Promise.all([t.action(api.canvasStart.start, args), t.action(api.canvasStart.start, args)]);
    const c = await t.action(api.canvasStart.start, args);
    expect(a).toEqual({ ok: true, canvasId: 'cv-new', chatId: 'ch-new', url: 'https://brain.example/canvas/#canvas/cv-new', key: `${CANVAS}:cv-new:ch-new` });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    const sent = tools.filter((x) => x.name === 'lumen_chat_start');
    expect(sent.map((x) => x.args)).toEqual(Array(3).fill({ requestId: 'kepler-r1', brief: 'test from Kepler, ignore', title: 'Kepler test' }));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      provider: CANVAS, externalId: 'u1:start:kepler-r1', kind: 'working', title: 'Working…', context: 'Kepler test', read: true, archived: false,
      comments: [{ author: 'You', text: 'test from Kepler, ignore' }],
      [CANVAS]: { canvasId: 'cv-new', chatId: 'ch-new', start: { requestId: 'kepler-r1' } },
    });
    expect(all[0]![CANVAS]!.start!.reconciledAt).toBeUndefined();
  });

  it('passes a canvas or a project through, and refuses both', async () => {
    const { t, id, rows } = await setup();
    await t.run((ctx) => ctx.db.insert('inbox', { provider: CANVAS, connectionId: id, externalId: 'u1:turn:old', kind: 'ready', title: 't', body: '', author: CANVAS_NAME, context: 'Launch video', url: 'u', createdAt: NOW - 1000, read: true, archived: false, [CANVAS]: { eventId: 'e', canvasId: 'cv-old', chatId: 'ch-old', turnId: 'old', outputs: [] } }));
    expect(await t.action(api.canvasStart.start, { requestId: 'r2', brief: 'b', canvasId: 'cv-old', projectId: 'p1' })).toMatchObject({ ok: false, failure: { kind: 'other' } });
    expect(tools).toEqual([]);
    await t.action(api.canvasStart.start, { requestId: 'r3', brief: 'b', projectId: 'p1' });
    expect(tools.at(-1)!.args).toEqual({ requestId: 'r3', brief: 'b', projectId: 'p1' });
    await t.action(api.canvasStart.start, { requestId: 'r4', brief: 'b', canvasId: 'cv-old' });
    expect(tools.at(-1)!.args).toEqual({ requestId: 'r4', brief: 'b', canvasId: 'cv-old' });
    expect((await rows()).filter((r) => r[CANVAS]?.start).map((r) => [r[CANVAS]!.canvasId, r.context])).toEqual([['cv-new', 'Untitled canvas'], ['cv-old', 'Launch video']]);
  });

  it(`maps ${CANVAS_NAME}’s refusals and inserts nothing`, async () => {
    const { t, rows } = await setup();
    const cases: [string, string][] = [
      [refusal('bad_request', 'This requestId already started a different chat. Use a new requestId for a different brief.'), 'conflict'],
      [refusal('bad_request', 'Project not found.'), 'missing'],
      [refusal('rate_limited', 'You have used your session hours for this month.'), 'quota'],
      [refusal('upstream_error', `${CANVAS_NAME} is starting. Try again when your hosted session is ready.`), 'starting'],
    ];
    for (const [reply, kind] of cases) {
      startReply = () => reply;
      const r = await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'b' });
      expect(r).toMatchObject({ ok: false, failure: { kind } });
    }
    expect(await rows()).toEqual([]);
  });
});

describe('attachments', () => {
  it('reserves an upload per requestId and sends the uploadIds with the start; the bytes never reach Convex', async () => {
    const { t, rows } = await setup();
    const a = await t.action(api.canvasStart.upload, { requestId: 'f00000000001', name: 'ref.png', mimeType: 'image/png', bytes: 2048 });
    expect(a).toMatchObject({ ok: true, putUrl: 'https://storage.googleapis.com/inbox/x?sig=1' });
    expect(tools.at(-1)).toEqual({ name: 'lumen_upload_create', args: { requestId: 'f00000000001', name: 'ref.png', mimeType: 'image/png', bytes: 2048 } });
    const again = await t.action(api.canvasStart.upload, { requestId: 'f00000000001', name: 'ref.png', mimeType: 'image/png', bytes: 2048 });
    expect(again).toEqual(a);
    const uploadId = (a as { uploadId: string }).uploadId;
    await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'Use this', attachments: [{ uploadId }] });
    expect(tools.at(-1)).toEqual({ name: 'lumen_chat_start', args: { requestId: 'r1', brief: 'Use this', attachments: [{ uploadId }] } });
    expect((await rows())[0]!.comments).toMatchObject([{ author: 'You', text: 'Use this\n\n📎 1 attachment' }]);
  });

  it(`refuses HEIC, unknown types, oversize files and a malformed uploadId before calling ${CANVAS_NAME}`, async () => {
    const { t } = await setup();
    const up = (name: string, mimeType: string, bytes: number) => t.action(api.canvasStart.upload, { requestId: 'f1', name, mimeType, bytes });
    expect(await up('a.heic', 'image/heic', 10)).toMatchObject({ ok: false });
    expect(await up('a.zip', 'application/zip', 10)).toMatchObject({ ok: false });
    expect(await up('a.pdf', 'application/pdf', 21 * 1024 * 1024)).toMatchObject({ ok: false, failure: { message: expect.stringMatching(/20 MB limit for PDFs/) } });
    expect(await up('a.mov', 'video/quicktime', 251 * 1024 * 1024)).toMatchObject({ ok: false });
    expect(await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'b', attachments: [{ uploadId: 'nope' }] })).toMatchObject({ ok: false });
    expect(await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'b', attachments: Array(11).fill({ uploadId: '00000000-1111-4111-8111-000000000000' }) })).toMatchObject({ ok: false });
    expect(tools).toEqual([]);
  });
});

describe(`reconciling a start with ${CANVAS_NAME}`, () => {
  it('slots the provisional row before the chat’s first real turn, which then drives the state and the fast poll', async () => {
    const { t, rows, sync } = await setup();
    await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'Make a plushie ad' });
    events = [ev(1, 'tA', 'started')];
    vi.setSystemTime(NOW + 5000);
    await sync();
    let all = await rows();
    expect(all.map((r) => [r.externalId, r.kind])).toEqual([['u1:start:r1', 'ready'], ['u1:turn:tA', 'working']]);
    expect(all[0]![CANVAS]!.start!.reconciledAt).toBe(NOW + 5000);
    expect(all[0]!.createdAt).toBeLessThan(all[1]!.createdAt);
    events.push(ev(2, 'tA', 'ready', { replyText: 'Here it is' }));
    vi.setSystemTime(NOW + 10_000);
    await sync();
    all = await rows();
    expect(all.map((r) => [r.externalId, r.kind])).toEqual([['u1:start:r1', 'ready'], ['u1:turn:tA', 'ready']]);
    const running = await t.mutation(internal.inbox.upsertCanvas, { connectionId: all[0]!.connectionId, accountId: 'u1', items: [] });
    expect(running).toEqual([]);
  });

  it(`still carries the brief when ${CANVAS_NAME}’s first event beat the provisional row`, async () => {
    const { t, rows, sync } = await setup();
    events = [ev(1, 'tA', 'started')];
    await sync();
    await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'Make a plushie ad' });
    const all = await rows();
    expect(all.map((r) => r.externalId)).toEqual(['u1:start:r1', 'u1:turn:tA']);
    expect(all[0]).toMatchObject({ context: 'Plushie ad', [CANVAS]: { start: { requestId: 'r1', reconciledAt: NOW } } });
  });

  it(`calls out a start ${CANVAS_NAME} never reports, and heals it when the turn shows up after all`, async () => {
    const { t, rows, sync } = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'b' });
    vi.setSystemTime(NOW + START_SILENCE - 1000);
    await sync();
    expect((await rows())[0]!.kind).toBe('working');
    vi.setSystemTime(NOW + START_SILENCE + 1000);
    await sync();
    expect((await rows())[0]).toMatchObject({ kind: 'failed', read: false, title: `${CANVAS_NAME} hasn’t started this chat` });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/canvasStart drift: .*r1/));
    events = [ev(1, 'tA', 'started', { createdAt: new Date(NOW + START_SILENCE + 2000).toISOString() })];
    vi.setSystemTime(NOW + START_SILENCE + 5000);
    await sync();
    const all = await rows();
    expect(all.map((r) => [r.externalId, r.kind, r.read])).toEqual([['u1:start:r1', 'ready', true], ['u1:turn:tA', 'working', true]]);
    warn.mockRestore();
  });

  it('settles a start row an older deploy left as working after it reconciled (the stuck 18:10Z row)', async () => {
    const { t, id, rows, sync } = await setup();
    await t.run((ctx) => ctx.db.insert('inbox', {
      provider: CANVAS, connectionId: id, externalId: 'u1:start:old', kind: 'working', title: 'Working…', body: '', author: CANVAS_NAME, context: 'Plushie ad', url: 'u',
      createdAt: NOW - 60_000, read: true, archived: false,
      [CANVAS]: { eventId: 'start:old', canvasId: 'cv-new', chatId: 'ch-new', turnId: 'start:old', outputs: [], start: { requestId: 'old', reconciledAt: NOW - 50_000 } },
    }));
    await sync();
    expect((await rows())[0]).toMatchObject({ externalId: 'u1:start:old', kind: 'ready', title: 'Started from kepler', [CANVAS]: { start: { reconciledAt: NOW - 50_000 } } });
  });

  it('archives with its chat', async () => {
    const { t, rows } = await setup();
    await t.action(api.canvasStart.start, { requestId: 'r1', brief: 'b' });
    await t.mutation(api.agents.archive, { canvasId: 'cv-new', chatId: 'ch-new', archived: true });
    expect((await rows())[0]).toMatchObject({ archived: true });
  });
});

describe('canvasStart.places', () => {
  it(`reads ${CANVAS_NAME}’s canvas list for the newest session, and gives null when ${CANVAS_NAME} refuses`, async () => {
    const { t, sync } = await setup();
    expect(await t.action(api.canvasStart.places, {})).toBeNull();
    events = [ev(1, 'tA', 'ready')];
    await sync();
    canvasesReply = { canvases: [{ id: 'cv-new', name: 'Plushie ad', project_id: 'p1', archived: false, card_count: 1, note_count: 0, updated_at: 5 }] };
    expect(await t.action(api.canvasStart.places, {})).toEqual([{ id: 'cv-new', name: 'Plushie ad', project_id: 'p1', archived: false, updated_at: 5 }]);
    expect(tools.at(-1)).toEqual({ name: 'lumen_canvases_list', args: { session_id: '11111111-1111-4111-8111-111111111111' } });
    canvasesReply = refusal('bad_request', 'The session is not ready.');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await t.action(api.canvasStart.places, {})).toBeNull();
    warn.mockRestore();
  });
});
