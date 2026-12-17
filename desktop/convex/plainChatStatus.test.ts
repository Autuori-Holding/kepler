// @vitest-environment edge-runtime
/// <reference types="vite/client" />
// A plain chat's status in Agents, like an agent chat's: working while its reply runs, unread once a reply finishes
// after you last opened it, failed when that reply errors, and both clear when you open the chat (plainChats.read).
// The counters count it, and a finished or failed reply pushes once, then comes down once you open the chat.
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import schema from './schema';
import { plainChatState } from '../src/shared/agentsPanel';

const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-30T22:00:00Z');

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

type T = ReturnType<typeof convexTest>;

/** A plain chat with one working reply, sent at `readAt`; null is a chat from before Kepler kept read state. */
async function turn(t: T, title: string, readAt: number | null = NOW - 5_000): Promise<{ chat: Id<'agentChats'>; reply: Id<'agentMessages'> }> {
  return t.run(async (ctx) => {
    const chat = await ctx.db.insert('agentChats', { title, createdAt: NOW - 10_000, updatedAt: NOW - 5_000, plain: true, ...(readAt !== null ? { readAt } : {}) });
    await ctx.db.insert('agentMessages', { chatId: chat, role: 'user', text: 'How much is tier 1?', status: 'done', steps: [], cards: [], createdAt: NOW - 5_000 });
    const reply = await ctx.db.insert('agentMessages', { chatId: chat, role: 'assistant', text: '', status: 'working', steps: [], cards: [], createdAt: NOW - 4_999 });
    return { chat, reply };
  });
}

const row = async (t: T, chat: Id<'agentChats'>) => (await t.query(api.plainChats.list, {})).find((c) => c._id === chat)!;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('plain chat status', () => {
  it('is working while its reply runs, unread once it finishes, and read once you open it', async () => {
    const t = convexTest(schema, modules);
    const { chat, reply } = await turn(t, 'Rogue armor');
    expect(plainChatState(await row(t, chat))).toEqual({ state: 'working', unread: false });
    later(3_000);
    await t.mutation(internal.agent.finish, { messageId: reply, text: 'Tier 1 costs 1,000 honor.\n\nMore below.', status: 'done' });
    const done = await row(t, chat);
    expect(done).toMatchObject({ working: false, repliedAt: NOW + 3_000, readAt: NOW - 5_000, line: 'Tier 1 costs 1,000 honor.' });
    expect(plainChatState(done)).toEqual({ state: 'ready', unread: true });
    expect(await t.query(api.attention.counts, {})).toMatchObject({ chats: 1, agents: 1, badge: 1 });
    later(1_000);
    await t.mutation(api.plainChats.read, { chatId: chat });
    expect(plainChatState(await row(t, chat))).toEqual({ state: 'ready', unread: false });
    expect(await t.query(api.attention.counts, {})).toMatchObject({ chats: 0, agents: 0, badge: 0 });
  });

  it('shows a reply that errored as failed until you open the chat', async () => {
    const t = convexTest(schema, modules);
    const { chat, reply } = await turn(t, 'Web search');
    later(2_000);
    await t.mutation(internal.agent.finish, { messageId: reply, text: 'The provider timed out.', status: 'error' });
    expect(plainChatState(await row(t, chat))).toEqual({ state: 'needs', need: 'failed', unread: false });
    expect(await t.query(api.attention.counts, {})).toMatchObject({ chats: 1 });
    later(1_000);
    await t.mutation(api.plainChats.read, { chatId: chat });
    expect(plainChatState(await row(t, chat))).toEqual({ state: 'ready', unread: false });
  });

  it('keeps chats from before read state existed quiet, and marks a chat read when you send in it', async () => {
    const t = convexTest(schema, modules);
    const { chat, reply } = await turn(t, 'Old chat', null);
    later(2_000);
    await t.mutation(internal.agent.finish, { messageId: reply, text: 'Done.', status: 'done' });
    expect(plainChatState(await row(t, chat))).toEqual({ state: 'ready', unread: false });
    later(1_000);
    vi.useFakeTimers({ now: Date.now() });
    await t.mutation(api.plainChats.send, { chatId: chat, text: 'And tier 2?', today: '2026-11-30', timezone: 'America/New_York' });
    expect((await row(t, chat)).readAt).toBe(NOW + 3_000);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it('pushes a finished reply once, and counts it handled once you open the chat', async () => {
    const t = convexTest(schema, modules);
    await t.run((ctx) => ctx.db.insert('pushTokens', { token: 'ExpoPushToken[x]', createdAt: NOW, badge: 0, handled: '' }));
    const { chat, reply } = await turn(t, 'Rogue armor');
    later(2_000);
    await t.mutation(internal.agent.finish, { messageId: reply, text: 'Tier 1 costs 1,000 honor.', status: 'done' });
    const first = await t.mutation(internal.push.claim, {});
    expect(first.sends.flatMap((s) => s.text)).toEqual([{ id: chat, title: 'Chat replied · Rogue armor', body: 'Tier 1 costs 1,000 honor.', chat: `plain:${chat}` }]);
    expect(first.badge).toBe(1);
    expect((await t.mutation(internal.push.claim, {})).sends).toEqual([]);
    later(1_000);
    await t.mutation(api.plainChats.read, { chatId: chat });
    expect(await t.mutation(internal.push.claim, {})).toMatchObject({ badge: 0, handled: [chat], sends: [] });
  });

  it('stays quiet when Chats is off under Notify me about', async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert('pushTokens', { token: 'ExpoPushToken[x]', createdAt: NOW, badge: 0, handled: '' });
      await ctx.db.insert('prefs', { name: 'notifyOff', value: 'chats' } as never);
    });
    const { reply } = await turn(t, 'Rogue armor');
    later(2_000);
    await t.mutation(internal.agent.finish, { messageId: reply, text: 'Tier 1.', status: 'done' });
    expect((await t.mutation(internal.push.claim, {})).sends).toEqual([]);
  });
});
