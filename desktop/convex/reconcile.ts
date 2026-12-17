// The In flight check: every ten minutes it reads from Capy where each issue In flight lists really stands (its pull
// requests and its threads, not the state an agent last wrote), keeps that for both apps (issueTruth, joined into
// capy:issues, capy:crewIssues and agents:workItems), and closes an issue whose work has visibly finished, with a
// comment saying why. It is a backstop for an agent that forgot, so it is conservative (decide), rate-limited, logs
// every decision (reconcileLog), and runs dry unless KEPLER_RECONCILE is "on".
import { v } from 'convex/values';
import { internal } from './_generated/api';
import { internalAction, internalMutation, internalQuery } from './_generated/server';
import { capyConn, capyRequest } from './adapters/capy';
import { crewIssuesOf, myIssues, readCrews, type RawIssue } from './capy';
import { prState } from '../src/shared/inFlight';
import type { CrewThread } from '../src/shared/captains';

declare const process: { env: Record<string, string | undefined> };

/** What the check does: `on` closes finished issues, `dry` logs what it would close, `off` only reads for the panel. */
export type Mode = 'off' | 'dry' | 'on';

/** The mode from the KEPLER_RECONCILE env: `on` or `off`; unset or anything else is a dry run. */
export const reconcileMode = (): Mode => {
  const m = (process.env.KEPLER_RECONCILE ?? '').trim().toLowerCase();
  return m === 'on' || m === 'off' ? m : 'dry';
};

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** The most issues one run reads (GET /issues/{code}), the least recently read first. */
export const TRUTH_READS = 40;
/** The most threads outside your Captains' crews one run reads (GET /threads/{id}). */
export const THREAD_READS = 20;
/** How long an issue whose work has landed goes before it's read again (a pull request reopened, a new one linked). */
const LANDED_EVERY = 6 * HOUR;
/** How long an issue must have gone unchanged before the check closes it, so an agent or the Captain gets there first. */
export const GRACE = 6 * HOUR;
/** The most issues the check closes in one run, and in any 24 hours. */
export const PER_RUN = 3;
export const PER_DAY = 20;
/** How long the log is kept. */
const LOG_KEPT = 30 * DAY;

type Detail = RawIssue & { closedAt?: string | null; pullRequests?: { repoFullName: string; number: number; state: string }[]; threads?: { id: string }[] };

/** A thread on an issue as the check needs it. */
export interface ThreadNow { id: string; status: string; archived: boolean; needsYou: boolean; queued: boolean }

/** Whether a thread has delivered: archived, or idle or failed and not asking anyone anything. */
export const atRest = (t: ThreadNow): boolean => t.archived || ((t.status === 'idle' || t.status === 'failed') && !t.queued && !t.needsYou);

/** An open issue as the check weighs it: `threads` is null when one of them couldn't be read. */
export interface Candidate { code: string; state: string; at: number; prs: { repo: string; number: number; state: string }[]; threads: ThreadNow[] | null; openSubIssues: number }

/** Close it (to the default closed state, or a canceled one) with the reason its comment gives, or leave it and why. */
export type Decision = { close: false; why: string } | { close: true; to: 'done' | 'canceled'; reason: string };

/** The check's own past on an issue: when it last logged a decision about it, and whether it ever closed it. */
export interface History { lastAt?: number; closedBefore: boolean }

const threadNow = (t: Pick<CrewThread, 'id' | 'status' | 'archived' | 'needsYou' | 'queuedAt'>): ThreadNow => ({ id: t.id, status: t.status, archived: t.archived || t.status === 'archived', needsYou: !!t.needsYou, queued: !!t.queuedAt });

const prList = (prs: readonly { repo: string; number: number }[]) => prs.map((p) => `${p.repo}#${p.number}`).join(', ');

/**
 * Whether the check closes an open issue. It never touches one that is Needs you, has a pull request still open, has a
 * thread working, waiting on a wake, queued or asking, has open sub-issues, changed within GRACE, was looked at in the
 * last day, or was reopened after the check closed it before; nor one whose threads couldn't all be read. Otherwise it
 * closes one whose pull requests merged (Done), or whose threads are all archived (Done, or Canceled when its pull
 * requests all closed unmerged). Anything else stays: nothing in Capy says it's finished.
 */
export function decide(c: Candidate, now: number, h: History): Decision {
  if (c.state.trim().toLowerCase() === 'needs you') return { close: false, why: 'it is Needs you, which waits on you' };
  if (prState(c.prs) === 'open') return { close: false, why: 'a pull request on it is still open' };
  if (!c.threads) return { close: false, why: 'not every thread on it could be read' };
  const busy = c.threads.find((t) => !t.archived && (t.status === 'working' || t.status === 'waiting' || t.queued));
  if (busy) return { close: false, why: `a thread on it is ${busy.queued ? 'queued' : busy.status}` };
  if (c.threads.some((t) => !t.archived && t.needsYou)) return { close: false, why: 'a thread on it is waiting on an answer' };
  if (c.openSubIssues > 0) return { close: false, why: 'it has open sub-issues' };
  if (now - c.at < GRACE) return { close: false, why: 'it changed in the last 6 hours' };
  if (h.closedBefore) return { close: false, why: 'it was reopened after this check closed it, so people decide' };
  if (h.lastAt !== undefined && now - h.lastAt < DAY) return { close: false, why: 'the check already decided on it today' };
  const merged = c.prs.filter((p) => p.state === 'merged');
  if (merged.length) return { close: true, to: 'done', reason: `${prList(merged)} merged` };
  const archived = c.threads.length > 0 && c.threads.every((t) => t.archived);
  if (archived && c.prs.length) return { close: true, to: 'canceled', reason: `${prList(c.prs)} closed without merging and every thread on it is archived` };
  if (archived) return { close: true, to: 'done', reason: 'every thread on it is archived' };
  return { close: false, why: 'nothing in Capy says it is finished' };
}

/** The comment the check leaves on an issue it closes. Capy credits it to the key's own user, so it says it's automatic. */
export const closeComment = (reason: string, state: string): string =>
  `Closed as ${state} by Kepler's automatic In flight check: ${reason}, and no thread on it is working, waiting or asking. Reopen it if work remains.`;

const prValidator = v.union(v.literal('open'), v.literal('merged'), v.literal('closed'));
const truthFields = v.object({ id: v.string(), code: v.string(), pr: v.optional(prValidator), prs: v.array(v.object({ repo: v.string(), number: v.number(), state: v.string() })), threads: v.array(v.string()), ended: v.optional(v.boolean()), rest: v.optional(v.boolean()), at: v.number(), readAt: v.number() });
const logFields = v.object({ at: v.number(), issueId: v.string(), code: v.string(), from: v.string(), to: v.string(), reason: v.string(), mode: v.union(v.literal('dry'), v.literal('on')), outcome: v.string() });

/** The issues the check has read, with when, so a run reads the ones most due first. */
export const truthRows = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query('issueTruth').collect()).map(({ id, at, pr, ended, readAt }) => ({ id, at, readAt, ...(pr ? { pr } : {}), ...(ended ? { ended } : {}) })),
});

/** Stores what a run read, writing only what changed; with `keep` (every issue In flight lists), drops the rest. */
export const saveTruth = internalMutation({
  args: { rows: v.array(truthFields), keep: v.optional(v.array(v.string())) },
  handler: async (ctx, { rows, keep }): Promise<number> => {
    const old = new Map((await ctx.db.query('issueTruth').collect()).map((r) => [r.id, r]));
    let changed = 0;
    for (const r of rows) {
      const o = old.get(r.id);
      if (!o) await ctx.db.insert('issueTruth', r);
      else if (o.pr !== r.pr || !!o.ended !== !!r.ended || !!o.rest !== !!r.rest || o.at !== r.at || o.code !== r.code || JSON.stringify(o.prs) !== JSON.stringify(r.prs) || o.threads.join() !== r.threads.join()) await ctx.db.replace(o._id, r);
      else {
        await ctx.db.patch(o._id, { readAt: r.readAt });
        continue;
      }
      changed++;
    }
    if (keep) {
      const kept = new Set(keep);
      for (const o of old.values()) if (!kept.has(o.id)) await ctx.db.delete(o._id);
    }
    return changed;
  },
});

/** The check's past on these issues (History), how many it closed in the last day, and the organization's issue states. */
export const context = internalQuery({
  args: { ids: v.array(v.string()), now: v.number() },
  handler: async (ctx, { ids, now }) => {
    const history: Record<string, History> = {};
    for (const id of ids) {
      const rows = await ctx.db.query('reconcileLog').withIndex('by_issue', (q) => q.eq('issueId', id)).collect();
      if (rows.length) history[id] = { lastAt: Math.max(...rows.map((r) => r.at)), closedBefore: rows.some((r) => r.mode === 'on' && r.outcome.startsWith('closed')) };
    }
    const today = await ctx.db.query('reconcileLog').withIndex('by_at', (q) => q.gt('at', now - DAY)).collect();
    return { history, closedToday: today.filter((r) => r.mode === 'on' && r.outcome.startsWith('closed')).length, states: (await ctx.db.query('capyIssueMeta').first())?.states ?? [] };
  },
});

/** Adds the check's decisions to the log and drops entries older than LOG_KEPT. */
export const record = internalMutation({
  args: { rows: v.array(logFields) },
  handler: async (ctx, { rows }): Promise<void> => {
    for (const r of rows) await ctx.db.insert('reconcileLog', r);
    for (const r of await ctx.db.query('reconcileLog').withIndex('by_at', (q) => q.lt('at', Date.now() - LOG_KEPT)).collect()) await ctx.db.delete(r._id);
  },
});

/** The newest decisions, for reading the log: npx convex run reconcile:log. */
export const log = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit = 50 }) => (await ctx.db.query('reconcileLog').withIndex('by_at').order('desc').take(limit)).map(({ _id, _creationTime, ...r }) => ({ ...r, when: new Date(r.at).toISOString() })),
});

type State = { id: string; name: string; type: 'open' | 'closed'; isDefault: boolean };

/**
 * One run, from the cron: reads your Captains and their crews, the open issues In flight lists (yours, and your Captains'
 * and their crews'), then each issue most due a read for its pull requests and threads (TRUTH_READS: one not read at
 * this version, one whose work hasn't landed, a landed one every LANDED_EVERY, and a landed one not decided on today, so
 * every decision rests on a fresh read), and the threads on them outside every crew (THREAD_READS). Stores that for the panel, then decides on each issue it read (decide) and,
 * when on, closes up to PER_RUN of them (PER_DAY in a day) with a comment, or in a dry run logs what it would close.
 */
export const check = internalAction({
  args: {},
  handler: async (ctx): Promise<{ mode: Mode; read: number; decided: string[] } | null> => {
    const mode = reconcileMode();
    const conn = await capyConn(ctx);
    if (!conn.secret) return null;
    const now = Date.now();
    const { captains, crews } = await readCrews(conn);
    const [mine, crewWork] = await Promise.all([myIssues(conn), crewIssuesOf(conn, crews, [], 0)]);
    const listed = new Map<string, { id: string; code: string; at: number }>();
    for (const i of [...(mine?.issues ?? []), ...(crewWork?.issues ?? [])]) listed.set(i.id, { id: i.id, code: i.code, at: i.at });
    const stored = new Map((await ctx.runQuery(internal.reconcile.truthRows, {})).map((t) => [t.id, t]));
    const { history, closedToday, states: storedStates } = await ctx.runQuery(internal.reconcile.context, { ids: [...listed.keys()], now });
    const undecided = (id: string) => mode !== 'off' && !history[id]?.closedBefore && now - (history[id]?.lastAt ?? 0) >= DAY;
    const due = [...listed.values()]
      .filter((i) => {
        const t = stored.get(i.id), finished = t?.pr === 'merged' || t?.pr === 'closed';
        return !t || t.at !== i.at || !finished || now - t.readAt > LANDED_EVERY || undecided(i.id);
      })
      .sort((a, b) => (stored.get(a.id)?.readAt ?? 0) - (stored.get(b.id)?.readAt ?? 0))
      .slice(0, TRUTH_READS);
    const details = (await Promise.all(due.map((i) => capyRequest<Detail>(conn, `/issues/${encodeURIComponent(i.code)}`).catch((e: unknown) => (console.warn(`Kepler check: ${i.code}: ${e instanceof Error ? e.message : String(e)}`), null))))).filter((d): d is Detail => d !== null);
    const captainIds = new Set(captains.map((c) => c.id));
    const threadsOf = (d: Detail) => [...new Set([...d.assignees.filter((a) => a.kind === 'thread').map((a) => a.id), ...(d.threads ?? []).map((t) => t.id)])].filter((id) => !captainIds.has(id));
    const known = new Map<string, ThreadNow>();
    for (const crew of crews.values()) for (const t of crew) known.set(t.id, threadNow(t));
    const unknown = [...new Set(details.flatMap(threadsOf))].filter((id) => !known.has(id)).slice(0, THREAD_READS);
    for (const t of await Promise.all(unknown.map((id) => capyRequest<CrewThread>(conn, `/threads/${encodeURIComponent(id)}`).catch(() => null)))) if (t) known.set(t.id, threadNow(t));
    const rows = details.map((d) => {
      const threads = threadsOf(d), seen = threads.map((id) => known.get(id));
      const prs = (d.pullRequests ?? []).map((p) => ({ repo: p.repoFullName, number: p.number, state: p.state }));
      const pr = prState(prs);
      const all = threads.length > 0 && seen.every((t) => t);
      return { id: d.id, code: d.code, ...(pr ? { pr } : {}), prs, threads, ...(all && seen.every((t) => t!.archived) ? { ended: true } : {}), ...(all && seen.every((t) => atRest(t!)) ? { rest: true } : {}), at: Date.parse(d.updatedAt) || 0, readAt: now };
    });
    await ctx.runMutation(internal.reconcile.saveTruth, { rows, ...(mine && crewWork ? { keep: [...listed.keys()] } : {}) });
    if (mode === 'off') return { mode, read: details.length, decided: [] };

    const open = details.filter((d) => d.state.type !== 'closed');
    let states: State[] = storedStates;
    if (!states.length) states = await capyRequest<{ items: State[] }>(conn, '/issue-states').then((r) => r.items, () => []);
    const done = states.find((s) => s.type === 'closed' && s.isDefault) ?? states.find((s) => s.type === 'closed');
    const canceled = states.find((s) => s.type === 'closed' && /cancel/i.test(s.name)) ?? done;
    const logs: { at: number; issueId: string; code: string; from: string; to: string; reason: string; mode: 'dry' | 'on'; outcome: string }[] = [];
    let budget = mode === 'on' ? Math.max(0, Math.min(PER_RUN, PER_DAY - closedToday)) : PER_DAY;
    for (const d of open) {
      if (!budget) break;
      const threads = threadsOf(d).map((id) => known.get(id));
      const decision = decide({ code: d.code, state: d.state.name, at: Date.parse(d.updatedAt) || 0, prs: (d.pullRequests ?? []).map((p) => ({ repo: p.repoFullName, number: p.number, state: p.state })), threads: threads.every((t) => t) ? (threads as ThreadNow[]) : null, openSubIssues: Math.max(0, (d.subIssueCount ?? 0) - (d.closedSubIssueCount ?? 0)) }, now, history[d.id] ?? { closedBefore: false });
      if (!decision.close) continue;
      const to = decision.to === 'canceled' ? canceled : done;
      const entry = { at: now, issueId: d.id, code: d.code, from: d.state.name, to: to?.name ?? '?', reason: decision.reason, mode: mode === 'on' ? ('on' as const) : ('dry' as const), outcome: 'would close' };
      budget--;
      if (mode === 'on') {
        if (!to) entry.outcome = 'failed: no closed state';
        else {
          try {
            await capyRequest(conn, `/issues/${encodeURIComponent(d.code)}`, { method: 'PATCH', body: JSON.stringify({ stateId: to.id }) });
            entry.outcome = await capyRequest(conn, `/issues/${encodeURIComponent(d.code)}/comments`, { method: 'POST', body: JSON.stringify({ body: closeComment(decision.reason, to.name) }) }).then(() => 'closed', (e: unknown) => `closed; comment failed: ${e instanceof Error ? e.message : String(e)}`);
          } catch (e) {
            entry.outcome = `failed: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
      }
      console.log(`Kepler check (${entry.mode}): ${entry.code} ${entry.from} -> ${entry.to}: ${entry.reason}: ${entry.outcome}`);
      logs.push(entry);
    }
    if (logs.length) await ctx.runMutation(internal.reconcile.record, { rows: logs });
    return { mode, read: details.length, decided: logs.map((l) => `${l.code} ${l.outcome}`) };
  },
});
