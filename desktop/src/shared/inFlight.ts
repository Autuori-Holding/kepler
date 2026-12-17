// In flight: what your agents are working on now, for the side panel. A Captain's crew thread is in flight while
// Capy says it's working, queued to start, or waiting on its own wake (a wait, a background command, CI, its subagents)
// for up to WAIT_SHOWN after it parked, labelled with what it waits on (waitReason); an agent chat while its turn runs or your message
// is on its way. A row's summary is the brief: the Captain's first message to the thread, or what you last asked the agent.
// A Captain's group also holds its crew's work as the Captain's own items: the open Capy issues assigned to the Captain
// or to any of its crew threads, and the sub-issues of its issues assigned to threads outside every crew (CrewIssue),
// while they're active (crewActive), and its live threads, crew or outside, that no such issue covers.
// Your own tasks sit on top under your name: the Capy issues assigned to you that you're working on (In progress) or
// that wait on you (Needs you, Waiting), with their whole description for hovering. In flight never changes a task's
// status: every row, an issue's too, only clears (Clear, C), which hides it until it moves on.
// The Mac app, the phone app and Convex share this file.
import { chatTail, lastSent, LIVE_LIMIT, type Chat } from './agents';
import { canvasChatUrl, chatRefOf } from './canvasLink';
import { captainUrl, cleanCaptainText, type Captain, type CaptainMessage } from './captains';
import { capyIssueUrl } from './capyLinks';
import { plainText } from './markdown';
import { SLIDE_MS } from './motion';
import type { Status } from './types';
import { CANVAS, CANVAS_NAME, type CanvasId } from './canvasAgent';
import { t } from './i18n';

export type FlightStatus = 'working' | 'waiting';

/**
 * A crew thread in flight as the backend stores it: its Captain, Capy title and status, and its brief in one line once
 * read. A `waiting` thread is `queued` to start, or rests on its own wake, with what it waits on (`reason`) once read.
 */
export interface FlightThread { id: string; captainId: string; title: string; status: FlightStatus; at: number; summary?: string; reason?: string; queued?: boolean }

/**
 * How long a crew thread resting on its own wake stays in In flight after it parked (its last activity). Capy's API
 * doesn't say when a wait wakes, so a thread parked on a timer days out leaves after this and comes back when it wakes.
 */
export const WAIT_SHOWN = 24 * 3_600_000;

/** Whether In flight lists a crew thread now: working, queued to start, or resting on its own wake for at most WAIT_SHOWN. */
export const threadShown = (t: Pick<FlightThread, 'status' | 'at' | 'queued'>, now: number): boolean => t.status === 'working' || !!t.queued || now - t.at <= WAIT_SHOWN;

/** What a crew thread queued to start waits on. */
export const QUEUED = 'Queued to start';

/** A Capy transcript row, as much as waitReason reads. */
export interface WaitRow { source: string; tool?: string; text?: string; createdAt: string }

/** How long before a thread's newest row its wait call may come and still be the one it rests on. */
const WAIT_TAIL = 10 * 60_000;

/** A thread's rows since the last message to it, oldest first: the turn it rested at the end of, as far as Capy shows. */
function lastTurn(rows: readonly WaitRow[]): WaitRow[] {
  const sorted = [...rows].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const from = sorted.map((r) => r.source).lastIndexOf('user');
  return sorted.slice(from + 1);
}

/**
 * The description of the wait a resting thread registered (Capy lists a `wait` call as a tool row whose text is its
 * description, "Waiting for the debug render to finish"): its newest, when no message came after it and it's within
 * WAIT_TAIL of the thread's newest row, so a wait an earlier wake already finished isn't taken for this one. Else null.
 */
export function waitCall(rows: readonly WaitRow[]): string | null {
  const turn = lastTurn(rows).reverse();
  const call = turn.find((r) => r.source === 'tool' && r.tool === 'wait');
  const text = call?.text?.trim().replace(/\.$/, '');
  return call && text && Date.parse(turn[0]!.createdAt) - Date.parse(call.createdAt) <= WAIT_TAIL ? text : null;
}

/**
 * What a crew thread resting on its own wake waits on, for its row: its wait's description (waitCall); else its
 * subagents still running (`subagents`, read only then); else CI or a review its last words before resting name (a
 * thread that waits on its pull request's checks just ends its turn); else plain Waiting.
 */
export function waitReason(rows: readonly WaitRow[], subagents = 0): string {
  const call = waitCall(rows);
  if (call) return call;
  if (subagents) return subagents === 1 ? 'Waiting on a subagent' : `Waiting on ${subagents} subagents`;
  const said = lastTurn(rows).reverse().find((r) => r.source === 'assistant' || (r.source === 'tool' && r.tool === 'end_turn'))?.text ?? '';
  return /\b(CI|checks?)\b/.test(said) ? 'Waiting on CI' : /\breview/i.test(said) ? 'Waiting on review' : 'Waiting';
}

/**
 * Where an issue's linked pull requests stand, read from Capy: `open` while any is open or a draft (or in a state Capy
 * may add later), else `merged` when any merged, else `closed`. Absent when it has none or they weren't read yet.
 */
export type PrState = 'open' | 'merged' | 'closed';

/** One linked pull request's state as Capy lists it (open, draft, merged or closed). */
export const prState = (prs: readonly { state: string }[]): PrState | undefined => {
  if (!prs.length) return undefined;
  if (!prs.every((p) => p.state === 'merged' || p.state === 'closed')) return 'open';
  return prs.some((p) => p.state === 'merged') ? 'merged' : 'closed';
};

/** Whether an issue's work has landed: every pull request linked to it is merged or closed. */
export const landed = (i: { pr?: PrState }): boolean => i.pr === 'merged' || i.pr === 'closed';

/**
 * What Capy itself says about an issue, beside the state an agent last wrote: its pull requests (`pr`), whether every
 * thread on it (assigned or linked, Captains aside) is archived (`ended`), and whether each is at rest (`rest`: idle,
 * failed or archived, none asking), so it has delivered. Read by the server's In flight check (convex/reconcile.ts).
 */
export interface IssueTruth { pr?: PrState; ended?: true; rest?: true }

/** A Capy issue assigned to you in a state In flight lists (listedState), as the backend stores it: its code, title and state, and its description (Markdown) once read. */
export interface FlightIssue extends IssueTruth { id: string; code: string; title: string; state: string; at: number; description?: string }

/**
 * A Capy issue assigned to one of your Captains or to a thread in its crew, or a sub-issue of one assigned to a thread in
 * no crew (a recreation thread in another project under a Captain's issue), in a state crewListed lets through, as the
 * backend stores it: the Captain it's filed under (`captainId`), the threads it's assigned to (`threads`, never a
 * Captain) and the issue it's a sub-issue of (`parent`, by id).
 */
export interface CrewIssue extends IssueTruth { id: string; code: string; title: string; state: string; at: number; captainId: string; threads: string[]; prOpen?: boolean; parent?: string }

/** Where a Captain's issue is filed: its Captain, the threads it's assigned to and its parent issue. */
export type CrewOf = Pick<CrewIssue, 'captainId' | 'threads' | 'prOpen' | 'parent'>;

/** How long a Captain's issue with no live crew thread stays listed after its last update. */
export const CREW_IDLE = 3 * 24 * 3_600_000;

/**
 * Whether In flight lists a Captain's issue, from what Capy says rather than the state an agent last wrote:
 * - a crew thread on it is working or queued (`busy`): listed, whatever else is true;
 * - every pull request on it merged or closed, or every thread on it archived (`ended`): not listed, it has landed;
 * - a crew thread on it is live (`live`: also one resting on its own wake): listed;
 * - otherwise only while updated within CREW_IDLE, and then: with an open pull request, In progress or In review;
 *   with every thread on it at rest (`rest`), not listed, since each has delivered; else In progress only.
 * `busy` defaults to `live`, so a caller that can't tell them apart keeps every live thread's issues.
 */
export const crewActive = (i: CrewIssue, live: ReadonlySet<string>, now: number, busy: ReadonlySet<string> = live): boolean => {
  if (i.threads.some((t) => busy.has(t))) return true;
  if (landed(i) || i.ended) return false;
  if (i.threads.some((t) => live.has(t))) return true;
  if (now - i.at > CREW_IDLE) return false;
  const state = i.state.trim().toLowerCase();
  if (i.pr === 'open' || (i.pr === undefined && i.prOpen)) return state === 'in progress' || state === 'in review';
  return !i.rest && state === 'in progress';
};

/**
 * Whether Your tasks lists one of your issues: always while it's Needs you (it waits on you), else until its pull
 * requests have all merged or closed, or every thread on it is archived.
 */
export const taskActive = (i: FlightIssue): boolean => i.state.trim().toLowerCase() === 'needs you' || !(landed(i) || i.ended);

/**
 * A row you cleared (a crew thread, an agent chat or a Capy issue): hidden from In flight while it stays as it was when
 * you did (`row`, its key; `at`, its `since`; and its `status`, an issue's state), and back once it moves on. Kept in Convex for every device.
 */
export interface FlightHide { row: string; at: number; status: string }

/**
 * Whether a row you cleared (`hides`) stays hidden: the same status, and nothing newer since (`at`). An agent chat passes
 * its turn's start, and an issue its updatedAt in Capy with its state as the status, so a new turn, or anything that
 * moves the issue's updatedAt or its state, brings it back. A working or queued crew thread passes no `at`: Capy moves its activity on every step while it works,
 * so only another status, or the thread leaving In flight (storeFlight drops its hide), brings it back. One resting on
 * its own wake passes its last activity, so it also comes back once it does anything.
 */
export const hiddenRow = (hides: ReadonlyMap<string, FlightHide>, key: string, at: number | undefined, status: string): boolean => {
  const h = hides.get(key);
  return !!h && (at === undefined || at <= h.at) && status === h.status;
};

/** One of the organization's issue states, in Capy's order. */
export interface IssueState { id: string; name: string; type: 'open' | 'closed'; isDefault: boolean }

/** Whose tasks they are (the Capy key's own user, by name) and the organization's issue states. */
export interface IssueMeta { name: string | null; states: IssueState[] }

/** The states In flight lists your tasks in: what you're working on, and what waits on you. */
const LISTED = new Set(['in progress', 'needs you', 'waiting']);

/** Whether In flight lists a task of yours in this state (In progress, Needs you or Waiting, by Capy's names). */
export const listedState = (state: string): boolean => LISTED.has(state.trim().toLowerCase());

/** The states In flight lists a crew's issues in: being worked on, in review, or waiting. */
const CREW_LISTED = new Set([...LISTED, 'in review']);

/** Whether In flight lists a Captain's or its crew's issue in this state (In progress, In review, Needs you or Waiting). */
export const crewListed = (state: string): boolean => CREW_LISTED.has(state.trim().toLowerCase());

/**
 * One row: a concise task name, and the line its tooltip shows. `done` is a row that just left, shown done until it goes.
 * A Capy issue's row is `open` (`working` while a thread on it works) and carries the issue, whose description its tooltip shows in full. `since` is when it
 * went in flight, for its elapsed time (flightElapsed). `exit` is `out` while a done row moves up and fades away, and
 * `enter` marks a row that just came in (a new one, or one an undo brought back), so it comes in the way rows leave.
 */
export interface FlightRow { key: string; title: string; status: FlightStatus | 'open' | 'done'; summary: string; since?: number; wait?: string; issue?: { code: string; state: string; description?: string }; exit?: 'out'; enter?: true }

/** The rows of one Captain, of the agent, or of your Capy issues (`issues`, under your name). `out` when every row in it is leaving. */
export interface FlightGroup { key: string; name: string; captain?: Captain; agent?: CanvasId; issues?: true; rows: FlightRow[]; out?: true }

/** What a refresh answers when it read everything but your tasks, which stay as last stored. */
export const TASKS_UNREAD = 'Couldn’t read your Capy tasks';

/** How often an open panel asks the backend to reread Capy. */
export const FLIGHT_REFRESH = 20_000;

/** How long a row that finished shows its done check before it leaves. */
export const DONE_MS = 600;

/** How long a done row takes to leave: up EXIT_RISE px and fading out on the slide (shared/motion.ts), while the rows below close the gap. */
export const EXIT_MS = SLIDE_MS;
export const EXIT_RISE = 10;

/** How long a row that left is remembered after it's gone, so the Undo in its toast brings it back in the way it went. */
export const GONE_KEPT = 10_000;

/** How long a row has been in flight, as the bare number its hover shows after a dot: "1m" up to "59m", then "1h" to "23h", then "1d" on. */
export function flightElapsed(since: number, now: number): string {
  const m = Math.floor(Math.max(0, now - since) / 60_000);
  return m < 60 ? t('time.ageM', { n: Math.max(1, m) }) : m < 1440 ? t('time.ageH', { n: Math.floor(m / 60) }) : t('time.ageD', { n: Math.floor(m / 1440) });
}

/** When an agent chat went in flight: its running turn's start, else when your message went out. */
const chatSince = (c: Chat, now: number): number => {
  const tail = chatTail(c, now);
  return tail?.kind === 'working' ? tail.since : (c.sentAt ?? c.at);
};

/** The verbs a brief's ask starts with ("Build a side panel…", "Fix the retry…"). */
const ASK = /^(add|audit|build|bring|change|check|clean|convert|create|deploy|draft|find|fix|give|implement|investigate|keep|let|look|make|measure|merge|migrate|move|port|post|read|recreate|redesign|refactor|remove|rename|replace|research|restore|review|rework|run|set|ship|show|split|stop|test|turn|update|wire|work|write)\b/i;

/**
 * A brief (the Captain's first message to the thread) as one line, for when no model can summarise it: its first
 * sentence that asks for something, else its first sentence, without asides in parentheses, cut at a word to `n`.
 */
export function briefLine(text: string, n = 160): string {
  const flat = plainText(cleanCaptainText(text)).replace(/\s*\([^()]*\)/g, '').trim();
  const sentences = flat.split(/(?<=[.!?])\s+(?=["“A-Z])/);
  const line = sentences.find((s) => ASK.test(s)) ?? sentences[0] ?? '';
  if (line.length <= n) return line;
  const space = line.lastIndexOf(' ', n - 1);
  return `${line.slice(0, space > n / 2 ? space : n - 1).trimEnd()}…`;
}

/**
 * Whether a chat is in flight: its turn runs, or your message is on its way and went out within LIVE_LIMIT (one
 * The agent never picked up is no longer in flight). A turn that ended, or that nothing has confirmed running for
 * LIVE_LIMIT, is stale (agents.ts) and never counts.
 */
const live = (c: Pick<Chat, 'state' | 'archived' | 'sentAt' | 'latest' | 'queued'>, now: number) =>
  !c.archived && (c.state === 'working' || (c.state === 'sending' && (c.sentAt === undefined || now - c.sentAt <= LIVE_LIMIT || c.latest.kind === 'working' || !!c.queued)));

/**
 * The panel's groups: your tasks under your name (`me`; Capy issues assigned to you, last updated first), then the agent,
 * then each Captain in the stored order (those that need you, then the most recently active). A Captain's rows are its
 * crew's work as its own: the issues assigned to it or its crew, or under its issues (`crew`; one of yours stays under
 * your name only), each its own row, and its active threads that none of those issues is assigned to (threadShown), working
 * first, then waiting, then the rest, each the most recently active first. An issue whose sub-issues are listed is left
 * out for them, so a parent never doubles its children; one a working thread is on is working, and one whose threads
 * only wait is waiting. A waiting row carries what it waits on (`wait`: the thread's reason, Queued to start, or Waiting).
 * Your tasks leave once their work has landed (taskActive), and a Captain's issues once Capy says theirs has
 * (crewActive): a thread resting on its wake on an issue whose pull requests all merged or closed, or whose threads are
 * all archived, leaves with it; only a working or queued one keeps its row.
 * A row you cleared (`hides`) stays out until it moves on (hiddenRow): a thread resting on its wake until it has new
 * activity or another status; a cleared issue still covers its threads.
 * Groups with nothing in them are left out.
 */
export function flightGroups(captains: readonly Captain[], threads: readonly FlightThread[], chats: readonly Chat[], now = Date.now(), issues: readonly FlightIssue[] = [], me?: string | null, crew: readonly CrewIssue[] = [], hides: ReadonlyMap<string, FlightHide> = new Map()): FlightGroup[] {
  const out: FlightGroup[] = [];
  const shown = issues.filter((i) => taskActive(i) && !hiddenRow(hides, i.id, i.at, i.state));
  if (shown.length) out.push({ key: 'issues', name: me || 'Your tasks', issues: true, rows: [...shown].sort((a, b) => b.at - a.at).map((i) => ({ key: i.id, title: i.title, status: listedState(i.state) ? 'open' : 'done', summary: '', since: i.at, issue: { code: i.code, state: i.state, ...(i.description !== undefined ? { description: i.description } : {}) } })) });
  const canvas = chats.filter((c) => live(c, now) && !hiddenRow(hides, c.key, chatSince(c, now), 'working')).sort((a, b) => b.at - a.at);
  if (canvas.length) out.push({ key: CANVAS, name: CANVAS_NAME, agent: CANVAS, rows: canvas.map((c) => ({ key: c.key, title: c.title, status: 'working', summary: briefLine(lastSent(c) ?? ''), since: chatSince(c, now) })) });
  const shownThreads = threads.filter((t) => threadShown(t, now)), byId = new Map(shownThreads.map((t) => [t.id, t]));
  const yours = new Set(issues.map((i) => i.id)), liveThreads = new Set(byId.keys());
  const busyThreads = new Set(shownThreads.filter((t) => t.status === 'working' || t.queued).map((t) => t.id));
  const landedOn = new Set(crew.filter((i) => landed(i) || i.ended).flatMap((i) => i.threads));
  const waitOf = (t: FlightThread) => (t.queued ? QUEUED : (t.reason ?? 'Waiting'));
  const rank = (r: FlightRow) => (r.status === 'working' ? 0 : r.status === 'waiting' ? 1 : 2);
  for (const c of captains) {
    const active = crew.filter((i) => i.captainId === c.id && !yours.has(i.id) && crewListed(i.state) && crewActive(i, liveThreads, now, busyThreads));
    const parents = new Set(active.flatMap((i) => (i.parent ? [i.parent] : [])));
    const its = active.filter((i) => !parents.has(i.id));
    const covered = new Set(its.flatMap((i) => i.threads));
    const rows: FlightRow[] = [
      ...shownThreads.filter((t) => t.captainId === c.id && !covered.has(t.id) && (busyThreads.has(t.id) || !landedOn.has(t.id)) && !hiddenRow(hides, t.id, t.status === 'waiting' && !t.queued ? t.at : undefined, t.status)).map((t): FlightRow => ({ key: t.id, title: t.title, status: t.status, summary: t.summary ?? '', since: t.at, ...(t.status === 'waiting' ? { wait: waitOf(t) } : {}) })),
      ...its.filter((i) => !hiddenRow(hides, i.id, i.at, i.state)).map((i): FlightRow => {
        const on = i.threads.flatMap((id) => byId.get(id) ?? []), waits = on.find((t) => t.status === 'waiting');
        return { key: i.id, title: i.title, status: on.some((t) => t.status === 'working') ? 'working' : waits ? 'waiting' : 'open', summary: '', since: i.at, ...(waits && !on.some((t) => t.status === 'working') ? { wait: waitOf(waits) } : {}), issue: { code: i.code, state: i.state } };
      }),
    ].sort((a, b) => rank(a) - rank(b) || (b.since ?? 0) - (a.since ?? 0));
    if (rows.length) out.push({ key: c.id, name: c.name, captain: c, rows });
  }
  return out;
}

/**
 * A row on its way out: the group it was in, the row, and when it turned done (`at`). `enter` is when a row that
 * wasn't drawn came in (a new one, or one an undo brought back), kept for EXIT_MS so it comes in the way rows leave.
 */
export type Leaving = ReadonlyMap<string, { group: FlightGroup; row: FlightRow; at: number; enter?: number }>;

/** Where a row that turned done at `at` is now: showing its done check, leaving (`out`), or `gone`. */
export const exitPhase = (at: number, now: number): 'done' | 'out' | 'gone' => (now < at + DONE_MS ? 'done' : now < at + DONE_MS + EXIT_MS ? 'out' : 'gone');

/** The next time withLeaving's answer changes on its own (a row moving to its next phase), or null when nothing is leaving. */
export function nextLeave(leaving: Leaving, now: number): number | null {
  const times = [...leaving.values()].flatMap((l) => (l.enter !== undefined ? [l.enter + EXIT_MS] : [l.at + DONE_MS, l.at + DONE_MS + EXIT_MS])).filter((t) => t > now);
  return times.length ? Math.min(...times) : null;
}

/**
 * The groups to draw now: `next`, plus the rows that were in `shown` and have left, drawn in their old place. A row
 * that turns done (it left, or you moved your task to a state In flight doesn't list) shows its done check for DONE_MS, then leaves
 * over EXIT_MS (`exit: 'out'`), then isn't drawn, even while it's still listed done. A row that wasn't drawn last time
 * (a new one, or one an undo brought back) is marked `enter` for EXIT_MS, except while nothing was drawn (the panel
 * opening) unless it left within GONE_KEPT. A group whose rows
 * are all leaving is `out` too, and one with nothing left to draw goes. Returns what's leaving for the next call.
 */
export function withLeaving(shown: readonly FlightGroup[], next: readonly FlightGroup[], leaving: Leaving, now: number): { groups: FlightGroup[]; leaving: Leaving } {
  const listed = new Map(next.flatMap((g) => g.rows.map((r) => [r.key, r] as const)));
  const drawnBefore = new Set(shown.flatMap((g) => g.rows.map((r) => r.key)));
  const out = new Map<string, { group: FlightGroup; row: FlightRow; at: number; enter?: number }>();
  for (const [k, l] of leaving) {
    const r = listed.get(k);
    if (r && r.status !== 'done') {
      if (l.enter !== undefined && now < l.enter + EXIT_MS) out.set(k, { ...l, row: r });
    } else if (l.enter !== undefined) {
      if (r) out.set(k, { group: l.group, row: r, at: now });
    } else if (r || now < l.at + DONE_MS + EXIT_MS + GONE_KEPT) out.set(k, r ? { ...l, row: r } : l);
  }
  for (const g of next) for (const r of g.rows) if (r.status === 'done' && !out.has(r.key)) out.set(r.key, { group: g, row: r, at: now });
  for (const g of shown) for (const r of g.rows) if (r.status !== 'done' && !listed.has(r.key) && !out.has(r.key)) out.set(r.key, { group: g, row: { ...r, status: 'done' }, at: now });
  for (const g of next) for (const r of g.rows) if (r.status !== 'done' && !drawnBefore.has(r.key) && !out.has(r.key) && (shown.length || leaving.has(r.key))) out.set(r.key, { group: g, row: r, at: now, enter: now });
  const draw = (r: FlightRow): FlightRow | null => {
    const l = out.get(r.key);
    if (!l) return r;
    if (l.enter !== undefined) return { ...r, enter: true };
    const phase = exitPhase(l.at, now);
    return phase === 'gone' ? null : phase === 'out' ? { ...r, exit: 'out' } : r;
  };
  const groups = next.map((g) => ({ ...g, rows: [...g.rows] }));
  for (const [k, { group, row }] of out) {
    if (listed.has(k)) continue;
    let g = groups.find((x) => x.key === group.key);
    if (!g) {
      const at = shown.findIndex((x) => x.key === group.key);
      g = { ...group, rows: [] };
      groups.splice(Math.min(at < 0 ? groups.length : at, groups.length), 0, g);
    }
    const was = shown.find((x) => x.key === group.key)?.rows.findIndex((r) => r.key === row.key) ?? -1;
    g.rows.splice(was < 0 ? g.rows.length : Math.min(was, g.rows.length), 0, row);
  }
  const drawn = groups.map(({ out: _, ...g }) => {
    const rows = g.rows.map(draw).filter((r): r is FlightRow => r !== null);
    return { ...g, rows, ...(rows.length && rows.every((r) => r.exit === 'out') ? { out: true as const } : {}) };
  });
  return { groups: drawn.filter((g) => g.rows.length), leaving: out };
}

/** What a row's tooltip says about where it stands. */
export const FLIGHT_STATUS: Record<FlightRow['status'], string> = {
  get working() { return t('agents.inflight.status.working'); },
  get waiting() { return t('agents.inflight.status.waiting'); },
  get open() { return t('agents.inflight.status.open'); },
  get done() { return t('agents.inflight.status.done'); },
};

/** How many rows agents are working on or waiting on: your tasks aren't in flight, so they don't count. */
export const flightCount = (groups: readonly FlightGroup[]): number => groups.reduce((n, g) => (g.issues ? n : n + g.rows.filter((r) => r.status !== 'done').length), 0);

/** What copying a row puts on the clipboard: its name, after its Capy code for an issue. */
export const flightCopyText = (row: FlightRow): string => (row.issue ? `${row.issue.code} ${row.title}` : row.title);

/** A row's link, for Copy link: an issue's Capy page, an agent chat's page in the agent, else the thread's Capy page. */
export function flightLink(row: Pick<FlightRow, 'key' | 'issue'>): string {
  if (row.issue) return capyIssueUrl(row.issue.code);
  const chat = chatRefOf(row.key);
  return chat ? canvasChatUrl(chat) : captainUrl(row.key);
}

/**
 * What clicking a row looks for. An agent chat (`chat`) is a conversation Kepler draws, so it opens there on its newest
 * message. A Captain's row (`captain`) is looked for in the Captain's chat, the only conversation Kepler draws for its
 * crew: the newest message from the thread (`threads`, an issue's assigned threads) or, for an issue, naming its
 * code; with none there, `fallback` opens the thread (or the issue, with no thread on it) in Capy. Your own tasks have
 * no Captain chat, so they open in Capy (`web`).
 */
export type FlightSeek = { kind: 'chat'; chat: string } | { kind: 'captain'; captainId: string; threads: string[]; code?: string; fallback: string } | { kind: 'web'; url: string };

export function flightSeek(row: FlightRow, group: Pick<FlightGroup, 'agent' | 'captain'>, crew: readonly CrewIssue[]): FlightSeek {
  if (group.agent === CANVAS) return { kind: 'chat', chat: row.key };
  if (!group.captain) return { kind: 'web', url: flightLink(row) };
  const threads = row.issue ? (crew.find((i) => i.id === row.key)?.threads ?? []) : [row.key];
  return { kind: 'captain', captainId: group.captain.id, threads, ...(row.issue ? { code: row.issue.code } : {}), fallback: threads[0] ? captainUrl(threads[0]) : flightLink(row) };
}

/**
 * The latest message in a Captain's chat about a row: the newest from one of its threads (that thread's last report), or
 * for an issue, the newest from its threads or from any agent naming its code (the Captain's own, a recreation
 * thread's), whichever came last. The newer one is what's true now: a report that the work landed outranks an older
 * plan for it, and the Captain's decision outranks an older report. Your own messages and forms never count; null with none.
 */
export function flightMessage(seek: { threads: readonly string[]; code?: string }, messages: readonly CaptainMessage[]): CaptainMessage | null {
  const named = seek.code ? new RegExp(String.raw`(?<![\w-])${seek.code.replace(/[^\w-]/g, '')}(?!\d)`, 'i') : null;
  const about = (m: CaptainMessage) => !m.mine && !m.form && ((!!m.senderId && seek.threads.includes(m.senderId)) || (!!named && named.test(m.text)));
  return messages.reduce<CaptainMessage | null>((best, m) => (about(m) && (!best || m.at >= best.at) ? m : best), null);
}

/** The status icon for a Capy issue's state, by the names Capy gives its states. */
export function issueIcon(state: string): Status {
  const s = state.toLowerCase();
  return s.includes('progress') ? 'progress' : s.includes('review') ? 'review' : s.includes('backlog') ? 'backlog' : s.includes('needs') || s.includes('wait') || s.includes('block') ? 'blocked' : s.includes('done') || s.includes('complete') ? 'done' : s.includes('cancel') ? 'canceled' : 'todo';
}

/** A row's status icon: an issue's state (the state you moved it to while it leaves), else in progress, waiting or done. */
export function rowIcon(row: FlightRow): Status | 'waiting' {
  if (!row.issue) return row.status === 'done' ? 'done' : row.status === 'waiting' ? 'waiting' : 'progress';
  return row.status === 'done' && crewListed(row.issue.state) ? 'done' : issueIcon(row.issue.state);
}
