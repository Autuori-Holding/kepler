// The normalised agent tables: one agentThreads table for every agent's threads and one agentWorkItems table
// for the work they track, keyed by connection. Capy's Captains, their crews in flight and your Capy issues are mirrored
// here from the tables both apps read today (captains, clearedCaptains, pinnedCaptains, askStates, crewFlight,
// capyIssues), and the agent's chats, messages and outbox from its inbox rows and canvasOutbox into agentThreads, agentEvents
// and agentOutbox. Every mutation that writes those calls the mirror for what it touched, so the new tables never drift,
// and the backfills fill them once on deploy. Nothing reads them yet; the old tables stay until the phone app has moved over.
import type { GenericId, Infer } from 'convex/values';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { chatEntries, chatKey, groupChats, type Chat } from '../src/shared/agents';
import type { InboxItem } from '../src/shared/integrations';
import type { Captain } from '../src/shared/captains';
import type { FlightIssue, FlightThread, IssueTruth } from '../src/shared/inFlight';
import type { agentEventFields, agentOutboxFields, agentThreadFields, agentWorkItemFields } from './integrationsSchema';
import { CANVAS } from '../src/shared/canvasAgent';
import { OUTBOX } from './integrationsSchema';

type Thread = Infer<typeof agentThreadFields>;
type WorkItem = Infer<typeof agentWorkItemFields>;

/** The connection Capy's rows are filed under until Capy's agentConnections row carries them (5.4 rolls it out). */
export const CAPY_CONNECTION = 'capy';

const same = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const bare = <T extends { _id: unknown; _creationTime: unknown }>({ _id, _creationTime, ...rest }: T) => rest;

/** A Captain as an agent thread, with Kepler's cleared, pinned and answered word on it. */
export const captainThread = (c: Captain): Thread => ({
  connectionId: CAPY_CONNECTION,
  kind: 'capy',
  externalId: c.id,
  title: c.name,
  status: c.status,
  needsYou: c.needsYou,
  unread: c.unread,
  lastActivityAt: c.lastActivityAt,
  avatar: c.avatar,
  color: c.color,
  crewCount: c.crewCount,
  crewNeedsYou: c.crewNeedsYou,
  ...(c.queued ? { queued: true } : {}),
  ...(c.cleared ? { cleared: true } : {}),
  ...(c.pinnedAt !== undefined ? { pinnedAt: c.pinnedAt } : {}),
  ...(c.answered ? { answered: c.answered } : {}),
  ...(c.answeredVia ? { answeredVia: c.answeredVia } : {}),
  ...(c.seen ? { seen: true } : {}),
});

/** A crew thread in flight as an agent thread under its Captain. */
export const crewThread = (t: FlightThread): Thread => ({
  connectionId: CAPY_CONNECTION,
  kind: 'capy',
  externalId: t.id,
  parentId: t.captainId,
  title: t.title,
  status: t.status,
  needsYou: false,
  unread: false,
  lastActivityAt: t.at,
  ...(t.summary ? { summary: t.summary } : {}),
  ...(t.queued ? { queued: true } : {}),
  ...(t.reason ? { reason: t.reason } : {}),
});

export const issueItem = (i: FlightIssue): WorkItem => ({
  connectionId: CAPY_CONNECTION,
  externalId: i.id,
  code: i.code,
  title: i.title,
  state: i.state,
  at: i.at,
  ...(i.description !== undefined ? { description: i.description } : {}),
});

/** What the In flight check (reconcile.ts) last read from Capy about each issue: its pull requests and whether its threads are all archived. */
export async function issueTruths(ctx: QueryCtx): Promise<Map<string, IssueTruth>> {
  return new Map((await ctx.db.query('issueTruth').collect()).map((t) => [t.id, { ...(t.pr ? { pr: t.pr } : {}), ...(t.ended ? { ended: true as const } : {}), ...(t.rest ? { rest: true as const } : {}) }]));
}

/** Brings Capy's rows in agentThreads to exactly `threads`, writing only what changed. Answers how many rows it wrote. */
export async function syncCapyThreads(ctx: MutationCtx, threads: Thread[]): Promise<number> {
  const old = new Map((await ctx.db.query('agentThreads').withIndex('by_external', (q) => q.eq('connectionId', CAPY_CONNECTION)).collect()).map((r) => [r.externalId, r]));
  let wrote = 0;
  for (const t of threads) {
    const r = old.get(t.externalId);
    old.delete(t.externalId);
    if (r && same(bare(r), t)) continue;
    if (r) await ctx.db.replace(r._id, t);
    else await ctx.db.insert('agentThreads', t);
    wrote++;
  }
  for (const r of old.values()) await ctx.db.delete(r._id), wrote++;
  return wrote;
}

/** Brings Capy's rows in agentWorkItems to exactly `items`, writing only what changed. */
export async function syncCapyWorkItems(ctx: MutationCtx, items: WorkItem[]): Promise<number> {
  const old = new Map((await ctx.db.query('agentWorkItems').withIndex('by_external', (q) => q.eq('connectionId', CAPY_CONNECTION)).collect()).map((r) => [r.externalId, r]));
  let wrote = 0;
  for (const i of items) {
    const r = old.get(i.externalId);
    old.delete(i.externalId);
    if (r && same(bare(r), i)) continue;
    if (r) await ctx.db.replace(r._id, i);
    else await ctx.db.insert('agentWorkItems', i);
    wrote++;
  }
  for (const r of old.values()) await ctx.db.delete(r._id), wrote++;
  return wrote;
}

/** One message in an agent thread: what you sent, or one of the agent's turns with its outputs and question. */
type Event = Infer<typeof agentEventFields>;
type Outbox = Infer<typeof agentOutboxFields>;

type Keyed = { _id: GenericId<'agentThreads' | 'agentEvents' | 'agentOutbox'>; _creationTime: number };

/** Brings one table's rows in a scope to exactly `want`, matched by `key`, writing only what changed. */
async function syncRows<T extends object>(ctx: MutationCtx, table: 'agentThreads' | 'agentEvents' | 'agentOutbox', old: (T & Keyed)[], want: T[], key: (t: T) => string): Promise<number> {
  const by = new Map(old.map((r) => [key(r), r]));
  let wrote = 0;
  for (const t of want) {
    const r = by.get(key(t));
    by.delete(key(t));
    if (r && same(bare(r), t)) continue;
    if (r) await ctx.db.replace(r._id as never, t as never);
    else await ctx.db.insert(table, t as never);
    wrote++;
  }
  for (const r of by.values()) await ctx.db.delete(r._id), wrote++;
  return wrote;
}

const chatStatus = (c: Chat): Thread['status'] => (c.state === 'working' || c.state === 'sending' ? 'working' : c.state === 'needs' ? 'waiting' : 'idle');

/** An agent chat as an agent thread. A stale chat stays idle here: staleness is read against the clock, as the apps do now. */
export const chatThread = (connectionId: string, c: Chat): Thread => ({
  connectionId,
  kind: 'mcp',
  externalId: c.key,
  title: c.title,
  status: chatStatus(c),
  needsYou: c.state === 'needs',
  unread: c.unread,
  lastActivityAt: c.at,
  ...(c.archived ? { cleared: true } : {}),
  ...(c.pinnedAt !== undefined ? { pinnedAt: c.pinnedAt } : {}),
});

/** A chat's messages in order, as chatEntries draws them: yours and the agent's turns. */
export const chatEvents = (connectionId: string, c: Chat, now: number): Event[] =>
  chatEntries(c, false, now).map((e): Event =>
    e.kind === 'you'
      ? { connectionId, threadId: c.key, externalId: e.key, role: 'user', text: e.text, at: e.at, ...(e.queued ? { queued: true } : {}) }
      : {
          connectionId,
          threadId: c.key,
          externalId: e.turn.externalId,
          role: 'agent',
          kind: e.turn.kind,
          text: e.turn.body,
          at: e.turn.createdAt,
          ...(e.turn[CANVAS]?.outputs.length ? { outputs: e.turn[CANVAS].outputs } : {}),
          ...(e.turn[CANVAS]?.question ? { question: e.turn[CANVAS].question } : {}),
        },
  );

/**
 * Mirrors one agent canvas (every chat on it, since a canvas with several chats numbers their titles) into agentThreads
 * and agentEvents. Answers how many rows it wrote.
 */
export async function mirrorCanvasChats(ctx: MutationCtx, connectionId: Id<'connections'>, canvasId: string): Promise<number> {
  const conn = String(connectionId), prefix = `${CANVAS}:${canvasId}:`, now = Date.now();
  const rows = await ctx.db.query('inbox').withIndex('by_chat', (q) => q.eq('connectionId', connectionId).eq(`${CANVAS}.canvasId` as const, canvasId)).collect();
  const chats = groupChats(rows as unknown as InboxItem[], now);
  const threads = await ctx.db.query('agentThreads').withIndex('by_external', (q) => q.eq('connectionId', conn).gte('externalId', prefix).lt('externalId', prefix + '\uffff')).collect();
  let wrote = await syncRows(ctx, 'agentThreads', threads, chats.map((c) => chatThread(conn, c)), (t) => t.externalId);
  for (const key of new Set([...threads.map((t) => t.externalId), ...chats.map((c) => c.key)])) {
    const chat = chats.find((c) => c.key === key);
    const old = await ctx.db.query('agentEvents').withIndex('by_thread', (q) => q.eq('connectionId', conn).eq('threadId', key)).collect();
    wrote += await syncRows(ctx, 'agentEvents', old, chat ? chatEvents(conn, chat, now) : [], (e) => e.externalId);
  }
  return wrote;
}

/** Mirrors the canvases these inbox rows belong to; rows that aren't agent turns are skipped. */
export async function mirrorCanvasRows(ctx: MutationCtx, rows: readonly (Doc<'inbox'> | null | undefined)[]): Promise<void> {
  const canvases = new Map<string, { connectionId: Id<'connections'>; canvasId: string }>();
  for (const r of rows) if (r?.provider === CANVAS && r[CANVAS]) canvases.set(`${r.connectionId}|${r[CANVAS].canvasId}`, { connectionId: r.connectionId, canvasId: r[CANVAS].canvasId });
  for (const c of canvases.values()) await mirrorCanvasChats(ctx, c.connectionId, c.canvasId);
}

/** Mirrors one connection's agent outbox (replies saved and on their way, or Not sent) into agentOutbox. */
export async function mirrorCanvasOutbox(ctx: MutationCtx, connectionId: Id<'connections'>): Promise<number> {
  const conn = String(connectionId);
  const rows = await ctx.db.query(OUTBOX).withIndex('by_connection', (q) => q.eq('connectionId', connectionId)).collect();
  const old = await ctx.db.query('agentOutbox').withIndex('by_connection', (q) => q.eq('connectionId', conn)).collect();
  const want = rows.map((r): Outbox => ({ connectionId: conn, threadId: chatKey(r), clientKey: r.requestId, text: r.text, state: r.state, attempts: r.attempt, at: r.createdAt, ...(r.error ? { error: r.error } : {}) }));
  return syncRows(ctx, 'agentOutbox', old, want, (o) => o.clientKey);
}

/** Drops everything mirrored for a connection you disconnected. */
export async function dropMirrored(ctx: MutationCtx, connectionId: string): Promise<void> {
  const conn = String(connectionId);
  for (const r of await ctx.db.query('agentThreads').withIndex('by_external', (q) => q.eq('connectionId', conn)).collect()) await ctx.db.delete(r._id);
  for (const r of await ctx.db.query('agentEvents').withIndex('by_thread', (q) => q.eq('connectionId', conn)).collect()) await ctx.db.delete(r._id);
  for (const r of await ctx.db.query('agentOutbox').withIndex('by_connection', (q) => q.eq('connectionId', conn)).collect()) await ctx.db.delete(r._id);
}

type Row = Doc<'agentThreads'> | Thread;

/** A Captain back from its thread row, as capy:captains lists it; agents:captains serves these to the Mac (5.5c). */
export const threadCaptain = (r: Row): Captain => ({
  id: r.externalId,
  name: r.title,
  color: r.color ?? '#5AAB6B',
  avatar: r.avatar ?? { emoji: '🛠️' },
  status: r.status,
  needsYou: r.needsYou,
  crewNeedsYou: r.crewNeedsYou ?? 0,
  crewCount: r.crewCount ?? 0,
  unread: r.unread,
  lastActivityAt: r.lastActivityAt,
  ...(r.queued ? { queued: true } : {}),
  ...(r.cleared ? { cleared: true } : {}),
  ...(r.pinnedAt !== undefined ? { pinnedAt: r.pinnedAt } : {}),
  ...(r.answered ? { answered: r.answered } : {}),
  ...(r.answeredVia ? { answeredVia: r.answeredVia } : {}),
  ...(r.seen ? { seen: true } : {}),
});

/** A crew thread in flight back from its thread row, as capy:flight lists it. */
export const threadFlight = (r: Row): FlightThread => ({
  id: r.externalId,
  captainId: r.parentId!,
  title: r.title,
  status: r.status === 'waiting' ? 'waiting' : 'working',
  at: r.lastActivityAt,
  ...(r.summary ? { summary: r.summary } : {}),
  ...(r.queued ? { queued: true } : {}),
  ...(r.reason ? { reason: r.reason } : {}),
});

/** An issue back from its work item, as capy:issues lists it. */
export const itemIssue = (r: Doc<'agentWorkItems'> | WorkItem): FlightIssue => ({
  id: r.externalId,
  code: r.code,
  title: r.title,
  state: r.state,
  at: r.at,
  ...(r.description !== undefined ? { description: r.description } : {}),
});
