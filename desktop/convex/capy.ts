// Your Capy Captains for Agents, through the Capy adapter (adapters/capy.ts) on the Capy connection. Capy has no
// push, so Kepler keeps the latest list in the captains table: each app's refresh, a cron, and your reads write it, and
// both apps read it through a live query, so a Captain you clear or read on one device clears on the other at once.
import { ConvexError, v, type ObjectType, type PropertyValidators } from 'convex/values';
import { answerPairs, askAnswered, askNow, askOff, capyForm, cleanCaptainText, FORM_TOOLS, liveForm, type CapyAsk, clearedBack, faceColor, type AgentFace, crewAsking, crewHolds, crewInFlight, crewWaitsOnYou, needsYouLines, sortCaptains, type Captain, type CaptainMessage, type CaptainEarlier, type CaptainView, type CaptainUploadTarget, type CrewThread, type PendingCaptainSend } from '../src/shared/captains';
import { shipAsks } from '../src/shared/ship';
import { askMarkers, askPictures, brokenMarkers, closeMarkers, decisionCards, driveRef, linkAskImages, type MessageFile } from '../src/shared/ask';
import { internal } from './_generated/api';
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import { askStateFields, captainFields, modelChoice } from './integrationsSchema';
import type { Infer } from 'convex/values';
import type { FunctionReference } from 'convex/server';
import { userAction, userMutation, userQuery, type Loaded } from './lib';
import { nudgePush } from './push';
import { checkPulls } from './pulls';
import { appTier } from './presence';
import { generate } from './ai';
import { LANGUAGE_ENGLISH } from '../src/shared/i18n';
import { capyAdapter, capyConn, capyConnOf, capyConnected, capyWebOf, type CapyRow, capyRequest, type CapyConn, captainAvatar, captainName, captainStatus, transcript as readTranscript, type RawCaptain as Raw, type TranscriptItem as Item, type TranscriptPage as Page } from './adapters/capy';
import { CAPY_CONNECTION, captainThread, crewThread, issueItem, issueTruths, syncCapyThreads, syncCapyWorkItems } from './agentTables';
import { briefLine, CREW_IDLE, crewListed, listedState, TASKS_UNREAD, threadShown, waitCall, waitReason, type CrewIssue, type FlightHide, type FlightIssue, type FlightThread, type IssueMeta, type IssueState } from '../src/shared/inFlight';

/** One Capy call on the Capy connection (adapters/capy.ts). */
const capy = <T>(conn: CapyConn, path: string, init: RequestInit = {}): Promise<T> => capyRequest<T>(conn, path, init);

/**
 * Whether Capy said there's no such Captain. The new agents panel opens its plain chats (convex/capyChats.ts) in the
 * Captain chat, so a view of one reads it as a thread instead; its digest and crew are empty.
 */
const notFound = (e: unknown): boolean => e instanceof ConvexError && /^Capy (400|404)\b/.test(String(e.data));

/** agents:capyLoad, typed here so capy.ts's own types don't depend on the generated api that includes them. */
const capyLoad = (): FunctionReference<'query', 'internal', Record<string, never>, Loaded<CapyRow>> => internal.agents.capyLoad;

/** A userAction that reaches Capy: one query (agents:capyLoad) checks the caller and reads Capy's key, opened for the handler. */
export function capyAction<A extends PropertyValidators, R>(def: { args: A; handler: (ctx: ActionCtx, args: ObjectType<A>, conn: CapyConn) => Promise<R> }) {
  return userAction<A, R, CapyRow>({ args: def.args, load: capyLoad(), handler: async (ctx, args, row) => def.handler(ctx, args, await capyConnOf(row)) });
}

/** A Captain as the apps show it; `web` is the connection's Capy web app (capyWebOf), where stock avatars live. */
const captain = (c: Raw, web: string): Captain => ({
  id: c.id,
  name: captainName(c),
  color: c.avatar?.background ?? '#5AAB6B',
  avatar: captainAvatar(c, web),
  status: captainStatus(c),
  needsYou: c.needsYou,
  crewNeedsYou: c.crewNeedsYou ?? 0,
  crewCount: c.crewCount ?? 0,
  unread: c.hasUnreads,
  lastActivityAt: Date.parse(c.lastActivityAt) || 0,
  ...(c.queuedAt && c.status !== 'working' ? { queued: true } : {}),
});

const crewOf = async (conn: CapyConn, id: string) => (await capy<{ items: CrewThread[] }>(conn, `/captains/${id}/crew`)).items;

type AskState = Infer<typeof askStateFields>;
/** What Kepler's word on a Captain's own ask makes of it: answered (and how), or seen since you opened the chat. */
const answeredOf = (r: AskState | undefined): Pick<Captain, 'answered' | 'answeredVia' | 'seen'> =>
  r?.state === 'you' || r?.state === 'relayed' || r?.state === 'closed' ? { answered: r.state, ...(r.via ? { answeredVia: r.via } : {}) } : r?.acked ? { seen: true } : {};

/** How far back a check for which ask a thread waits on reads: enough to reach the message that asked past a turn's tool calls. */
const ASK_PAGE = 100;

/** A thread whose ask Kepler may count answered: a Captain, or a crew thread with its Captain's id. */
type Asking = { id: string; captainId?: string; status: string; ask?: CapyAsk | null; lastActivityAt?: string | null };

/**
 * Brings Kepler's word on each waiting thread's ask up to date (askNow). A thread at rest that has moved since it was last
 * checked gets its newest transcript page read (one Capy call) to tell whether it still waits on the same ask; a working
 * one is left until its turn ends, unless `busy` (you just opened its chat). A Captain's or crew thread's needs-you counts
 * as relayed once an agent's message reached it after the ask and it did something since, and a crew thread's once it
 * reported again without asking again.
 */
async function checkAsks(conn: CapyConn, threads: Asking[], rows: Map<string, AskState>, names: Map<string, string>, busy = false): Promise<AskState[]> {
  const out: AskState[] = [];
  await Promise.all(threads.map(async (t) => {
    const row = rows.get(t.id), seenAt = Date.parse(t.lastActivityAt ?? '') || 0;
    if ((t.status === 'working' && !busy) || row?.seenAt === seenAt) return;
    const page = await transcript(conn, t.id, undefined, ASK_PAGE).catch(() => null);
    if (!page) return;
    const { by, via: kept, ...word } = askNow(t, page.items, row);
    const via = by ? names.get(by) ?? (await capy<{ title?: string | null }>(conn, `/threads/${by}`).then((r) => r.title || undefined, () => undefined)) : kept;
    out.push({ threadId: t.id, ...(t.captainId ? { captainId: t.captainId } : {}), ...word, ...(via ? { via } : {}), seenAt });
  }));
  return out;
}

/** Your Captains as listed, with what to store about their asks; `crews` are the crews read, as the ids still waiting on you. */
type Listed = { list: Captain[]; asks: AskState[]; crews: { captainId: string; ids: string[] }[] };

/**
 * Applies Kepler's word on asks to Capy's list: checks each waiting thread's ask (checkAsks), and counts a crew only by
 * the threads waiting on you whose ask is still open and unseen. A Captain's ask that came up from its crew (no row of
 * its own raised it, and a crew thread held an ask while it was open) closes once no crew thread holds one any more
 * (crewHolds): archived, moved on, relayed or answered.
 * `opened` is a Captain whose chat you just opened: its own ask and its crew's open asks are marked seen, so they leave the
 * counters. A Captain whose crew wasn't read keeps Capy's count.
 */
async function withAsks(ctx: ActionCtx, conn: CapyConn, items: Raw[], crews: Map<string, CrewThread[]>, opened?: string): Promise<Listed> {
  const rows = new Map((await ctx.runQuery(internal.capy.askRows, {})).map((r) => [r.threadId, r]));
  const names = new Map(items.map((c) => [c.id, c.name || c.title || 'Captain']));
  const asking = [...crews].map(([captainId, crew]) => ({ captainId, crew: crew.filter(crewAsking) }));
  const asks = new Map((await checkAsks(conn, [...items.filter((c) => c.needsYou), ...asking.flatMap(({ captainId, crew }) => crew.map((t) => ({ ...t, captainId })))], rows, names, !!opened)).map((a) => [a.threadId, a]));
  const word = (id: string) => asks.get(id) ?? rows.get(id);
  for (const c of items) {
    const r = word(c.id), crew = crews.get(c.id);
    if (!c.needsYou || !r?.surfaced || !crew || (r.state !== 'open' && r.state !== 'closed')) continue;
    const holds = crew.some((t) => crewHolds(t, word(t.id)));
    const next = holds ? { ...r, state: 'open' as const, fromCrew: true } : r.fromCrew ? { ...r, state: 'closed' as const } : r;
    if (next.state !== r.state || next.fromCrew !== r.fromCrew) asks.set(c.id, next);
  }
  for (const id of opened ? [opened, ...(crews.get(opened) ?? []).filter(crewAsking).map((t) => t.id)] : []) {
    const r = word(id);
    if (r && !askAnswered(r) && !r.acked) asks.set(id, { ...r, acked: true });
  }
  const list = items.map((c) => captain(c, capyWebOf(conn))).map((c) => {
    const crew = crews.get(c.id);
    return crew ? { ...c, crewNeedsYou: crew.filter((t) => crewWaitsOnYou(t) && !askOff(word(t.id))).length } : c;
  });
  return { list, asks: [...asks.values()], crews: asking.map(({ captainId, crew }) => ({ captainId, ids: crew.map((t) => t.id) })) };
}

/** Captains you're a member of (yours, or ones shared with you), not every Captain in the organization. */
async function fetchCaptains(ctx: ActionCtx, conn: CapyConn): Promise<Listed> {
  const { items } = await capy<{ items: Raw[] }>(conn, '/captains');
  const mine = items.filter((c) => c.member && !c.archived), crews = new Map<string, CrewThread[]>();
  await Promise.all(mine.map(async (c) => {
    const crew = c.crewNeedsYou || c.needsYou ? await crewOf(conn, c.id).catch(() => null) : [];
    if (crew) crews.set(c.id, crew);
  }));
  return withAsks(ctx, conn, mine, crews);
}

/**
 * Your Captains with every crew read, for In flight: one /captains and one /crew per Captain with a crew. A crew that
 * can't be read is left out of `crews`, so its stored rows stay until a read works.
 */
async function fetchCrews(ctx: ActionCtx, conn: CapyConn): Promise<Listed & { all: Map<string, CrewThread[]> }> {
  const { mine, crews } = await readCrews(conn);
  return { ...(await withAsks(ctx, conn, mine, crews)), all: crews };
}

/** Every Captain the key sees (`captains`), yours (`mine`), and the crew of each of yours that could be read (`crews`), as Capy lists them. */
export async function readCrews(conn: CapyConn): Promise<{ captains: Raw[]; mine: Raw[]; crews: Map<string, CrewThread[]> }> {
  const { items } = await capy<{ items: Raw[] }>(conn, '/captains');
  const mine = items.filter((c) => c.member && !c.archived), crews = new Map<string, CrewThread[]>();
  await Promise.all(mine.map(async (c) => {
    const crew = c.crewCount || c.crewNeedsYou || c.needsYou ? await crewOf(conn, c.id).catch(() => null) : [];
    if (crew) crews.set(c.id, crew);
  }));
  return { captains: items, mine, crews };
}

/** Kepler's word on every thread's ask (askStates); a handful of rows. */
export const askRows = internalQuery({
  args: {},
  handler: async (ctx): Promise<AskState[]> => (await ctx.db.query('askStates').collect()).map(({ _id, _creationTime, ...r }) => r),
});

/** Your Captains as Kepler shows them: the stored list with Kepler's cleared, pinned and answered flags, those that need you first. */
export async function captainRows(ctx: QueryCtx): Promise<Captain[]> {
  const [rows, cleared, pins, asks] = await Promise.all([ctx.db.query('captains').collect(), ctx.db.query('clearedCaptains').collect(), ctx.db.query('pinnedCaptains').collect(), ctx.db.query('askStates').collect()]);
  const ids = new Set(cleared.map((r) => r.captainId)), pinnedAt = new Map(pins.map((r) => [r.captainId, r.at]));
  const answered = new Map(asks.filter((r) => !r.captainId).map((r) => [r.threadId, r]));
  return sortCaptains(rows.map(({ _id, _creationTime, ...c }) => ({ ...c, ...(c.needsYou ? answeredOf(answered.get(c.id)) : {}), ...(ids.has(c.id) ? { cleared: true } : pinnedAt.has(c.id) ? { pinnedAt: pinnedAt.get(c.id) } : {}) })));
}

/** Mirrors your Captains and their crews in flight into agentThreads (agentTables.ts); answers how many rows it wrote. */
async function mirrorThreads(ctx: MutationCtx): Promise<number> {
  const [caps, flight] = await Promise.all([captainRows(ctx), ctx.db.query('crewFlight').collect()]);
  return syncCapyThreads(ctx, [...caps.map(captainThread), ...flight.map(({ _id, _creationTime, briefAt, reasonAt, ...t }) => crewThread(t))]);
}

/** Mirrors your Capy issues in flight into agentWorkItems. */
async function mirrorIssues(ctx: MutationCtx): Promise<number> {
  return syncCapyWorkItems(ctx, (await ctx.db.query('capyIssues').collect()).map(({ _id, _creationTime, readAt, askedAt, ...i }) => issueItem(i)));
}

/**
 * Fills agentThreads and agentWorkItems from the Capy tables, once, after the deploy that adds them (npx convex run
 * capy:backfillAgentTables). Every write since keeps them in step, so running it again writes nothing.
 */
export const backfillAgentTables = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ connection: string; threads: number; workItems: number }> => ({ connection: CAPY_CONNECTION, threads: await mirrorThreads(ctx), workItems: await mirrorIssues(ctx) }),
});

/** The live list both apps show; empty until the first refresh. */
export const captains = userQuery({
  args: {},
  handler: async (ctx) => captainRows(ctx),
});

/** Rereads Capy and stores what it says; an app calls it on a timer while its Agents list is on screen, and it answers the stored list. */
export const list = capyAction({
  args: {},
  handler: async (ctx, _args, conn): Promise<Captain[]> => ctx.runMutation(internal.capy.store, { ...(await fetchCaptains(ctx, conn)), client: true }),
});

/** What's in flight: your Captains' crew threads that are working or waiting on their own wake, with their briefs once read. */
export const flight = userQuery({
  args: {},
  handler: async (ctx): Promise<FlightThread[]> => (await ctx.db.query('crewFlight').collect()).map(({ _id, _creationTime, briefAt, reasonAt, ...t }) => t),
});

/** Your tasks in In flight: the Capy issues assigned to you that are In progress, Needs you or Waiting, with each description once read, and what Capy says about them (issueTruths). */
export const issues = userQuery({
  args: {},
  handler: async (ctx): Promise<FlightIssue[]> => {
    const truths = await issueTruths(ctx);
    return (await ctx.db.query('capyIssues').collect()).map(({ _id, _creationTime, readAt, askedAt, ...i }) => ({ ...i, ...truths.get(i.id) }));
  },
});

/**
 * Your Captains' work in In flight: the open issues assigned to each Captain or its crew, filed under the Captain, with
 * what Capy says about them (issueTruths). Once the check has read an issue's pull requests, `prOpen` follows them, so
 * an app built before `pr` existed stops listing an In review issue whose pull request merged.
 */
export const crewIssues = userQuery({
  args: {},
  handler: async (ctx): Promise<CrewIssue[]> => {
    const truths = await issueTruths(ctx);
    return (await ctx.db.query('crewIssues').collect()).map(({ _id, _creationTime, ...i }) => {
      const t = truths.get(i.id);
      return t ? { ...i, ...t, prOpen: t.pr === 'open' } : i;
    });
  },
});

/** The In flight rows you cleared (crew threads, agent chats and Capy issues); each stays hidden until it moves on (hiddenRow). */
export const flightHides = userQuery({
  args: {},
  handler: async (ctx): Promise<FlightHide[]> => (await ctx.db.query('flightHides').collect()).map(({ row, at, status }) => ({ row, at, status })),
});

/** How long a hide is kept: a row that hasn't moved on in this long isn't coming back. */
const HIDE_KEPT = 14 * 24 * 3_600_000;

/**
 * Hides an In flight row (Clear, on any row) until it moves on; never touches Capy or the agent, so an issue keeps its state.
 * A crew thread's hide goes when the thread leaves In flight (storeFlight), so its next run shows; an issue's holds its
 * updatedAt and state, so any later change to either shows it.
 */
export const hideFlight = userMutation({
  args: { row: v.string(), at: v.number(), status: v.string() },
  handler: async (ctx, { row, at, status }): Promise<null> => {
    const now = Date.now();
    for (const r of await ctx.db.query('flightHides').collect()) if (r.row === row || now - r.hiddenAt > HIDE_KEPT) await ctx.db.delete(r._id);
    await ctx.db.insert('flightHides', { row, at, status, hiddenAt: now });
    return null;
  },
});

/** Shows a row hideFlight hid again (its Undo). */
export const showFlight = userMutation({
  args: { row: v.string() },
  handler: async (ctx, { row }): Promise<null> => {
    for (const r of await ctx.db.query('flightHides').withIndex('by_row', (q) => q.eq('row', row)).collect()) await ctx.db.delete(r._id);
    return null;
  },
});

/** Whose tasks they are (your name) and the organization's issue states, for In flight's header and status menu. */
export const issueMeta = userQuery({
  args: {},
  handler: async (ctx): Promise<IssueMeta> => {
    const r = await ctx.db.query('capyIssueMeta').first();
    return { name: r?.name ?? null, states: r?.states ?? [] };
  },
});

export type RawIssue = { id: string; code: string; title: string; state: { name: string; type: string }; updatedAt: string; description?: string; assignees: { kind: string; id: string }[]; parentId?: string | null; subIssueCount?: number; closedSubIssueCount?: number };

/** Your listed issues (listedState) as stored, and `me`: the key's own user, the one person assigned to every open issue listed for `assignee=me`. */
type Mine = { issues: Omit<FlightIssue, 'description'>[]; me: string | null };

/**
 * The Capy issues assigned to the key's own user (you) in a state In flight lists, from one call for every open one (which
 * also says who `me` is); null when Capy can't be read.
 */
export async function myIssues(conn: CapyConn): Promise<Mine | null> {
  try {
    const { items } = await capy<{ items: RawIssue[] }>(conn, '/issues?assignee=me&status=open&limit=200');
    const users = items.map((i) => new Set(i.assignees.filter((a) => a.kind === 'user').map((a) => a.id)));
    const common = users.length ? [...users[0]!].filter((id) => users.every((u) => u.has(id))) : [];
    return {
      issues: items.filter((i) => i.state.type !== 'closed' && listedState(i.state.name)).map((i) => ({ id: i.id, code: i.code, title: i.title, state: i.state.name, at: Date.parse(i.updatedAt) || 0 })),
      me: common.length === 1 ? common[0]! : null,
    };
  } catch (e) {
    console.warn(`capy issues: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** How many assignees one /issues call asks for, so its URL stays short. */
const ASSIGNEES_PER_CALL = 40;

/** How many pages of one /issues call a refresh follows. */
const ISSUE_PAGES = 5;

/** The Captains' issues as stored, so a refresh rereads an In review issue's pull requests only once it changes. */
export const storedCrewIssues = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ id: string; at: number; prOpen?: boolean }[]> => (await ctx.db.query('crewIssues').collect()).map(({ id, at, prOpen }) => ({ id, at, ...(prOpen !== undefined ? { prOpen } : {}) })),
});

/** The most issue reads (GET /issues/{code}) one refresh makes to see whether an In review issue has an open pull request. */
const PR_READS = 20;

/** The most issues one refresh reads for their sub-issues (GET /issues/{code}), and the most outside threads it reads (GET /threads/{id}). */
const TREE_READS = 20;

/** A crew thread in flight, as storeFlight takes it. */
const flightThread = (t: CrewThread, captainId: string): FlightThread => ({ id: t.id, captainId, title: t.title || 'Untitled thread', status: t.status === 'working' ? 'working' : 'waiting', at: Date.parse(t.lastActivityAt ?? '') || 0, ...(t.status !== 'working' && t.queuedAt ? { queued: true } : {}) });

/** The crew threads In flight lists, as storeFlight takes them: in flight in Capy (crewInFlight), and shown now (threadShown). */
const shownThreads = (crew: readonly CrewThread[], captainId: string, now: number): FlightThread[] => crew.filter(crewInFlight).map((t) => flightThread(t, captainId)).filter((t) => threadShown(t, now));

/** A Capy issue as a Captain's issue, filed under `captainId` with the threads it's assigned to. */
const crewIssue = (i: RawIssue, captainId: string, threads: string[]): CrewIssue => ({ id: i.id, code: i.code, title: i.title, state: i.state.name, at: Date.parse(i.updatedAt) || 0, captainId, threads, ...(i.parentId ? { parent: i.parentId } : {}) });

/**
 * The open issues assigned to each Captain whose crew was read, or to any thread in that crew (Capy's assignee filter
 * takes thread ids, any of which matches; it has no "crew"), in a state crewListed lets through, each filed under its
 * Captain with the crew threads it's assigned to. Then each such open issue's open sub-issues assigned to threads in no
 * crew (a Captain only crews threads in its own project, so another project's recreation threads stay outside),
 * filed under the same Captain, and those outside threads that are live (`threads`, read one by one), so each shows
 * as its own row. A thread in a crew is only ever its crew's. Null when Capy can't be read, so the stored rows stay. An
 * In review issue that In flight would list only for its pull request (no live thread, updated within CREW_IDLE)
 * carries `prOpen`, read from the issue (the list leaves pull requests out) once per version (`known`), kept when a read fails,
 * for at most `prReads` issues.
 */
export async function crewIssuesOf(conn: CapyConn, crews: Map<string, CrewThread[]>, known: { id: string; at: number; prOpen?: boolean }[], prReads = PR_READS): Promise<{ issues: CrewIssue[]; threads: FlightThread[] } | null> {
  const owner = new Map<string, string>();
  for (const [captainId, crew] of crews) {
    owner.set(captainId, captainId);
    for (const t of crew) if (!t.archived) owner.set(t.id, captainId);
  }
  const ids = [...owner.keys()], found = new Map<string, CrewIssue>(), parents = new Map<string, string>(), outside = new Map<string, string>();
  try {
    for (let n = 0; n < ids.length; n += ASSIGNEES_PER_CALL) {
      const query = `${ids.slice(n, n + ASSIGNEES_PER_CALL).map((id) => `assignee=${encodeURIComponent(id)}`).join('&')}&status=open&limit=200`;
      let cursor: string | null = null;
      for (let page = 0; page < ISSUE_PAGES; page++) {
        const r: { items: RawIssue[]; cursor?: string | null } = await capy(conn, `/issues?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        for (const i of r.items) {
          const threads = i.assignees.filter((a) => a.kind === 'thread' && owner.has(a.id)).map((a) => a.id);
          if (!threads.length || i.state.type === 'closed') continue;
          if ((i.subIssueCount ?? 0) > (i.closedSubIssueCount ?? 0)) parents.set(i.code, owner.get(threads[0]!)!);
          if (crewListed(i.state.name)) found.set(i.id, crewIssue(i, owner.get(threads[0]!)!, threads.filter((t) => !crews.has(t))));
        }
        cursor = r.cursor ?? null;
        if (!cursor) break;
      }
    }
    const trees = await Promise.all([...parents].slice(0, TREE_READS).map(([code, captainId]) => capy<{ subIssues?: RawIssue[] }>(conn, `/issues/${encodeURIComponent(code)}`).then((d) => ({ captainId, subs: d.subIssues ?? [] }))));
    for (const { captainId, subs } of trees) {
      for (const i of subs) {
        const threads = i.assignees.filter((a) => a.kind === 'thread' && !owner.has(a.id)).map((a) => a.id);
        if (!threads.length || i.state.type === 'closed' || found.has(i.id) || i.assignees.some((a) => owner.has(a.id))) continue;
        for (const t of threads) if (!outside.has(t)) outside.set(t, captainId);
        if (crewListed(i.state.name)) found.set(i.id, crewIssue(i, captainId, threads));
      }
    }
  } catch (e) {
    console.warn(`capy crew issues: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  const read = await Promise.all([...outside].slice(0, TREE_READS).map(([id, captainId]) => capy<CrewThread>(conn, `/threads/${encodeURIComponent(id)}`).then((t) => ({ t, captainId }), () => null)));
  const now = Date.now();
  const threads = read.flatMap((r) => (r ? shownThreads([r.t], r.captainId, now) : []));
  const live = new Set([...[...crews].flatMap(([captainId, crew]) => shownThreads(crew, captainId, now)), ...threads].map((t) => t.id)), stored = new Map(known.map((k) => [k.id, k]));
  let reads = 0;
  for (const i of found.values()) {
    if (i.state.trim().toLowerCase() !== 'in review' || i.threads.some((t) => live.has(t)) || now - i.at > CREW_IDLE) continue;
    const k = stored.get(i.id);
    if (k?.at === i.at && k.prOpen !== undefined) i.prOpen = k.prOpen;
    else if (reads++ < prReads) i.prOpen = await capy<{ pullRequests?: { state: string }[] }>(conn, `/issues/${i.code}`).then((d) => (d.pullRequests ?? []).some((p) => p.state === 'open' || p.state === 'draft'), () => k?.prOpen);
    else if (k?.prOpen !== undefined) i.prOpen = k.prOpen;
    if (i.prOpen === undefined) delete i.prOpen;
  }
  return { issues: [...found.values()], threads };
}

/** How long your name and the issue states are kept before a refresh reads them again. */
const META_EVERY = 30 * 60_000;

/** Reads your name (GET /users, by `me`) and the issue states (GET /issue-states) and keeps them; a failed read keeps the old ones. */
async function readMeta(ctx: ActionCtx, conn: CapyConn, me: string | null): Promise<void> {
  const [users, states] = await Promise.all([
    me ? capy<{ items: { id: string; email: string | null; firstName: string | null; lastName: string | null }[] }>(conn, '/users').catch(() => null) : null,
    capy<{ items: IssueState[] }>(conn, '/issue-states').catch(() => null),
  ]);
  const u = users?.items.find((x) => x.id === me);
  const name = u ? [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email?.split('@')[0] || null : null;
  await ctx.runMutation(internal.capy.saveIssueMeta, {
    ...(me ? { me } : {}),
    ...(name ? { name } : {}),
    ...(states ? { states: states.items.map((x) => ({ id: x.id, name: x.name, type: x.type === 'closed' ? ('closed' as const) : ('open' as const), isDefault: !!x.isDefault })) } : {}),
  });
}

const stateFields = v.object({ id: v.string(), name: v.string(), type: v.union(v.literal('open'), v.literal('closed')), isDefault: v.boolean() });

export const saveIssueMeta = internalMutation({
  args: { me: v.optional(v.string()), name: v.optional(v.string()), states: v.optional(v.array(stateFields)) },
  handler: async (ctx, a): Promise<void> => {
    const r = await ctx.db.query('capyIssueMeta').first();
    const next = { ...(a.me ? { me: a.me } : {}), ...(a.name ? { name: a.name } : {}), ...(a.states ? { states: a.states } : {}), at: Date.now() };
    if (r) await ctx.db.patch(r._id, next);
    else await ctx.db.insert('capyIssueMeta', { states: [], ...next });
  },
});

/** The Captain a moved crew issue is filed under and the crew threads it's assigned to, so an undo can file it back. */
const crewFields = v.object({ captainId: v.string(), threads: v.array(v.string()), prOpen: v.optional(v.boolean()), parent: v.optional(v.string()) });

/**
 * Moves one of your tasks to another state (PATCH /issues/{code} with its stateId), then stores what Capy answered: a
 * task moved to a state In flight doesn't list leaves Your tasks, and one of yours moved back (an undo) returns at once. Throws
 * when Capy refuses, so the app puts the row back. In flight no longer calls it (it only clears rows); it stays for the
 * Mac and phone builds already installed.
 */
export const setIssueState = capyAction({
  args: { id: v.string(), code: v.string(), stateId: v.string(), crew: v.optional(crewFields) },
  handler: async (ctx, { code, stateId, crew }, conn): Promise<null> => {
    if (!/^[A-Z][A-Z0-9]*-\d+$/.test(code) || !/^[\w-]{1,128}$/.test(stateId)) throw new ConvexError('That isn’t an issue or state Capy knows');
    const i = await capy<RawIssue>(conn, `/issues/${code}`, { method: 'PATCH', body: JSON.stringify({ stateId }) });
    await ctx.runMutation(internal.capy.applyIssueState, {
      issue: { id: i.id, code: i.code, title: i.title, state: i.state.name, at: Date.parse(i.updatedAt) || Date.now() },
      open: i.state.type !== 'closed',
      assignees: i.assignees.filter((a) => a.kind === 'user').map((a) => a.id),
      ...(i.description !== undefined ? { description: i.description.slice(0, 20_000) } : {}),
      ...(crew ? { crew } : {}),
    });
    return null;
  },
});

/** How long a move is remembered: longer than any refresh can run (an action's 10 minutes), so none outlives it. */
const MOVE_KEPT = 11 * 60_000;

/**
 * Stores a move Capy answered, and records it (capyIssueMoves) so a refresh that read Capy before it can't undo it. A
 * Captain's issue (crewIssues) leaves In flight once it's out of crewListed's states, and `crew` files one moved back in.
 */
export const applyIssueState = internalMutation({
  args: { issue: v.object({ id: v.string(), code: v.string(), title: v.string(), state: v.string(), at: v.number() }), open: v.boolean(), assignees: v.array(v.string()), description: v.optional(v.string()), crew: v.optional(crewFields) },
  handler: async (ctx, { issue, open, assignees, description, crew }): Promise<void> => {
    const now = Date.now();
    for (const m of await ctx.db.query('capyIssueMoves').collect()) if (m.id === issue.id || now - m.writtenAt > MOVE_KEPT) await ctx.db.delete(m._id);
    await ctx.db.insert('capyIssueMoves', { id: issue.id, at: issue.at, writtenAt: now });
    const r = await ctx.db.query('capyIssues').withIndex('by_issue', (q) => q.eq('id', issue.id)).unique();
    const listed = open && listedState(issue.state);
    if (r && listed) await ctx.db.patch(r._id, { state: issue.state, at: issue.at });
    else if (r) await ctx.db.delete(r._id);
    else {
      const me = (await ctx.db.query('capyIssueMeta').first())?.me;
      if (listed && me && assignees.includes(me)) await ctx.db.insert('capyIssues', { ...issue, askedAt: Date.now(), ...(description !== undefined ? { description, readAt: issue.at } : {}) });
    }
    const c = await ctx.db.query('crewIssues').withIndex('by_issue', (q) => q.eq('id', issue.id)).unique();
    const kept = open && crewListed(issue.state);
    if (c && kept) await ctx.db.patch(c._id, { state: issue.state, at: issue.at });
    else if (c) await ctx.db.delete(c._id);
    else if (kept && crew) await ctx.db.insert('crewIssues', { ...issue, ...crew });
    await mirrorIssues(ctx);
  },
});

/**
 * Rereads your Captains, all their crews, the issues assigned to them (crewIssuesOf) and your open Capy issues into the
 * backend, which every device's capy:flight, capy:crewIssues, capy:issues and capy:captains then show; an app calls it on a timer only while its In flight panel is open. It stands
 * in for that refresh's capy:list. Answers null, or TASKS_UNREAD when everything but your tasks was read.
 */
export const refreshFlight = capyAction({
  args: {},
  handler: async (ctx, _args, conn): Promise<string | null> => {
    const startedAt = Date.now();
    const [{ all: crews, ...listed }, mine] = await Promise.all([fetchCrews(ctx, conn), myIssues(conn)]);
    await ctx.runMutation(internal.capy.store, { ...listed, client: true });
    const crewWork = await crewIssuesOf(conn, crews, await ctx.runQuery(internal.capy.storedCrewIssues, {}));
    const threads = [...[...crews].flatMap(([captainId, crew]) => shownThreads(crew, captainId, startedAt)), ...(crewWork?.threads ?? [])];
    const metaDue = await ctx.runMutation(internal.capy.storeFlight, { threads, read: [...crews.keys()], startedAt, ...(crewWork ? { crewIssues: crewWork.issues } : {}), ...(mine ? { issues: mine.issues, ...(mine.me ? { me: mine.me } : {}) } : {}) });
    if (metaDue) await readMeta(ctx, conn, mine?.me ?? null);
    return mine ? null : TASKS_UNREAD;
  },
});

/** A brief still unread after this long is asked for again. */
const BRIEF_RETRY = 10 * 60_000;

/** An issue's description that couldn't be read is asked for again after this long. */
const ISSUE_RETRY = 60_000;

/**
 * Stores your listed Capy issues (In progress, Needs you, Waiting) as read, writing only what changed; one that moved on, closed or was unassigned is deleted.
 * An issue that's new, or changed since its description was read, gets it read in the background. An issue you moved
 * after the refresh began (`startedAt`), or whose listed version is older than your move's, is left as the move stored
 * it, so a list read before the move can't bring a task back or take one away.
 */
async function storeIssues(ctx: MutationCtx, issues: Omit<FlightIssue, 'description'>[], startedAt: number | undefined): Promise<void> {
  const old = new Map((await ctx.db.query('capyIssues').collect()).map((r) => [r.id, r]));
  const moves = new Map((await ctx.db.query('capyIssueMoves').collect()).map((m) => [m.id, m]));
  const moved = (id: string, at = 0) => {
    const m = moves.get(id);
    return !!m && ((startedAt !== undefined && m.writtenAt >= startedAt) || (!!at && at < m.at));
  };
  const now = Date.now(), due: string[] = [];
  for (const i of issues) {
    const r = old.get(i.id);
    old.delete(i.id);
    if (moved(i.id, i.at)) continue;
    const ask = r?.readAt !== i.at && now - (r?.askedAt ?? 0) > ISSUE_RETRY;
    if (ask) due.push(i.code);
    if (!r) await ctx.db.insert('capyIssues', { ...i, askedAt: now });
    else if (ask || r.code !== i.code || r.title !== i.title || r.state !== i.state || r.at !== i.at) await ctx.db.patch(r._id, { ...i, ...(ask ? { askedAt: now } : {}) });
  }
  for (const r of old.values()) if (!moved(r.id)) await ctx.db.delete(r._id);
  if (due.length) await ctx.scheduler.runAfter(0, internal.capy.issueDescriptions, { codes: due });
}

/**
 * Stores the issues your Captains' crews are on as read, writing only what changed; one that closed, left the listed
 * states or was unassigned is deleted. A Captain whose crew wasn't read (`read`) keeps its rows, unless it's gone. An issue
 * you moved after the refresh began (`startedAt`), or whose listed version is older than your move's, is left as the move
 * stored it, as storeIssues does.
 */
async function storeCrewIssues(ctx: MutationCtx, issues: CrewIssue[], read: string[], startedAt: number | undefined): Promise<void> {
  const old = new Map((await ctx.db.query('crewIssues').collect()).map((r) => [r.id, r]));
  const moves = new Map((await ctx.db.query('capyIssueMoves').collect()).map((m) => [m.id, m]));
  const moved = (id: string, at = 0) => {
    const m = moves.get(id);
    return !!m && ((startedAt !== undefined && m.writtenAt >= startedAt) || (!!at && at < m.at));
  };
  for (const i of issues) {
    const r = old.get(i.id);
    old.delete(i.id);
    if (moved(i.id, i.at)) continue;
    if (!r) await ctx.db.insert('crewIssues', i);
    else if (r.code !== i.code || r.title !== i.title || r.state !== i.state || r.at !== i.at || r.captainId !== i.captainId || r.threads.join() !== i.threads.join() || r.prOpen !== i.prOpen || r.parent !== i.parent) await ctx.db.replace(r._id, i);
  }
  const kept = new Set(read);
  for (const r of old.values()) if (!moved(r.id) && (kept.has(r.captainId) || !(await ctx.db.query('captains').withIndex('by_captain', (q) => q.eq('id', r.captainId)).first()))) await ctx.db.delete(r._id);
}

/** Reads each issue's description (GET /issues/{code}; the list leaves it out) and stores it with the version it's from. */
export const issueDescriptions = internalAction({
  args: { codes: v.array(v.string()) },
  handler: async (ctx, { codes }): Promise<void> => {
    const conn = await capyConn(ctx);
    const rows = await Promise.all(codes.map((code) => capy<RawIssue>(conn, `/issues/${encodeURIComponent(code)}`).then((i) => ({ id: i.id, description: (i.description ?? '').slice(0, 20_000), at: Date.parse(i.updatedAt) || 0 }), () => null)));
    const found = rows.filter((r) => r !== null);
    if (found.length) await ctx.runMutation(internal.capy.saveIssueDescriptions, { rows: found });
  },
});

export const saveIssueDescriptions = internalMutation({
  args: { rows: v.array(v.object({ id: v.string(), description: v.string(), at: v.number() })) },
  handler: async (ctx, { rows }): Promise<void> => {
    for (const { id, description, at } of rows) {
      const r = await ctx.db.query('capyIssues').withIndex('by_issue', (q) => q.eq('id', id)).unique();
      if (r && (r.description !== description || r.readAt !== at)) await ctx.db.patch(r._id, { description, readAt: at });
    }
    await mirrorIssues(ctx);
  },
});

/**
 * Stores the crew threads in flight for the Captains whose crews were read (`read`), writing only what changed and
 * keeping each brief; a thread that left is deleted. New threads get their brief read once, in the background, and a
 * thread that parks on its own wake (waiting, not queued, with an activity time not yet asked about) what it waits on (waitReasons). With
 * `issues` (left out when Capy's list couldn't be read), your listed Capy issues are stored too (storeIssues), as
 * read by a refresh that began at `startedAt`.
 * Answers whether your name and the issue states are due a read: never read, older than META_EVERY, or `me` changed.
 */
export const storeFlight = internalMutation({
  args: { threads: v.array(v.object({ id: v.string(), captainId: v.string(), title: v.string(), status: v.union(v.literal('working'), v.literal('waiting')), at: v.number(), queued: v.optional(v.boolean()) })), read: v.array(v.string()), crewIssues: v.optional(v.array(v.object({ id: v.string(), code: v.string(), title: v.string(), state: v.string(), at: v.number(), captainId: v.string(), threads: v.array(v.string()), prOpen: v.optional(v.boolean()), parent: v.optional(v.string()) }))), issues: v.optional(v.array(v.object({ id: v.string(), code: v.string(), title: v.string(), state: v.string(), at: v.number() }))), startedAt: v.optional(v.number()), me: v.optional(v.string()) },
  handler: async (ctx, { threads, read, crewIssues, issues, startedAt, me }): Promise<boolean> => {
    if (issues) await storeIssues(ctx, issues, startedAt);
    if (crewIssues) await storeCrewIssues(ctx, crewIssues, read, startedAt);
    const meta = issues ? await ctx.db.query('capyIssueMeta').first() : null;
    const metaDue = !!issues && (!meta || Date.now() - meta.at > META_EVERY || (!!me && meta.me !== me) || !meta.states.length);
    const old = new Map((await ctx.db.query('crewFlight').collect()).map((r) => [r.id, r]));
    const now = Date.now(), brief: string[] = [], waits: string[] = [];
    for (const t of threads) {
      const r = old.get(t.id);
      old.delete(t.id);
      const due = !r?.summary && now - (r?.briefAt ?? 0) > BRIEF_RETRY;
      if (due) brief.push(t.id);
      const parked = t.status === 'waiting' && !t.queued, asked = parked && r?.reasonAt !== t.at;
      if (asked) waits.push(t.id);
      const reason = parked && !asked ? { reason: r?.reason, reasonAt: r?.reasonAt } : { reason: undefined, reasonAt: asked ? t.at : undefined };
      if (!r) await ctx.db.insert('crewFlight', { ...t, briefAt: now, ...(asked ? { reasonAt: t.at } : {}) });
      else if (due || asked || r.title !== t.title || r.status !== t.status || r.at !== t.at || r.captainId !== t.captainId || r.queued !== t.queued || (!parked && (r.reason !== undefined || r.reasonAt !== undefined))) await ctx.db.patch(r._id, { ...t, queued: t.queued, ...reason, ...(due ? { briefAt: now } : {}) });
    }
    const kept = new Set(read);
    for (const r of old.values()) {
      if (!kept.has(r.captainId) && (await ctx.db.query('captains').withIndex('by_captain', (q) => q.eq('id', r.captainId)).first())) continue;
      await ctx.db.delete(r._id);
      for (const h of await ctx.db.query('flightHides').withIndex('by_row', (q) => q.eq('row', r.id)).collect()) await ctx.db.delete(h._id);
    }
    if (brief.length) await ctx.scheduler.runAfter(0, internal.capy.briefs, { ids: brief });
    if (waits.length) await ctx.scheduler.runAfter(0, internal.capy.waitReasons, { ids: waits });
    await mirrorThreads(ctx);
    if (issues) await mirrorIssues(ctx);
    return metaDue;
  },
});

const BRIEF_PROMPT = `You summarise the brief an agent was given, for a tooltip that says what the agent is working on.
Reply with one sentence only: at most 18 words, present continuous, starting with a verb ("Building…", "Fixing…"), plain text, no names of tools, files or threads unless essential, no trailing period.`;

/** A crew thread's brief: the first message it was given, which Capy lists first in its transcript. */
async function threadBrief(conn: CapyConn, id: string): Promise<string | null> {
  const { items } = await capy<Page>(conn, `/threads/${id}/messages?after=${'0'.repeat(26)}&limit=10`);
  return items.find((m) => m.source === 'user' && cleanCaptainText(m.text ?? ''))?.text ?? null;
}

/** Reads each thread's brief and keeps one line of it: a model's summary through the agent, or its opening sentences. */
export const briefs = internalAction({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }): Promise<void> => {
    const conn = await capyConn(ctx);
    const language = await ctx.runQuery(internal.prefs.language, {});
    const prompt = language === 'en' ? BRIEF_PROMPT : `${BRIEF_PROMPT}\nWrite the sentence in ${LANGUAGE_ENGLISH[language]}.`;
    const rows = await Promise.all(ids.map(async (id) => {
      const text = await threadBrief(conn, id).catch(() => null);
      if (!text) return null;
      const ai = await generate(ctx, [{ role: 'system', content: prompt }, { role: 'user', content: cleanCaptainText(text).slice(0, 6000) }]).catch(() => null);
      const line = ai?.text?.trim().split('\n')[0]?.replace(/^["“]|["”]$/g, '').replace(/\.$/, '').trim();
      return { id, summary: line && line.length <= 200 ? line : briefLine(text) };
    }));
    const found = rows.filter((r) => r !== null);
    if (found.length) await ctx.runMutation(internal.capy.saveBriefs, { rows: found });
  },
});

export const saveBriefs = internalMutation({
  args: { rows: v.array(v.object({ id: v.string(), summary: v.string() })) },
  handler: async (ctx, { rows }): Promise<void> => {
    for (const { id, summary } of rows) {
      const r = await ctx.db.query('crewFlight').withIndex('by_thread', (q) => q.eq('id', id)).unique();
      if (r && r.summary !== summary) await ctx.db.patch(r._id, { summary });
    }
    await mirrorThreads(ctx);
  },
});

/** How many transcript events a wait reason reads back from a thread's newest: its wait call and its last words before resting. */
const WAIT_ROWS = 30;

/**
 * Reads what each crew thread resting on its own wake waits on (waitReason) and keeps it for its row: its newest
 * transcript rows, and only when those hold no wait call, its subagents. Asked once each time a thread parks (storeFlight).
 */
export const waitReasons = internalAction({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }): Promise<void> => {
    const conn = await capyConn(ctx);
    const rows = await Promise.all(ids.map(async (id) => {
      const page = await transcript(conn, id, undefined, WAIT_ROWS).catch(() => null);
      if (!page) return null;
      const subagents = waitCall(page.items) ? 0 : await capy<{ items: { status: string; archived?: boolean }[] }>(conn, `/threads/${encodeURIComponent(id)}/subagents?limit=100`).then((p) => p.items.filter((s) => !s.archived && (s.status === 'working' || s.status === 'waiting')).length, () => 0);
      return { id, reason: waitReason(page.items, subagents) };
    }));
    const found = rows.filter((r) => r !== null);
    if (found.length) await ctx.runMutation(internal.capy.saveReasons, { rows: found });
  },
});

/** Keeps each thread's wait reason, while it still rests on the wake it was read for. */
export const saveReasons = internalMutation({
  args: { rows: v.array(v.object({ id: v.string(), reason: v.string() })) },
  handler: async (ctx, { rows }): Promise<void> => {
    for (const { id, reason } of rows) {
      const r = await ctx.db.query('crewFlight').withIndex('by_thread', (q) => q.eq('id', id)).unique();
      if (r && r.status === 'waiting' && r.reasonAt === r.at && r.reason !== reason) await ctx.db.patch(r._id, { reason });
    }
    await mirrorThreads(ctx);
  },
});

/** How often the server rereads Capy while no app on screen does, so badges and the hidden Mac's notifications stay right. */
export const POLL_EVERY = 2 * 60_000;

/**
 * The server's reread. Each run schedules the next (store does), so an app's own refresh can push it back instead
 * of both asking Capy, and the chain stops when no phone wants a badge and no app refreshes. A failed read still
 * keeps the chain going.
 */
export const poll = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    const conn = await capyConn(ctx);
    if (!conn.secret) return;
    const listed = await fetchCaptains(ctx, conn).catch((e: unknown) => (console.warn(`capy poll: ${e instanceof Error ? e.message : String(e)}`), undefined));
    await ctx.runMutation(internal.capy.store, listed ?? {});
  },
});

/** The polls waiting to run. */
async function pendingPolls(ctx: MutationCtx) {
  const jobs = await ctx.db.system.query('_scheduled_functions').withIndex('by_creation_time', (q) => q.gt('_creationTime', Date.now() - POLL_EVERY - 60_000)).collect();
  return jobs.filter((j) => /^capy(\.js)?:poll$/.test(j.name) && j.state.kind === 'pending');
}

/**
 * Keeps one poll waiting. An app's refresh moves it to POLL_EVERY from now (Capy was just read); the server's own
 * run schedules the next only while something listens: an app open, or a phone registered for the badge (presence.ts).
 */
async function nextPoll(ctx: MutationCtx, client: boolean): Promise<void> {
  const pending = await pendingPolls(ctx);
  if (client) for (const j of pending) await ctx.scheduler.cancel(j._id);
  else if (pending.length || (await appTier(ctx)) === 'away') return;
  await ctx.scheduler.runAfter(POLL_EVERY, internal.capy.poll, {});
}

/** Starts the polls if none is waiting and something listens: after a deploy, a failed run, a new phone, or an app coming back. */
export async function ensurePolling(ctx: MutationCtx): Promise<void> {
  if (!(await capyConnected(ctx)) || (await pendingPolls(ctx)).length || (await appTier(ctx)) === 'away') return;
  await ctx.scheduler.runAfter(0, internal.capy.poll, {});
}

export const keepPolling = internalMutation({ args: {}, handler: async (ctx): Promise<void> => ensurePolling(ctx) });

const same = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * Stores Capy's list (writing only what changed, so live queries stay quiet), brings back cleared Captains with
 * something new, lowers what the others are measured against once their waits end, and keeps Kepler's word on asks
 * (saveAsks).
 */
export const store = internalMutation({
  args: { list: v.optional(v.array(captainFields)), asks: v.optional(v.array(askStateFields)), crews: v.optional(v.array(v.object({ captainId: v.string(), ids: v.array(v.string()) }))), client: v.optional(v.boolean()) },
  handler: async (ctx, { list, asks = [], crews = [], client = false }): Promise<Captain[]> => {
    await nextPoll(ctx, client);
    if (!list) return captainRows(ctx);
    let changed = await saveAsks(ctx, list, asks, crews);
    const stored = new Map((await ctx.db.query('captains').collect()).map((r) => [r.id, r]));
    for (const c of list) {
      const old = stored.get(c.id);
      stored.delete(c.id);
      if (!old) await ctx.db.insert('captains', c);
      else if (!same((({ _id, _creationTime, ...rest }) => rest)(old), c)) await ctx.db.replace(old._id, c);
      else continue;
      changed = true;
    }
    for (const gone of stored.values()) {
      await ctx.db.delete(gone._id);
      changed = true;
    }
    for (const r of await ctx.db.query('clearedCaptains').collect()) {
      const c = list.find((x) => x.id === r.captainId), was = { needs: r.needs ?? false, crew: r.crew ?? 0 };
      if (!c) continue;
      if (clearedBack(c, was)) await ctx.db.delete(r._id);
      else if (c.crewNeedsYou < was.crew || (was.needs && !c.needsYou)) await ctx.db.patch(r._id, { needs: c.needsYou, crew: c.crewNeedsYou });
      else continue;
      changed = true;
    }
    if (changed) await Promise.all([nudgePush(ctx), mirrorThreads(ctx)]);
    return captainRows(ctx);
  },
});

/**
 * Writes the checked asks and drops the rows whose thread no longer waits on you: a listed Captain without needs-you
 * or no longer listed, or a crew thread its Captain's crew read no longer lists as waiting. Says whether anything changed.
 */
async function saveAsks(ctx: MutationCtx, list: Captain[], asks: AskState[], crews: { captainId: string; ids: string[] }[]): Promise<boolean> {
  let changed = false;
  const rows = new Map((await ctx.db.query('askStates').collect()).map((r) => [r.threadId, r]));
  for (const a of asks) {
    const old = rows.get(a.threadId);
    if (!old) await ctx.db.insert('askStates', a);
    else if (!same((({ _id, _creationTime, ...rest }) => rest)(old), a)) await ctx.db.replace(old._id, a);
    else continue;
    changed = true;
  }
  const needing = new Set(list.filter((c) => c.needsYou).map((c) => c.id)), listed = new Set(list.map((c) => c.id));
  const waitingCrew = new Map(crews.map((c) => [c.captainId, new Set(c.ids)]));
  for (const r of rows.values()) {
    const crew = r.captainId ? waitingCrew.get(r.captainId) : undefined;
    const gone = r.captainId ? !listed.has(r.captainId) || (!!crew && !crew.has(r.threadId)) : !needing.has(r.threadId);
    if (!gone) continue;
    await ctx.db.delete(r._id);
    changed = true;
  }
  return changed;
}

/**
 * Marks a Captain's or crew thread's needs-you answered in Kepler, or (`answered` false) says it still needs you. Capy's
 * API can't close an ask, so this is Kepler's word only: it holds for the ask Capy shows now (read here, two Capy calls),
 * and a new ask from that thread shows as Needs you again.
 */
export const answer = capyAction({
  args: { id: v.string(), answered: v.boolean(), captainId: v.optional(v.string()) },
  handler: async (ctx, { id, answered, captainId }, conn): Promise<null> => {
    const [t, page] = await Promise.all([capy<Raw>(conn, `/threads/${id}`), transcript(conn, id, undefined, ASK_PAGE)]);
    const { anchor, text, surfaced } = askNow({ ...(captainId ? { captainId } : {}), ask: t.ask }, page.items);
    const row: AskState = { threadId: id, ...(captainId ? { captainId } : {}), anchor, ...(text !== undefined ? { text } : {}), ...(surfaced ? { surfaced } : {}), state: answered ? 'you' : 'kept', seenAt: Date.parse(t.lastActivityAt) || 0 };
    await ctx.runMutation(internal.capy.markAsk, { row, needsYou: t.needsYou });
    return null;
  },
});

/** Stores your word on one ask, dropping it once Capy no longer asks; a crew thread's Captain counts it out (or back in) at once. */
export const markAsk = internalMutation({
  args: { row: askStateFields, needsYou: v.boolean() },
  handler: async (ctx, { row, needsYou }): Promise<void> => {
    const old = await ctx.db.query('askStates').withIndex('by_thread', (q) => q.eq('threadId', row.threadId)).unique();
    if (old) await ctx.db.delete(old._id);
    if (needsYou) await ctx.db.insert('askStates', row);
    const delta = Number(askOff(old)) - Number(needsYou && askOff(row));
    const cap = row.captainId && delta ? await ctx.db.query('captains').withIndex('by_captain', (q) => q.eq('id', row.captainId!)).unique() : null;
    if (cap) await ctx.db.patch(cap._id, { crewNeedsYou: Math.max(0, cap.crewNeedsYou + delta) });
    await nudgePush(ctx);
    await mirrorThreads(ctx);
  },
});

/** Clears a Captain from Agents (Kepler only; Capy is untouched), or brings it back; `needs` and `crew` are what it was waiting on then. */
export const clear = userMutation({
  args: { id: v.string(), cleared: v.boolean(), needs: v.optional(v.boolean()), crew: v.optional(v.number()) },
  handler: async (ctx, { id, cleared, needs, crew }) => {
    const rows = await ctx.db.query('clearedCaptains').withIndex('by_captain', (q) => q.eq('captainId', id)).collect();
    for (const r of rows) await ctx.db.delete(r._id);
    if (cleared) {
      await ctx.db.insert('clearedCaptains', { captainId: id, at: Date.now(), needs, crew });
      await unpinCaptain(ctx, id);
    }
    await nudgePush(ctx);
    await mirrorThreads(ctx);
    return null;
  },
});

const unpinCaptain = async (ctx: MutationCtx, id: string) => {
  for (const r of await ctx.db.query('pinnedCaptains').withIndex('by_captain', (q) => q.eq('captainId', id)).collect()) await ctx.db.delete(r._id);
};

/** Pins a Captain on top of Agents on every device (Kepler only; Capy is untouched), or unpins it. */
export const pin = userMutation({
  args: { id: v.string(), pinned: v.boolean() },
  handler: async (ctx, { id, pinned }) => {
    await unpinCaptain(ctx, id);
    if (pinned) await ctx.db.insert('pinnedCaptains', { captainId: id, at: Date.now() });
    await mirrorThreads(ctx);
    return null;
  },
});

/** Unused since the Open asks tray went: took one card out of the tray on every device (its ×). Kept so older apps still work. */
export const dismissCard = userMutation({
  args: { id: v.string(), card: v.string() },
  handler: async (ctx, { id, card }) => {
    const rows = await ctx.db.query('dismissedCards').withIndex('by_captain', (q) => q.eq('captainId', id)).collect();
    if (!rows.some((r) => r.card === card)) await ctx.db.insert('dismissedCards', { captainId: id, card, at: Date.now() });
    return null;
  },
});

/** The cards dismissed from a Captain's old tray (dismissCard); unused by the apps now. */
export const dismissedCards = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string[]> => (await ctx.db.query('dismissedCards').withIndex('by_captain', (q) => q.eq('captainId', id)).collect()).map((r) => r.card),
});

/** You read the Captain but Capy wouldn't say more: the stored copy shows it read on every device until Capy says otherwise. */
export const seen = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.query('captains').withIndex('by_captain', (q) => q.eq('id', id)).unique();
    if (!row?.unread) return;
    await ctx.db.patch(row._id, { unread: false });
    await mirrorThreads(ctx);
  },
});

/**
 * You opened the Captain's chat: stores what Capy says about it now (read, its asks and its crew's, each open one marked
 * seen), so every device's counters match at once instead of at the next poll. Only this Captain's rows change.
 */
export const opened = internalMutation({
  args: { captain: captainFields, asks: v.array(askStateFields), crew: v.optional(v.array(v.string())) },
  handler: async (ctx, { captain: c, asks, crew }) => {
    const rows = (await ctx.db.query('askStates').collect()).filter((r) => r.threadId === c.id || r.captainId === c.id);
    const fresh = new Map(asks.map((a) => [a.threadId, a])), keep = new Set(crew ?? []);
    for (const r of rows) {
      const gone = r.captainId ? !!crew && !keep.has(r.threadId) : !c.needsYou;
      if (gone || fresh.has(r.threadId)) await ctx.db.delete(r._id);
    }
    for (const a of fresh.values()) if (a.captainId ? !crew || keep.has(a.threadId) : c.needsYou) await ctx.db.insert('askStates', a);
    const row = await ctx.db.query('captains').withIndex('by_captain', (q) => q.eq('id', c.id)).unique();
    if (row) await ctx.db.replace(row._id, { ...c, unread: false });
    await nudgePush(ctx);
    await mirrorThreads(ctx);
  },
});

type SenderRow = { threadId: string; title: string; color?: string; avatar?: Captain['avatar']; faced?: boolean };

/**
 * Message senders as name and face. Your Captains' faces come from the stored list, so they follow a new avatar;
 * any other sender is read from Capy once and stored: a Captain's own face from /captains, else the thread's title
 * with a coloured initial.
 */
async function senderFaces(ctx: ActionCtx, conn: CapyConn, ids: string[]): Promise<Map<string, AgentFace>> {
  if (!ids.length) return new Map();
  const { threads, captains } = await ctx.runQuery(internal.capy.senderRows, { ids });
  const stored = new Map(threads.map((r) => [r.threadId, r]));
  const mine = new Map(captains.map((c) => [c.id, c]));
  const fresh = await Promise.all(
    ids.filter((t) => !mine.has(t) && !stored.get(t)?.faced).map(async (t): Promise<SenderRow | null> => {
      const cap = await capy<Raw>(conn, `/captains/${t}`).catch(() => null);
      if (cap) {
        const c = captain(cap, capyWebOf(conn));
        return { threadId: t, title: c.name, color: c.color, avatar: c.avatar, faced: true };
      }
      const title = stored.get(t)?.title ?? (await capy<{ title?: string | null }>(conn, `/threads/${t}`).then((r) => r.title || 'Another agent', () => null));
      return title ? { threadId: t, title, faced: true } : null;
    }),
  );
  const found = fresh.filter((f): f is SenderRow => !!f);
  if (found.length) await ctx.runMutation(internal.capy.saveSenders, { rows: found });
  for (const f of found) stored.set(f.threadId, f);
  const out = new Map<string, AgentFace>();
  for (const id of ids) {
    const c = mine.get(id), r = stored.get(id);
    if (c) out.set(id, { name: c.name, color: c.color, avatar: c.avatar });
    else if (r) out.set(id, { name: r.title, color: r.color ?? faceColor(id), ...(r.avatar ? { avatar: r.avatar } : {}) });
  }
  return out;
}

export const senderRows = internalQuery({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => {
    const [threads, captains] = await Promise.all([
      Promise.all(ids.map((t) => ctx.db.query('capyThreads').withIndex('by_thread', (q) => q.eq('threadId', t)).unique())),
      Promise.all(ids.map((t) => ctx.db.query('captains').withIndex('by_captain', (q) => q.eq('id', t)).unique())),
    ]);
    return {
      threads: threads.filter((r) => r !== null).map(({ _id, _creationTime, ...r }) => r),
      captains: captains.filter((r) => r !== null).map((r) => ({ id: r.id, name: r.name, color: r.color, avatar: r.avatar })),
    };
  },
});

export const saveSenders = internalMutation({
  args: { rows: v.array(v.object({ threadId: v.string(), title: v.string(), color: v.optional(v.string()), avatar: v.optional(captainFields.fields.avatar), faced: v.optional(v.boolean()) })) },
  handler: async (ctx, { rows }) => {
    for (const r of rows) {
      const old = await ctx.db.query('capyThreads').withIndex('by_thread', (q) => q.eq('threadId', r.threadId)).unique();
      if (old) await ctx.db.replace(old._id, r);
      else await ctx.db.insert('capyThreads', r);
    }
  },
});

const transcript = (conn: CapyConn, id: string, before?: string, limit?: number) => readTranscript(conn, id, before, limit);

/** How many of your messages and the Captain's replies a view reaches back for, and the most transcript pages one read takes to find them. */
export const HISTORY_WANT = 30;
export const HISTORY_PAGES = 5;

const ULID = /^[0-9A-Z]{26}$/;
/** A row the chat can draw: yours or another agent's message, or the Captain's reply, with text or files. */
const drawable = (m: Item) => (m.source === 'user' || m.source === 'assistant') && (!!cleanCaptainText(m.text ?? '') || !!m.attachments?.some((a) => a.file?.name) || (m.source === 'assistant' && (shipAsks(m.text ?? '').length > 0 || askMarkers(m.text ?? '').length > 0)));
/** Your messages and the Captain's replies, which agent notes never count toward. */
const conversation = (m: Item) => drawable(m) && !(m.source === 'user' && m.sender?.id);
/** A transcript row that put a form in front of you (clarify questions, environment variables, desktop or terminal). */
const formRow = (m: Item) => m.source === 'tool' && !!m.tool && m.tool in FORM_TOOLS;
/** What history keeps of a page: the rows the chat draws, and the form rows (a clarify card turns your next message into answers). */
const kept = (items: Item[]) => items.filter((m) => drawable(m) || formRow(m));

/**
 * Cuts `items` (oldest first) to start at the HISTORY_WANT-th newest conversation message, keeping the clarify card
 * just before it, and says where older history continues: that message's id, or `rest` when nothing was cut.
 */
function trimmed(items: Item[], rest: string | null): { items: Item[]; before: string | null } {
  let n = 0, at = -1;
  for (let i = items.length - 1; i >= 0; i--) if (conversation(items[i]!) && ++n === HISTORY_WANT) (at = i);
  if (at <= 0 || !ULID.test(items[at]!.id)) return { items, before: rest };
  const from = items[at - 1]!.source === 'tool' ? at - 1 : at;
  return { items: items.slice(from), before: items[at]!.id };
}

/**
 * Reads back from `before` until HISTORY_WANT conversation messages show or HISTORY_PAGES pages are read. `cached`
 * (a Captain's stored history) ends the walk once a page reaches back to it, so a view only rereads what's new.
 */
async function walk(conn: CapyConn, id: string, first: Page, cached: { top: string; bottom: string | null; items: Item[] } | null): Promise<{ items: Item[]; before: string | null; pages: number; joined: boolean }> {
  let items = first.items, cursor = first.beforeCursor ?? null, pages = 0, joined = false;
  const count = () => items.filter(conversation).length;
  while (cursor && count() < HISTORY_WANT) {
    if (cached && cursor <= cached.top) {
      const have = new Set(items.map((m) => m.id));
      items = [...cached.items.filter((m) => !have.has(m.id)), ...items];
      cursor = cached.bottom;
      joined = true;
      cached = null;
      continue;
    }
    if (pages + 1 >= HISTORY_PAGES) break;
    const page = await transcript(conn, id, cursor);
    pages++;
    items = [...page.items, ...items];
    cursor = page.beforeCursor ?? null;
  }
  return { items, before: cursor, pages, joined };
}

/** A Captain's stored history, as `walk` takes it. */
export const history = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.query('captainHistory').withIndex('by_captain', (q) => q.eq('captainId', id)).unique();
    return row ? { top: row.top, bottom: row.bottom, items: row.items as Item[] } : null;
  },
});

export const saveHistory = internalMutation({
  args: { id: v.string(), top: v.string(), bottom: v.union(v.string(), v.null()), items: v.array(v.any()) },
  handler: async (ctx, { id, ...rest }) => {
    const row = await ctx.db.query('captainHistory').withIndex('by_captain', (q) => q.eq('captainId', id)).unique();
    if (row) await ctx.db.replace(row._id, { captainId: id, ...rest });
    else await ctx.db.insert('captainHistory', { captainId: id, ...rest });
  },
});

/** Stored history stays under Convex's 1 MB document limit with room to spare; a Captain whose recent messages are bigger is reread instead. */
const HISTORY_BYTES = 600_000;

const ownMessage = (m: Item) => m.source === 'user' && !m.sender?.id;

/** A Captain message's files as its card pictures match them: each one's id and name, and the drive file it is a copy of when the Captain delivered it by reference. */
const messageFiles = (m: Item): MessageFile[] => {
  const refs = m.references ?? [];
  const attached = (m.attachments ?? []).flatMap((a): MessageFile[] => {
    const fileId = a.file?.fileId, ref = refs.find((r) => r.fileId && r.fileId === fileId);
    return fileId ? [{ fileId, ...(a.file?.name ? { name: a.file.name } : {}), ...(ref?.location ? { location: ref.location } : {}), ...(ref?.path ? { path: ref.path } : {}) }] : [];
  });
  const only = refs.flatMap((r): MessageFile[] => (r.fileId && !attached.some((f) => f.fileId === r.fileId) ? [{ fileId: r.fileId, ...(r.location ? { location: r.location } : {}), ...(r.path ? { path: r.path, name: r.path.split('/').pop() } : {}) }] : []));
  return [...attached, ...only];
};

/**
 * The chat's messages from transcript rows (oldest first), senders named, clarify answers read as questions and answers,
 * and the open form where it was asked: the newest form row, with nothing of yours after it, while `ask` (the
 * Captain's current one, only while it needs you) is a real ask of its kind. Answered and cleared form rows show nothing,
 * as in Capy.
 */
async function chatMessages(ctx: ActionCtx, conn: CapyConn, items: Item[], captainName: string, ask: CapyAsk | null = null): Promise<CaptainMessage[]> {
  const faces = await senderFaces(ctx, conn, [...new Set(items.flatMap((m) => (m.source === 'user' && m.sender?.id ? [m.sender.id] : [])))]);
  return items.flatMap((m, i): CaptainMessage[] => {
    if (formRow(m)) {
      const after = items.slice(i + 1);
      const form = ask?.kind === FORM_TOOLS[m.tool!] && !after.some((x) => ownMessage(x) || formRow(x)) ? capyForm(ask, m.tool) : null;
      return form ? [{ id: m.id, mine: false, text: '', at: Date.parse(m.createdAt) || 0, form }] : [];
    }
    const text = cleanCaptainText(m.text ?? '');
    const cards = m.source === 'assistant' ? decisionCards(m.text ?? '', items.slice(i + 1).filter(ownMessage).map((x) => x.text ?? '')) : { ships: [], asks: [] };
    const ships = cards.ships, asks = cards.asks.map((a) => linkAskImages(a, messageFiles(m)));
    const closes = m.source === 'assistant' ? closeMarkers(m.text ?? '').closes : [];
    const pictured = new Set(asks.flatMap((a) => askPictures(a).flatMap((p) => (p.fileId ? [p.fileId] : []))));
    const drive = messageFiles(m);
    const files = (m.attachments ?? []).flatMap((a) => {
      if (!a.file?.name || pictured.has(a.file.fileId ?? '')) return [];
      const ref = drive.find((f) => f.fileId === a.file?.fileId), from = a.file.sourcePath ? driveRef(a.file.sourcePath) : null;
      const where = ref?.location && ref.path ? { location: ref.location, path: ref.path } : from ?? {};
      const title = (a.title || m.references?.find((r) => r.fileId && r.fileId === a.file?.fileId)?.title)?.trim();
      return [{ name: a.file.name, mediaType: a.file.mediaType ?? '', ...(a.file.fileId ? { fileId: a.file.fileId } : {}), ...where, ...(title ? { title } : {}) }];
    });
    if ((!text && !files.length && !ships.length && !asks.length && !closes.length) || (m.source !== 'user' && m.source !== 'assistant')) return [];
    const base = { id: m.id, text, at: Date.parse(m.createdAt) || 0, ...(files.length ? { files } : {}) };
    if (m.source === 'assistant') return [{ ...base, mine: false, ...(ships.length ? { ships } : {}), ...(asks.length ? { asks } : {}), ...(closes.length ? { closes } : {}) }];
    if (m.sender?.id) {
      const sender = faces.get(m.sender.id) ?? { name: 'Another agent', color: faceColor(m.sender.id) };
      return [{ ...base, mine: false, from: `${sender.name} → ${captainName}`, sender, senderId: m.sender.id }];
    }
    const since = items.slice(0, i).reverse();
    const lastOwn = since.findIndex((x) => x.source === 'user' && !x.sender?.id);
    const asked = (lastOwn < 0 ? since : since.slice(0, lastOwn)).some((x) => x.tool === 'clarify_questions');
    const qa = asked ? answerPairs(text) : [];
    const own = { ...base, mine: true, ...(m.clientKey ? { key: m.clientKey } : {}) };
    return [qa.length ? { ...own, qa } : own];
  });
}

/** How long a view waits for a message you just sent to show in the transcript, and how often it looks meanwhile. */
export const LANDING_WAIT = 45_000;
export const LANDING_POLL = 1_500;

/** Whether the transcript lists a sent message: the one sent under its clientKey, or one of yours with its text that wasn't there when you sent it. */
const landed = (page: Page, sent: Pick<PendingCaptainSend, 'text' | 'before'> & { key?: string }) =>
  page.items.some((m) => m.source === 'user' && !m.sender?.id && ((!!sent.key && m.clientKey === sent.key) || (!sent.before.includes(m.id) && cleanCaptainText(m.text ?? '') === cleanCaptainText(sent.text))));

/**
 * The Captain as the apps show it, back to your last HISTORY_WANT messages and replies however many tool calls and
 * agent notes came between. A busy Captain's older pages are stored (captainHistory), so a reread takes the newest
 * page and only pages back again once that no longer reaches the stored part. With `landing` (a message you just
 * sent), it first waits on the server, rereading the transcript every LANDING_POLL for up to LANDING_WAIT, until the
 * message shows, so the app makes one call instead of polling.
 */
export const view = capyAction({
  args: { id: v.string(), landing: v.optional(v.object({ text: v.string(), before: v.array(v.string()), key: v.optional(v.string()) })) },
  handler: async (ctx, { id, landing }, conn): Promise<CaptainView> => {
    let first = transcript(conn, id);
    if (landing) {
      for (const until = Date.now() + LANDING_WAIT; !landed(await first, landing) && Date.now() < until; ) {
        await new Promise((r) => setTimeout(r, LANDING_POLL));
        first = transcript(conn, id);
      }
    }
    const [raw, digest, page, all] = await Promise.all([
      capy<Raw>(conn, `/captains/${id}`).catch((e: unknown) => (notFound(e) ? capy<Raw>(conn, `/threads/${id}`) : Promise.reject(e))),
      capy<{ markdown?: string }>(conn, `/captains/${id}/digest`).catch(() => ({ markdown: '' })),
      first,
      crewOf(conn, id).catch((): CrewThread[] => []),
    ]);
    const short = !!page.beforeCursor && page.items.filter(conversation).length < HISTORY_WANT;
    const cached = short ? await ctx.runQuery(internal.capy.history, { id }) : null;
    const found = await walk(conn, id, page, cached);
    const { items, before } = trimmed(found.items, found.before);
    const top = page.items.map((m) => m.id).filter((x) => ULID.test(x)).sort().pop() ?? page.beforeCursor;
    if (found.pages && top) {
      const keep = kept(items);
      if (JSON.stringify(keep).length < HISTORY_BYTES) await ctx.runMutation(internal.capy.saveHistory, { id, top, bottom: before, items: keep });
    }
    const [askList, dismissed] = await Promise.all([ctx.runQuery(internal.capy.askRows, {}), ctx.runQuery(internal.capy.dismissedCards, { id })]);
    const asks = new Map(askList.map((r) => [r.threadId, r]));
    const crew = all.filter((t) => crewWaitsOnYou(t) && !askAnswered(asks.get(t.id)));
    const answered = raw.needsYou ? answeredOf(asks.get(id)) : {};
    const ask = raw.needsYou && !answered.answered ? raw.ask ?? null : null;
    const messages = await checkPulls(ctx, await chatMessages(ctx, conn, items, raw.name || raw.title || 'Captain', ask));
    const newest = [...messages].reverse().find((m) => !m.mine && !m.from && !m.form);
    const form = messages.some((m) => m.form) || newest?.ships?.length || newest?.asks?.length ? null : capyForm(ask);
    const asked = form && [...items].reverse().find((m) => m.source === 'assistant');
    const broken = asked ? brokenMarkers(asked.text ?? '') : [];
    for (const why of broken) console.warn(`Kepler: ${raw.name || id} needs you, but its message ${asked!.id} has a marker Kepler can't read, so the reply box shows instead of a card. ${why}`);
    if (asked && !broken.length) {
      const open = messages.reduce((n, m) => n + (m.ships ?? []).filter((s) => s.state === 'open').length + (m.asks ?? []).filter((a) => a.state === 'open').length, 0);
      console.info(`Kepler: ${raw.name || id} (${id}) needs you, and its newest message ${asked.id} carries no card, so the reply box shows under it; ${open} open ${open === 1 ? 'card' : 'cards'} above.`);
    }
    return {
      captain: { ...captain(raw, capyWebOf(conn)), crewNeedsYou: crew.filter((t) => !asks.get(t.id)?.acked).length, ...answered },
      needs: needsYouLines(digest.markdown ?? ''),
      crew: crew.map((t): CaptainView['crew'][number] => {
        const form = liveForm(t);
        return { id: t.id, title: t.title || 'Untitled thread', ...(form ? { form } : {}) };
      }),
      ask: form,
      waitingOn: all.filter(crewInFlight).map((t) => ({ id: t.id, title: t.title || 'Untitled thread' })),
      messages,
      before,
      dismissed,
    };
  },
});

/** Earlier messages, when you scroll to the top of a Captain's chat: another HISTORY_WANT back from `before` (a view's or the last call's). */
export const earlier = capyAction({
  args: { id: v.string(), before: v.string() },
  handler: async (ctx, { id, before }, conn): Promise<CaptainEarlier> => {
    if (!ULID.test(before)) throw new ConvexError('That isn’t a place in the Captain’s history');
    const [raw, page] = await Promise.all([capy<Raw>(conn, `/captains/${id}`), transcript(conn, id, before)]);
    const found = await walk(conn, id, page, null);
    const { items, before: next } = trimmed(found.items, found.before);
    return { messages: await checkPulls(ctx, await chatMessages(ctx, conn, items, raw.name || raw.title || 'Captain')), before: next };
  },
});

/**
 * Reserves one attachment in Capy (POST /files): the app PUTs the bytes straight to the returned URL, so files
 * never pass through Convex, and the send then carries the fileId.
 */
export const upload = capyAction({
  args: { name: v.string(), mediaType: v.string(), sizeBytes: v.number() },
  handler: async (_ctx, a, conn): Promise<CaptainUploadTarget> => capyAdapter.upload!(conn, { name: a.name, mimeType: a.mediaType, bytes: a.sizeBytes }),
});

/** A short-lived link to one file on a Captain's message (Capy's presigned GET), for the lightbox. */
export const fileUrl = capyAction({
  args: { id: v.string(), fileId: v.string() },
  handler: async (_ctx, { id, fileId }, conn): Promise<{ url: string; expiresAt: string }> => capyAdapter.mediaUrl!(conn, id, fileId),
});

/** Capy's projects by id and name, so a project drive link (project-…) opens on that project's Drive page; asked only when you open one. */
export const projects = capyAction({
  args: {},
  handler: async (_ctx, _args, conn): Promise<{ id: string; name: string }[]> => (await capy<{ items: { id: string; name: string }[] }>(conn, '/projects')).items.map((p) => ({ id: p.id, name: p.name })),
});

/**
 * Which Capy issue or thread a code in agent text (ENG-7302, OPS-4) is, for capyLinks: GET /issues/{code}, else the
 * thread's jam id from GET /threads/{code}. Null when Capy knows neither; asked only when you open the link.
 */
export const resolveCode = capyAction({
  args: { code: v.string() },
  handler: async (_ctx, { code }, conn): Promise<{ issue: string } | { thread: string } | null> => {
    if (!/^[A-Z][A-Z0-9]{1,9}-\d+$/.test(code)) return null;
    const unknown = (e: unknown) => {
      if (e instanceof ConvexError && /^Capy (400|403|404)\b/.test(String(e.data))) return null;
      throw e;
    };
    const issue = await capy<{ code?: string }>(conn, `/issues/${code}`).catch(unknown);
    if (issue?.code) return { issue: issue.code };
    const thread = await capy<{ id?: string }>(conn, `/threads/${code}`).catch(unknown);
    return thread?.id ? { thread: thread.id } : null;
  },
});

/** Sends your message, with any files already uploaded; a working Captain reads it at its next step instead of being cut off. */
export const send = capyAction({
  args: { id: v.string(), text: v.string(), clientKey: v.string(), files: v.optional(v.array(v.object({ fileId: v.string(), name: v.string() }))), model: v.optional(modelChoice) },
  handler: async (_ctx, { id, text, clientKey, files = [], model }, conn): Promise<null> => {
    await capyAdapter.send(conn, id, { text, clientKey, files, ...(model ? { model } : {}) });
    return null;
  },
});

/**
 * You opened the Captain's chat. Marks it read in Capy, as opening it there would: Capy's read takes the event you've
 * read up to (`eventId`, a 26-character id); transcript rows carry one too, except tool rows (`toolu_…`), and those ids
 * sort by time, so the newest is used. Then rereads the Captain and its crew and stores them (capy:opened): an ask
 * answered elsewhere drops off at once, and the asks still open are marked seen, so they leave the counters but stay
 * in the chat until answered.
 */
export const read = capyAction({
  args: { id: v.string() },
  handler: async (ctx, { id }, conn): Promise<null> => {
    const [{ items }, raw, crew] = await Promise.all([transcript(conn, id, undefined, 60), capy<Raw | null>(conn, `/captains/${id}`).catch(() => null), crewOf(conn, id).catch(() => null)]);
    const eventId = items.map((m) => m.id).filter((x) => /^[0-9A-Z]{26}$/.test(x)).sort().pop();
    if (eventId) await capyAdapter.markRead!(conn, id, eventId);
    if (!raw?.id) {
      await ctx.runMutation(internal.capy.seen, { id });
      return null;
    }
    const listed = await withAsks(ctx, conn, [raw], crew ? new Map([[id, crew]]) : new Map(), id);
    await ctx.runMutation(internal.capy.opened, { captain: listed.list[0]!, asks: listed.asks, ...(crew ? { crew: listed.crews[0]!.ids } : {}) });
    return null;
  },
});
