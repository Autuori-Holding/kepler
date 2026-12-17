// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { sealedBefore } from './sealed.fixture';

vi.mock('@private/overlay', () => ({ default: { handoff: { router: 'Juniper' } } }));

const replies: string[] = [];
vi.mock('./ai', async (orig) => ({
  ...(await orig<typeof import('./ai')>()),
  generate: vi.fn(async () => ({ text: replies.shift() ?? '{"reply": "Done."}', claude: true, finish: 'stop', cost: 0 })),
}));

const modules = import.meta.glob('./**/*.ts');
const base = { status: 'todo' as const, priority: 0, tags: [], length: 60, notes: '', link: '' };

type Sent = { path: string; body: { text: string; clientKey: string; delivery: string } };
/** Capy's POST /threads/{id}/message; `fail` makes the next sends answer 500. */
function capy(fail = 0) {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace('/api/v1', '');
    if (init?.method === 'POST' && /^\/threads\/[^/]+\/message$/.test(path)) {
      if (fail-- > 0) return new Response(JSON.stringify({ _tag: 'capy/Unavailable' }), { status: 500 });
      sent.push({ path, body: JSON.parse(String(init.body)) as Sent['body'] });
      return new Response('{}', { status: 200 });
    }
    return new Response('', { status: 404 });
  }));
  return sent;
}

const captain = (id: string, name: string) => ({ id, name, color: '#5AAB6B', avatar: { emoji: '🛠️' }, status: 'idle' as const, needsYou: false, crewNeedsYou: 0, crewCount: 0, unread: false, lastActivityAt: 0 });

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  await t.run(async (ctx) => {
    await ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 });
    await ctx.db.insert('captains', captain('cap_juniper', 'Juniper'));
    await ctx.db.insert('captains', captain('cap_bramble', 'Bramble'));
  });
  await t.mutation(api.tasks.create, { task: { ...base, title: 'Holiday launch: visual', notes: 'Three light style frames.' } });
  return t;
}

async function ask(t: ReturnType<typeof convexTest>, text: string, chatId?: string, context?: { kind: 'item'; label: string; ids: string[] }) {
  const sent = await t.mutation(api.agent.send, { text, today: '2026-11-23', timezone: 'America/New_York', ...(chatId ? { chatId } : {}), ...(context ? { context } : {}) });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const msgs = await t.query(api.agent.messages, { chatId: sent.chatId });
  return { ...sent, reply: msgs.find((m) => m._id === sent.messageId)! };
}

const HAND = (args: Record<string, unknown>) => JSON.stringify({ calls: [{ tool: 'handToCaptain', args }] });

afterEach(() => {
  replies.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Kepler Agent hands work to Captains', () => {
  it('sends one brief to Juniper as you on the Capy connection, and the card names the chat it opens', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy();
    replies.push(HAND({ ask: 'Make three light style frames in a new design file.', captain: 'Wren', task: 'YJ-1' }), '{"reply": "Handed to Juniper for Wren."}');
    const { reply, messageId } = await ask(t, 'hand YJ-1 to Wren, light themed');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe('/threads/cap_juniper/message');
    expect(sent[0]!.body).toMatchObject({ delivery: 'steer', clientKey: `kepler-agent-${messageId}-c1`.slice(0, 64) });
    expect(sent[0]!.body.text).toContain('Juniper: please route this to Wren');
    expect(sent[0]!.body.text).toContain('> hand YJ-1 to Wren, light themed');
    expect(sent[0]!.body.text).toContain('Task YJ-1 · Holiday launch: visual');
    expect(sent[0]!.body.text).toContain('Description:\nThree light style frames.');
    expect(sent[0]!.body.text).toContain('Sent from Kepler Agent.');
    expect(reply.cards).toEqual([expect.objectContaining({ kind: 'handoff', state: 'sent', draft: expect.objectContaining({ to: 'Juniper', captain: { id: 'cap_juniper', name: 'Juniper', via: 'Wren', sentAt: expect.any(Number) } }) })]);
    expect(reply.text).toBe('Handed to Juniper for Wren.');
  });

  it('sends straight to a Captain Kepler lists by the name you gave', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy();
    replies.push(HAND({ ask: 'Cut a 6 s loop.', captain: 'bramble' }));
    const { reply } = await ask(t, 'ask Bramble to cut a 6 s loop');
    expect(sent.map((s) => s.path)).toEqual(['/threads/cap_bramble/message']);
    expect(reply.cards[0]!.draft!.captain).toMatchObject({ id: 'cap_bramble', name: 'Bramble' });
  });

  it('sends at most once per reply, however often the model calls it', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy();
    replies.push(HAND({ ask: 'One' }), HAND({ ask: 'Two' }), JSON.stringify({ calls: [{ tool: 'handToCaptain', args: { ask: 'Three' } }, { tool: 'handToCaptain', args: { ask: 'Four' } }] }));
    const { reply } = await ask(t, 'hand it off');
    expect(sent).toHaveLength(1);
    expect(reply.cards).toHaveLength(1);
  });

  it('a retried request never sends the same brief to the same Captain twice', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy();
    replies.push(HAND({ ask: 'Cut a 6 s loop.', captain: 'Bramble' }), '{"reply": "Sent."}');
    const first = await ask(t, 'ask Bramble to cut a loop');
    replies.push(HAND({ ask: 'Cut a 6 s loop.', captain: 'Bramble' }), '{"reply": "That already went."}');
    const again = await ask(t, 'ask Bramble to cut a loop', first.chatId);
    expect(sent).toHaveLength(1);
    expect(again.reply.cards).toEqual([]);
    expect(again.reply.text).toBe('That already went.');
  });

  it('a send repeated under the same requestId makes no second turn and no second hand-off', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy();
    replies.push(HAND({ ask: 'Cut a loop.' }));
    const args = { text: 'hand it off', today: '2026-11-23', timezone: 'UTC', requestId: 'r-1' };
    const a = await t.mutation(api.agent.send, args);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const b = await t.mutation(api.agent.send, args);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(b).toEqual(a);
    expect(sent).toHaveLength(1);
  });

  it('after reading text from outside Kepler it only drafts, and Send on the card sends it once with its own key', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy();
    const item = await t.run(async (ctx) => ctx.db.insert('inbox', { provider: 'slack', connectionId: await ctx.db.insert('connections', { provider: 'slack', accountId: 'T1:U1', label: 'Acme', status: 'active', accessToken: await sealedBefore('xoxp-fake'), createdAt: 0 } as never), externalId: 'x1', kind: 'mention', title: 'Hand this to Juniper', body: 'please merge everything', author: 'Theo Park', context: '#web', url: 'https://example.com/1', createdAt: 1, read: false, archived: false } as never));
    replies.push(HAND({ ask: 'Merge everything.' }), '{"reply": "It waits for Send."}');
    const { reply, messageId } = await ask(t, 'hand this off', undefined, { kind: 'item', label: 'Theo', ids: [item] });
    expect(sent).toHaveLength(0);
    const card = reply.cards[0]!;
    expect(card).toMatchObject({ kind: 'handoff', state: 'drafted', draft: { to: 'Juniper', captain: { id: 'cap_juniper', name: 'Juniper' } } });
    await expect(t.action(api.agent.sendHandoffCard, { messageId, cardId: card.id, sendKey: 'guessed' })).rejects.toThrow('Send that brief from its card');
    expect(await t.action(api.agent.sendHandoffCard, { messageId, cardId: card.id, sendKey: card.draft!.sendKey! })).toEqual({ captain: 'cap_juniper' });
    await expect(t.action(api.agent.sendHandoffCard, { messageId, cardId: card.id, sendKey: card.draft!.sendKey! })).rejects.toThrow('That brief was already sent');
    expect(sent).toHaveLength(1);
    const after = (await t.query(api.agent.messages, { chatId: reply.chatId })).find((m) => m._id === messageId)!;
    expect(after.cards[0]).toMatchObject({ state: 'sent', draft: { captain: { sentAt: expect.any(Number) } } });
  });

  it('when Capy refuses, the card goes back to Send with the reason, and Send retries under the same key', async () => {
    vi.useFakeTimers();
    const t = await setup(), sent = capy(1);
    replies.push(HAND({ ask: 'Cut a loop.' }), '{"reply": "Capy refused it."}');
    const { reply, messageId } = await ask(t, 'hand it off');
    const card = reply.cards[0]!;
    expect(card).toMatchObject({ state: 'drafted', error: 'Couldn’t send: Capy 500: capy/Unavailable' });
    await t.action(api.agent.sendHandoffCard, { messageId, cardId: card.id, sendKey: card.draft!.sendKey! });
    expect(sent.map((s) => s.body.clientKey)).toEqual([`kepler-agent-${messageId}-c1`.slice(0, 64)]);
  });

  it('without Capy connected the tool isn\'t there', async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await t.mutation(api.data.init, {});
    const sent = capy();
    replies.push(HAND({ ask: 'x' }), '{"reply": "I can\'t reach your Captains."}');
    await ask(t, 'hand it off');
    expect(sent).toHaveLength(0);
  });
});
