// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import schema from './schema';
import { keepComments } from './providers/canvas';
import { chatEntries, chatSends, groupChats } from '../src/shared/agents';
import { sendLine } from '../src/shared/outbox';
import { sealedBefore } from './sealed.fixture';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME, CANVAS_ENV } from '../src/shared/canvasAgent';
import { OUTBOX } from './integrationsSchema';

vi.mock('@private/convex', async () => ({ default: { agent: (await import('./canvasAgent.fixture')).testAgent } }));
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-12T03:18:40Z');

/** How the agent server answers each lumen_chat_send, in order; 'ok' once the list runs out. */
type Answer = 'ok' | 'queued' | 'starting' | 'gone' | 'stopping' | 'failed';
let answers: Answer[] = [];
let events: object[] = [];
const sends: { at: number; args: any }[] = [];

const rpc = (id: unknown, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess' } });
const text = (out: unknown, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(out) }], ...(isError ? { isError } : { structuredContent: out }) });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  answers = [];
  events = [];
  sends.length = 0;
  vi.stubEnv(`${CANVAS_ENV}_CLIENT_ID`, 'agent-public');
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const m = JSON.parse(String(init?.body));
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (m.method !== 'tools/call') return rpc(m.id, { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'agent' } });
    const { name, arguments: a } = m.params;
    if (name === 'lumen_chat_events_list') return rpc(m.id, text({ events: events.filter((e: any) => !a.since || Number(e.cursor) > Number(a.since)), nextCursor: null }));
    if (name === 'lumen_session_list') return rpc(m.id, text({ sessions: [] }));
    if (name !== 'lumen_chat_send') return new Response('unmocked', { status: 404 });
    sends.push({ at: Date.now(), args: a });
    const answer = answers.shift() ?? 'ok';
    if (answer === 'starting') return new Response(`${CANVAS_NAME} is starting`, { status: 503 });
    if (answer === 'stopping') return rpc(m.id, text({ ok: false, error: 'workspace_stopping', message: 'The workspace is stopping', details: { retryable: true, retry_after_seconds: 20 } }, true));
    if (answer === 'failed') return rpc(m.id, text({ accepted: false, sessionId: 's2', requestId: a.requestId, status: 'failed', reason: 'held_expired' }));
    if (answer === 'gone') return rpc(m.id, text({ ok: false, error: 'lumen_chat_not_found', message: 'That chat isn’t in your current workspace' }, true));
    return rpc(m.id, text(answer === 'queued' ? { accepted: true, sessionId: 's2', requestId: a.requestId, status: 'queued' } : { accepted: true, sessionId: 's1' }));
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ev = (n: number, turnId: string, kind: string, extra: object = {}) => ({
  eventId: `e${n}`, cursor: String(n), sessionId: 's1', canvasId: 'cv/1', canvasTitle: 'Launch video', chatId: 'ch1', turnId, kind,
  createdAt: new Date(NOW - 600_000 + n * 1000).toISOString(), ...extra,
});

/** An event `ms` earlier than `ev` puts it. */
const earlier = (ms: number) => (e: ReturnType<typeof ev>) => ({ ...e, createdAt: new Date(Date.parse(e.createdAt) - ms).toISOString() });

/** An agent connection with one finished turn to reply to, idle for `idle` ms past the default 10 minutes. */
async function chat(idle = 0) {
  const t = convexTest(schema, modules);
  const id = await t.run(async (ctx) => ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'agent-acct', label: 'mara@example.com', status: 'active', accessToken: await sealedBefore('secret-access'), refreshToken: await sealedBefore('secret-refresh'), expiresAt: NOW + 86_400_000, createdAt: NOW } as never)) as Id<'connections'>;
  events = [ev(1, 'tA', 'started'), ev(2, 'tA', 'ready', { replyText: 'Here is the cut.' })].map(earlier(idle));
  await t.action(internal.integrations.syncConnection, { id });
  const [turn] = await t.run((ctx) => ctx.db.query('inbox').collect());
  const outbox = () => t.query(api.inbox.canvasOutbox, {});
  const mine = async () => (await t.run((ctx) => ctx.db.query('inbox').collect())).flatMap((i) => (i.comments ?? []).filter((c) => c.author === 'You'));
  const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  /** Runs what's due now (a send's first try), not the retries it schedules. */
  const step = async () => {
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
  };
  const drawn = async () => chatSends(await outbox(), groupChats((await t.query(api.agents.list, {})) as never, Date.now())[0]!);
  return { t, id, turn: turn!, outbox, mine, settle, step, drawn };
}

describe('canvas outbox', () => {
  it(`keeps a reply refused while ${CANVAS_NAME} starts and sends it again under the same requestId until it lands`, async () => {
    const { t, turn, outbox, mine, settle, step } = await chat();
    answers = ['starting', 'starting'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    expect(await outbox()).toMatchObject([{ requestId: 'req-1', text: 'Bigger logo', state: 'sending' }]);
    await step();
    expect(sends).toHaveLength(1);
    expect(await outbox()).toMatchObject([{ state: 'sending', attempt: 2 }]);
    expect(await mine()).toEqual([]);
    await settle();
    expect(sends.map((s) => s.args.requestId)).toEqual(['req-1', 'req-1', 'req-1']);
    expect(sends[2]!.at - sends[0]!.at).toBeLessThan(60_000);
    expect(await outbox()).toEqual([]);
    expect(await mine()).toMatchObject([{ text: 'Bigger logo', requestId: 'req-1' }]);
  });

  it('gives up after 5 minutes with Retry, and Retry starts a fresh window under the same requestId', async () => {
    const { t, turn, outbox, mine, settle, drawn } = await chat();
    answers = Array(40).fill('starting');
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await settle();
    expect(await outbox()).toMatchObject([{ state: 'failed', error: expect.stringMatching(new RegExp(`^${CANVAS_NAME} didn’t take it in 5 minutes \\(${CANVAS_NAME} 503: ${CANVAS_NAME} is starting\\)`)) }]);
    expect(sends.length).toBeGreaterThan(3);
    expect(new Set(sends.map((s) => s.args.requestId))).toEqual(new Set(['req-1']));
    expect(sends.at(-1)!.at - sends[0]!.at).toBeLessThanOrEqual(5 * 60_000);
    expect(sends.at(-1)!.at - sends[0]!.at).toBeGreaterThan(4 * 60_000);
    const [failed] = await drawn();
    expect(sendLine(failed!.send, 0)).toMatch(new RegExp(`^Not sent\\. ${CANVAS_NAME} didn’t take it in 5 minutes`));

    const tries = sends.length;
    answers = [];
    await t.mutation(api.inbox.retryCanvasSend, { requestId: 'req-1' });
    expect(await outbox()).toMatchObject([{ state: 'sending' }]);
    await settle();
    expect(sends.length).toBe(tries + 1);
    expect(await outbox()).toEqual([]);
    expect(await mine()).toMatchObject([{ text: 'Bigger logo', requestId: 'req-1' }]);
  });

  it('fails at once on any other refusal, keeping its code, and waits as asked on a retryable one', async () => {
    const { t, turn, outbox, settle } = await chat();
    answers = ['gone'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await settle();
    expect(sends).toHaveLength(1);
    expect(await outbox()).toMatchObject([{ state: 'failed', code: 'lumen_chat_not_found', error: `${CANVAS_NAME}: That chat isn’t in your current workspace` }]);
    await t.mutation(api.inbox.dropCanvasSend, { requestId: 'req-1' });
    expect(await outbox()).toEqual([]);

    answers = ['stopping'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Vertical cut', requestId: 'req-2' });
    await settle();
    expect(sends.slice(1).map((s) => s.args.requestId)).toEqual(['req-2', 'req-2']);
    expect(sends[2]!.at - sends[1]!.at).toBe(20_000);
    expect(await outbox()).toEqual([]);
  });

  it(`sends a reply ${CANVAS_NAME} failed for good under a new requestId on Retry, since the old one answers failed for ever`, async () => {
    const { t, turn, outbox, mine, settle } = await chat();
    answers = ['failed'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await settle();
    expect(sends.map((s) => s.args.requestId)).toEqual(['req-1']);
    expect(await outbox()).toMatchObject([{ requestId: 'req-1', state: 'failed', code: `${CANVAS}_send_failed`, error: `${CANVAS_NAME}: held_expired` }]);
    await t.mutation(api.inbox.retryCanvasSend, { requestId: 'req-1' });
    await settle();
    expect(sends).toHaveLength(2);
    expect(sends[1]!.args.requestId).not.toBe('req-1');
    expect(sends[1]!.args.text).toBe('Bigger logo');
    expect(await outbox()).toEqual([]);
    expect(await mine()).toMatchObject([{ text: 'Bigger logo', requestId: sends[1]!.args.requestId }]);
  });

  it('clears when the agent server queues it or the sync reads its user event, and shows it Queued once', async () => {
    const { t, id, turn, outbox, mine, settle, step } = await chat();
    answers = ['queued'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await step();
    expect(await outbox()).toEqual([]);
    expect(await mine()).toMatchObject([{ text: 'Bigger logo', requestId: 'req-1', queued: true }]);
    events.push(ev(3, 'req-1', 'user', { replyText: 'Bigger logo', attachments: [], queued: true, requestId: 'req-1' }));
    await settle();
    expect(await mine()).toMatchObject([{ text: 'Bigger logo', requestId: 'req-1', queued: true }]);

    answers = ['starting'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'And a vertical cut', requestId: 'req-2' });
    await step();
    expect(await outbox()).toMatchObject([{ requestId: 'req-2', state: 'sending' }]);
    events.push(ev(4, 'req-2', 'user', { replyText: 'And a vertical cut', attachments: [], queued: true, requestId: 'req-2' }));
    await t.action(internal.integrations.syncConnection, { id });
    expect(await outbox()).toEqual([]);
    await settle();
    expect(sends.map((s) => s.args.requestId)).toEqual(['req-1', 'req-2']);
    expect((await mine()).map((c) => [c.text, c.queued])).toEqual([['Bigger logo', true], ['And a vertical cut', true]]);

    answers = ['starting'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Lose the music', requestId: 'req-3' });
    await step();
    events.push(ev(5, 'tB', 'started'), ev(6, 'tB', 'user', { replyText: 'Lose the music', attachments: [], requestId: 'req-3' }), ev(7, 'tB', 'ready', { replyText: 'Done.' }));
    await t.action(internal.integrations.syncConnection, { id });
    expect(await outbox()).toEqual([]);
    await settle();
    expect(sends.map((s) => s.args.requestId)).toEqual(['req-1', 'req-2', 'req-3']);
    expect((await mine()).filter((c) => c.requestId === 'req-3')).toHaveLength(1);
  });

  it('is drawn from the server on every device, so it survives a relaunch, until it lands', async () => {
    const { t, turn, settle, step, drawn } = await chat();
    answers = ['starting'];
    const shot = { uploadId: '00000000-1111-4111-8111-000000000007', name: 'frame.png', type: 'image/png', bytes: 2048 };
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Match this frame', requestId: 'req-1', files: [shot] });
    await step();
    const [pending] = await drawn();
    expect(pending).toMatchObject({ key: 'req-1', text: 'Match this frame\n\n📎 1 attachment', send: { state: 'sending' }, row: { files: [shot] } });
    expect(sendLine(pending!.send, 1000)).toBe('Sending…');
    await settle();
    expect(sends.at(-1)!.args).toEqual({ canvasId: 'cv/1', chatId: 'ch1', text: 'Match this frame', requestId: 'req-1', attachments: [{ uploadId: shot.uploadId }] });
    expect(await drawn()).toEqual([]);
  });

  it('never sends or shows a reply twice: repeat saves, the old reply path, a lost try, and a row the chat already shows', async () => {
    const { t, id, turn, outbox, mine, settle } = await chat();
    answers = ['starting'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    expect(await outbox()).toHaveLength(1);
    await settle();
    expect(sends).toHaveLength(2);
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    expect(await t.action(api.inbox.reply, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' })).toBeNull();
    await settle();
    expect(sends).toHaveLength(2);
    expect(await outbox()).toEqual([]);
    expect(await mine()).toHaveLength(1);

    answers = ['gone'];
    await expect(t.action(api.inbox.reply, { id: turn._id, text: 'Gone now', requestId: 'req-3' })).rejects.toThrow(/current workspace/);
    expect(await outbox()).toEqual([]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lost = await t.run((ctx) => ctx.db.insert(OUTBOX, { itemId: turn._id, connectionId: id, canvasId: 'cv/1', chatId: 'ch1', requestId: 'req-4', text: 'Lost try', state: 'sending', createdAt: Date.now(), since: Date.now(), attempt: 1, dueAt: Date.now() }));
    vi.advanceTimersByTime(4 * 60_000);
    await t.action(internal.integrations.syncConnection, { id });
    expect(warn.mock.calls.flat().join(' ')).toContain('agent drift: send req-4');
    await settle();
    expect(await t.run((ctx) => ctx.db.get(lost))).toBeNull();
    expect((await mine()).filter((c) => c.requestId === 'req-4')).toHaveLength(1);
    warn.mockRestore();

    const shown = groupChats((await t.query(api.agents.list, {})) as never, Date.now())[0]!;
    const row = { _id: 'x', itemId: turn._id, canvasId: 'cv/1', chatId: 'ch1', requestId: 'req-4', text: 'Lost try', state: 'sending' as const, createdAt: Date.now() };
    expect(chatSends([row], shown)).toEqual([]);
    expect(chatSends([{ ...row, chatId: 'other', requestId: 'req-9' }], shown)).toEqual([]);
  });
});

const HOUR = 3_600_000;

describe('canvas outbox, however long the chat sat idle', () => {
  for (const idle of [0, 9 * HOUR, 3 * 24 * HOUR]) {
    const age = idle ? `${idle / HOUR} h` : '10 min';
    it(`sends a requestId saved again after it landed only once, and draws it once, on a chat idle ${age}`, async () => {
      const { t, turn, outbox, mine, settle } = await chat(idle);
      await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
      await settle();
      await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
      expect(await t.action(api.inbox.reply, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' })).toBeNull();
      await t.mutation(api.inbox.retryCanvasSend, { requestId: 'req-1' });
      await settle();
      expect(sends.map((s) => s.args.requestId)).toEqual(['req-1']);
      expect(await outbox()).toEqual([]);
      expect((await mine()).map((c) => c.requestId)).toEqual(['req-1']);
    });

    it(`draws a reply once when the sync settles it from its user event before its slow try answers sent, on a chat idle ${age}`, async () => {
      const { t, id, turn, outbox, mine, settle } = await chat(idle);
      await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-2' });
      const [row] = await outbox();
      events.push(ev(3, 'req-2', 'user', { replyText: 'Bigger logo', attachments: [], requestId: 'req-2', createdAt: new Date(NOW).toISOString() }));
      await t.action(internal.integrations.syncConnection, { id });
      expect(await outbox()).toEqual([]);
      await t.mutation(internal.inbox.canvasSendDone, { id: row!._id as never, attempt: 1, itemId: turn._id, text: 'Bigger logo', requestId: 'req-2', outcome: { kind: 'sent' } });
      await settle();
      expect(sends.filter((s) => s.args.requestId === 'req-2').length).toBeLessThanOrEqual(1);
      expect((await mine()).map((c) => c.requestId)).toEqual(['req-2']);
    });
  }

  it(`draws a reply ${CANVAS_NAME} queued once, when a turn Kepler hasn’t read yet is running in a chat idle 9 h`, async () => {
    const { t, id, turn, mine, step } = await chat(9 * HOUR);
    answers = ['queued'];
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await step();
    expect(await mine()).toMatchObject([{ requestId: 'req-1', queued: true }]);
    events.push(
      ev(3, 'tB', 'started', { createdAt: new Date(NOW - 60_000).toISOString() }),
      ev(4, 'req-1', 'user', { replyText: 'Bigger logo', attachments: [], queued: true, requestId: 'req-1', createdAt: new Date(NOW).toISOString() }),
    );
    await t.action(internal.integrations.syncConnection, { id });
    expect((await mine()).map((c) => c.requestId)).toEqual(['req-1']);
  });

  it(`never sends a landed requestId to ${CANVAS_NAME} again, even once no turn row shows it`, async () => {
    const { t, turn, mine, settle } = await chat();
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    await settle();
    await t.run((ctx) => ctx.db.patch(turn._id, { comments: [] }));
    await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' });
    expect(await t.action(api.inbox.reply, { id: turn._id, text: 'Bigger logo', requestId: 'req-1' })).toBeNull();
    await settle();
    expect(sends).toHaveLength(1);
    expect(await mine()).toEqual([]);
  });
});

describe('canvas outbox history', () => {
  for (const answer of ['ok', 'queued'] as const) {
    it(`keeps and draws every reply you send to one turn, in order, when ${CANVAS_NAME} answers ${answer}`, async () => {
      const { t, turn, mine, settle } = await chat();
      const notes = Array.from({ length: 12 }, (_, i) => 'note ' + (i + 1));
      answers = notes.map(() => answer);
      for (const [i, note] of notes.entries()) {
        await t.mutation(api.inbox.sendCanvas, { id: turn._id, text: note, requestId: 'q' + i });
        await settle();
        vi.advanceTimersByTime(1000);
      }
      expect((await mine()).map((c) => c.text)).toEqual(notes);
      const drawn = chatEntries(groupChats((await t.query(api.agents.list, {})) as never, Date.now())[0]!).flatMap((e) => (e.kind === 'you' ? [[e.text, !!e.queued]] : []));
      expect(drawn).toEqual(notes.map((n) => [n, answer === 'queued']));
    });
  }

  it('trims a turn row only past 100 messages or 200,000 characters, oldest first, and always keeps the newest', () => {
    const notes = (n: number, size = 10) => Array.from({ length: n }, (_, i) => ({ text: String(i).padEnd(size, '.') }));
    expect(keepComments(notes(100))).toHaveLength(100);
    expect(keepComments(notes(101))).toEqual(notes(101).slice(1));
    expect(keepComments(notes(5, 60_000))).toEqual(notes(5, 60_000).slice(2));
    expect(keepComments([{ text: 'x'.repeat(300_000) }])).toHaveLength(1);
    expect(keepComments([])).toEqual([]);
  });
});
