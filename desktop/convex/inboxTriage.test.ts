/// <reference types="vite/client" />
// Inbox triage on the backend: Later (snooze and wake), Archived (archive, the archived list, unarchive), and the read
// state Kepler sends back to Slack (a DM's read cursor) and Asana (Inbox notifications), and reads back from Asana.
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filterInbox, type InboxItem } from '../src/shared/integrations';
import { laterLabel, laterOptions } from '../src/shared/inboxLater';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { integrationTables } from './integrationsSchema';
import { slackMark } from './inboxSource';
import { about, notificationRef } from './providers/asana';
import base from './schema';
import { sealedBefore } from './sealed.fixture';

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const HOUR = 3_600_000;

let calls: { url: string; body?: any }[];
/** What GET /users/me/notifications returns. */
let asanaInbox: { gid: string; is_read: boolean; story: { gid: string } | null; work_objects: { gid: string }[] }[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-23T15:00:00Z'));
  vi.stubEnv('KEPLER_DEV_OPEN', '1');
  calls = [];
  asanaInbox = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('/users/u1/notifications?')) return json({ data: asanaInbox });
    if (url.includes('/notifications/mark')) return json({ data: { failed_gids: [] } });
    return json({ ok: true });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  const conns = await t.run(async (ctx) => ({
    slack: await ctx.db.insert('connections', { provider: 'slack', accountId: 'T1:U1', label: 'Acme', status: 'active', accessToken: await sealedBefore('xoxp-test'), scope: 'im:write,chat:write', createdAt: 1, meta: { userId: 'U1', users: {} } } as never),
    asana: await ctx.db.insert('connections', { provider: 'asana', accountId: 'u1', label: 'Acme', status: 'active', accessToken: await sealedBefore('asana-test'), createdAt: 1, meta: { userGid: 'u1', name: 'Me', workspaces: [{ gid: 'ws1', name: 'Acme' }] } } as never),
  }));
  const add = (p: Partial<InboxItem> & { provider: 'slack' | 'asana'; externalId: string }) =>
    t.run(async (ctx) => ctx.db.insert('inbox', { connectionId: conns[p.provider], kind: 'mention', title: p.externalId, body: '', author: 'Ana', context: '#web', url: '', read: false, archived: false, createdAt: Date.now() - HOUR, ...p } as never));
  const row = (id: Id<'inbox'>) => t.run(async (ctx) => ctx.db.get(id));
  return { t, conns, add, row };
}

describe('Later', () => {
  it('takes an item out of the Inbox, read, and brings it back unread on top when it comes due', async () => {
    const { t, add, row } = await setup();
    const id = await add({ provider: 'slack', externalId: 'T1:U1:C1:1.0' });
    const until = Date.now() + 3 * HOUR;
    await t.mutation(api.inbox.snooze, { ids: [id], until });
    expect(await row(id)).toMatchObject({ snoozedUntil: until, read: true });
    const listed = (await t.query(api.inbox.list, {})) as InboxItem[];
    expect(filterInbox(listed, 'all').map((i) => i._id)).toEqual([]);
    expect(filterInbox(listed, 'all', null, 'later').map((i) => i._id)).toEqual([id]);

    vi.advanceTimersByTime(3 * HOUR);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const back = await row(id);
    expect(back).toMatchObject({ read: false });
    expect(back?.snoozedUntil).toBeUndefined();
    expect(back?.createdAt).toBe(Date.now());
  });

  it('leaves an item alone when its snooze moved, ended or it was archived before the old wake', async () => {
    const { t, add, row } = await setup();
    const moved = await add({ provider: 'slack', externalId: 'T1:U1:C1:1.0' });
    const archived = await add({ provider: 'slack', externalId: 'T1:U1:C1:2.0' });
    await t.mutation(api.inbox.snooze, { ids: [moved, archived], until: Date.now() + HOUR });
    await t.mutation(api.inbox.snooze, { ids: [moved], until: Date.now() + 5 * HOUR });
    await t.mutation(api.inbox.archive, { ids: [archived], archived: true });
    expect((await row(archived))?.snoozedUntil).toBeUndefined();
    vi.advanceTimersByTime(HOUR);
    await t.mutation(internal.inbox.wake, { id: moved, until: Date.now() });
    expect(await row(moved)).toMatchObject({ read: true, snoozedUntil: Date.now() + 4 * HOUR });
    expect(await row(archived)).toMatchObject({ archived: true, read: true });
  });

  it('brings a snoozed item back now when asked, and when a new DM message arrives', async () => {
    const { t, conns, add, row } = await setup();
    const now = await add({ provider: 'slack', externalId: 'T1:U1:C1:1.0' });
    await t.mutation(api.inbox.snooze, { ids: [now], until: Date.now() + HOUR });
    await t.mutation(api.inbox.snooze, { ids: [now], until: null });
    expect((await row(now))?.snoozedUntil).toBeUndefined();

    const dm = await add({ provider: 'slack', externalId: 'T1:U1:D1:dm', kind: 'dm', context: 'Direct message' });
    await t.mutation(api.inbox.snooze, { ids: [dm], until: Date.now() + HOUR });
    const ts = (Date.now() / 1000).toFixed(6);
    await t.mutation(internal.inbox.upsertDm, { connectionId: conns.slack, accountId: 'T1:U1', dms: [{ ts, item: { externalId: 'D1:dm', kind: 'dm', title: 'hey', body: 'hey', author: 'Ana', context: 'Direct message', url: '', createdAt: Date.now() } }] });
    expect(await row(dm)).toMatchObject({ read: false });
    expect((await row(dm))?.snoozedUntil).toBeUndefined();
  });

  it('keeps an old snoozed item in the list past the newest 300', async () => {
    const { t, add } = await setup();
    const old = await add({ provider: 'slack', externalId: 'T1:U1:C1:0.1', createdAt: 1 });
    await t.mutation(api.inbox.snooze, { ids: [old], until: Date.now() + HOUR });
    for (let i = 0; i < 300; i++) await add({ provider: 'slack', externalId: `T1:U1:C1:${i + 1}.0` });
    expect(((await t.query(api.inbox.list, {})) as InboxItem[]).some((i) => i._id === old)).toBe(true);
  });
});

describe('Archived', () => {
  it('lists Slack and Asana items most recently archived first, and unarchiving puts one back in the Inbox', async () => {
    const { t, add } = await setup();
    const a = await add({ provider: 'slack', externalId: 'T1:U1:C1:1.0' });
    const b = await add({ provider: 'asana', externalId: 'u1:task:9' });
    const legacy = await add({ provider: 'slack', externalId: 'T1:U1:C1:2.0', archived: true, read: true });
    await t.mutation(api.inbox.archive, { ids: [a], archived: true });
    vi.advanceTimersByTime(1000);
    await t.mutation(api.inbox.archive, { ids: [b], archived: true });
    expect(((await t.query(api.inbox.archived, {})) as InboxItem[]).map((i) => i._id)).toEqual([b, a, legacy]);
    expect(((await t.query(api.inbox.list, {})) as InboxItem[]).map((i) => i._id)).toEqual([]);

    await t.mutation(api.inbox.archive, { ids: [a], archived: false });
    expect(((await t.query(api.inbox.archived, {})) as InboxItem[]).map((i) => i._id)).toEqual([b, legacy]);
    expect(((await t.query(api.inbox.list, {})) as InboxItem[]).map((i) => ({ id: i._id, read: i.read, archivedAt: i.archivedAt }))).toEqual([{ id: a, read: true, archivedAt: undefined }]);
  });
});

describe('read state at the source', () => {
  it('marks a DM read in Slack just past its newest message, and leaves channel mentions alone', async () => {
    const { t, add } = await setup();
    const dm = await add({ provider: 'slack', externalId: 'T1:U1:D1:dm', kind: 'dm', context: 'Direct message', createdAt: 1_763_900_000_123 });
    const mention = await add({ provider: 'slack', externalId: 'T1:U1:C1:1.0' });
    await t.mutation(api.inbox.setRead, { ids: [dm, mention], read: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const marks = calls.filter((c) => c.url.includes('conversations.mark'));
    expect(marks).toEqual([{ url: 'https://slack.com/api/conversations.mark', body: { channel: 'D1', ts: '1763900000.124000' } }]);
  });

  it('marks unread in Kepler without touching Slack, and archives an Asana comment as read there', async () => {
    const { t, add } = await setup();
    const dm = await add({ provider: 'slack', externalId: 'T1:U1:D1:dm', kind: 'dm', context: 'Direct message', read: true });
    const comment = await add({ provider: 'asana', externalId: 'u1:story:55', kind: 'comment' });
    asanaInbox = [
      { gid: 'n1', is_read: false, story: { gid: '55' }, work_objects: [{ gid: '9' }] },
      { gid: 'n2', is_read: false, story: { gid: '56' }, work_objects: [{ gid: '9' }] },
    ];
    await t.mutation(api.inbox.setRead, { ids: [dm], read: false });
    await t.mutation(api.inbox.archive, { ids: [comment], archived: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.some((c) => c.url.includes('slack.com'))).toBe(false);
    expect(calls.filter((c) => c.url.includes('/notifications/mark'))).toEqual([{ url: 'https://app.asana.com/api/1.0/users/u1/notifications/markRead', body: { data: { workspace: 'ws1', notification_gids: ['n1'] } } }]);
  });

  it('marks an Asana task unread there when it is marked unread here', async () => {
    const { t, add } = await setup();
    const task = await add({ provider: 'asana', externalId: 'u1:task:9', kind: 'assigned', read: true });
    asanaInbox = [{ gid: 'n1', is_read: true, story: { gid: '70' }, work_objects: [{ gid: '9' }] }, { gid: 'n2', is_read: true, story: null, work_objects: [{ gid: '10' }] }];
    await t.mutation(api.inbox.setRead, { ids: [task], read: false });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.filter((c) => c.url.includes('/notifications/mark')).map((c) => [c.url.split('/').pop(), c.body.data.notification_gids])).toEqual([['markUnread', ['n1']]]);
  });

  it('reads Asana back: an item whose notifications are all read there is marked read here', async () => {
    const { t, conns, add, row } = await setup();
    const readThere = await add({ provider: 'asana', externalId: 'u1:story:55', kind: 'comment' });
    const halfRead = await add({ provider: 'asana', externalId: 'u1:task:9', kind: 'assigned' });
    const unknown = await add({ provider: 'asana', externalId: 'u1:story:99', kind: 'comment' });
    const marked = await t.mutation(internal.inboxSource.readInAsana, {
      connectionId: conns.asana,
      notes: [{ read: true, story: '55', tasks: ['8'] }, { read: true, story: '60', tasks: ['9'] }, { read: false, story: '61', tasks: ['9'] }],
    });
    expect(marked).toBe(1);
    expect((await row(readThere))?.read).toBe(true);
    expect((await row(halfRead))?.read).toBe(false);
    expect((await row(unknown))?.read).toBe(false);
  });
});

describe('helpers', () => {
  it('knows which Slack items have a read cursor Kepler may move', () => {
    const dm = { provider: 'slack' as const, kind: 'dm' as const, externalId: 'T1:U1:D1:dm', url: '', createdAt: 1000, context: 'Direct message' };
    expect(slackMark(dm, 'im:write')).toEqual({ channel: 'D1', ts: '1.001000' });
    expect(slackMark(dm, undefined)).toEqual({ channel: 'D1', ts: '1.001000' });
    expect(slackMark(dm, 'chat:write')).toBeNull();
    expect(slackMark({ ...dm, context: 'Group message' }, 'im:write')).toBeNull();
    expect(slackMark({ ...dm, context: 'Group message' }, 'im:write,mpim:write')).toEqual({ channel: 'D1', ts: '1.001000' });
    expect(slackMark({ ...dm, kind: 'mention', externalId: 'T1:U1:C1:1.0' }, 'im:write')).toBeNull();
  });

  it('matches Asana notifications to items by story, or by task for an assigned task', () => {
    expect(notificationRef('u1:story:55')).toEqual({ story: '55' });
    expect(notificationRef('u1:task:9')).toEqual({ task: '9' });
    expect(notificationRef('u1:reaction:task:9')).toBeNull();
    expect(about({ story: '55', tasks: ['9'] }, { story: '55' })).toBe(true);
    expect(about({ story: '56', tasks: ['9'] }, { story: '55' })).toBe(false);
    expect(about({ tasks: ['9'] }, { task: '9' })).toBe(true);
  });

  it('shows Primary as everything not archived or in Later, and Unread only as unread and pinned items plus the open one', () => {
    const now = Date.now();
    const item = (id: string, p: Partial<InboxItem> = {}): InboxItem => ({ _id: id, provider: 'slack', connectionId: 'c', externalId: id, kind: 'mention', title: id, body: '', author: 'Ana', context: '#web', url: '', createdAt: now, read: false, archived: false, ...p });
    const items = [item('unread'), item('read', { read: true }), item('pinned', { read: true, pinnedAt: now }), item('later', { read: true, snoozedUntil: now + HOUR }), item('due', { read: true, snoozedUntil: now - 1 }), item('asana', { provider: 'asana' })];
    expect(filterInbox(items, 'all', null, 'primary', now).map((i) => i._id)).toEqual(['pinned', 'unread', 'read', 'due', 'asana']);
    expect(filterInbox(items, 'all', null, 'primary', now, true).map((i) => i._id)).toEqual(['pinned', 'unread', 'asana']);
    expect(filterInbox(items, 'all', 'read', 'primary', now, true).map((i) => i._id)).toEqual(['pinned', 'unread', 'read', 'asana']);
    expect(filterInbox(items, 'slack', null, 'primary', now, true).map((i) => i._id)).toEqual(['pinned', 'unread']);
    expect(filterInbox(items, 'all', null, 'later', now).map((i) => i._id)).toEqual(['later']);
  });

  it('offers Later today, Tomorrow and Next week, and labels when each comes back', () => {
    const mon = new Date(2026, 10, 23, 10, 20).getTime();
    expect(laterOptions(mon).map((o) => [o.id, new Date(o.until).toString()])).toEqual([
      ['today', new Date(2026, 10, 23, 13).toString()],
      ['tomorrow', new Date(2026, 10, 24, 9).toString()],
      ['week', new Date(2026, 10, 30, 9).toString()],
    ]);
    expect(laterOptions(new Date(2026, 10, 23, 22).getTime()).map((o) => o.id)).toEqual(['tomorrow', 'week']);
    expect(laterLabel(new Date(2026, 10, 24, 9).getTime(), mon)).toMatch(/^Tomorrow /);
    expect(laterLabel(new Date(2026, 11, 20, 9).getTime(), mon)).not.toMatch(/:/);
  });
});
