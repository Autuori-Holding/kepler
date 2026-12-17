// Whether the pull requests behind ship cards have landed, read from GitHub when a Captain's chat is read (capy:view and
// capy:earlier), so a card never offers Approve for work that is already on main. A pull request counts as landed when
// GitHub says it merged, or when its squash commit (a first line ending in "(#<number>)", as GitHub writes it) is on its
// base branch while GitHub still shows it open or closed: a merge through the API can land the commit and then fail
// before it marks the pull request merged. One closed without either reads as closed.
//
// There is no cron and no webhook: only the ship cards a chat shows are checked, at most PULL_READS pull requests a read
// and each again only after PULL_RECHECK, and a landed one is never read again (the pullStates table keeps them). A
// private repository needs GITHUB_TOKEN on the deployment (read access to its contents and pull requests); public ones
// work without it, within GitHub's unauthenticated limit. A pull request Kepler can't read leaves its card as it is.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import { internalMutation, internalQuery, type ActionCtx } from './_generated/server';
import { pullStateFields } from './integrationsSchema';
import { fetchText, MB } from './net';
import { pullKey, type PullLanding, type ShipRow } from '../src/shared/ship';
import type { CaptainMessage } from '../src/shared/captains';

declare const process: { env: Record<string, string | undefined> };

/** What GitHub last said about one pull request: open, merged, landed (squash on its base branch), closed, or unreadable (no access, or no such pull request). */
export type PullCheck = 'open' | PullLanding['state'] | 'unreadable';
/** One stored check, as the pullStates table keeps it. */
export interface PullState { key: string; state: PullCheck; base?: string; commit?: string; at?: number; checkedAt: number }

/** How long a check of a pull request that hasn't landed holds before a chat read asks GitHub again. */
export const PULL_RECHECK = 2 * 60_000;
/** How long an unreadable pull request is left before Kepler tries again (a token set since, a repository made public). */
export const UNREADABLE_RECHECK = 30 * 60_000;
/** How long after a pull request closed Kepler keeps looking for its squash on the base branch; after that, closed is final. */
export const CLOSED_SETTLE = 60 * 60_000;
/** The most pull requests one chat read asks GitHub about, newest cards first; the rest wait for the next read. */
export const PULL_READS = 8;
/** The most pages of 100 base-branch commits one read looks through for squash commits. */
const COMMIT_PAGES = 3;

/** Whether a stored check is due again: never once landed, after UNREADABLE_RECHECK when unreadable, after PULL_RECHECK otherwise, and a closed one only within CLOSED_SETTLE. */
export function pullDue(p: PullState | undefined, now: number): boolean {
  if (!p) return true;
  if (p.state === 'merged' || p.state === 'landed') return false;
  if (p.state === 'unreadable') return now - p.checkedAt >= UNREADABLE_RECHECK;
  return now - p.checkedAt >= PULL_RECHECK && (p.state !== 'closed' || p.checkedAt - (p.at ?? 0) < CLOSED_SETTLE);
}

type Got = { status: number; json: unknown };
/** One GitHub API read: its status and JSON body, or null when GitHub couldn't be reached (the card is left as it is). */
async function github(path: string): Promise<Got | null> {
  const token = process.env.GITHUB_TOKEN?.trim();
  try {
    const { res, text } = await fetchText(`https://api.github.com${path}`, { headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'kepler', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, { name: 'GitHub', timeoutMs: 8_000, maxBytes: 4 * MB });
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json };
  } catch (e) {
    console.warn(`Kepler: GitHub ${path.split('?')[0]}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

interface RawPull { state?: string; merged?: boolean; merged_at?: string | null; closed_at?: string | null; created_at?: string; merge_commit_sha?: string | null; base?: { ref?: string } }
interface RawCommit { sha?: string; commit?: { message?: string; committer?: { date?: string } } }

const time = (s?: string | null): number | undefined => (s && Number.isFinite(Date.parse(s)) ? Date.parse(s) : undefined);
const short = (sha?: string | null): string | undefined => (sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : undefined);

/**
 * The squash commits on a branch since `since`, by the pull request number their first line ends with ("… (#623)"),
 * the oldest of each; null when GitHub couldn't be read.
 */
async function squashes(repo: string, base: string, since: number): Promise<Map<number, { commit?: string; at?: number }> | null> {
  const found = new Map<number, { commit?: string; at?: number }>();
  for (let page = 1; page <= COMMIT_PAGES; page++) {
    const got = await github(`/repos/${repo}/commits?sha=${encodeURIComponent(base)}&since=${new Date(since).toISOString()}&per_page=100&page=${page}`);
    if (!got || got.status !== 200 || !Array.isArray(got.json)) return null;
    for (const c of got.json as RawCommit[]) {
      const n = /\(#(\d+)\)\s*$/.exec(c.commit?.message?.split('\n')[0] ?? '')?.[1];
      if (n) found.set(Number(n), { ...(short(c.sha) ? { commit: short(c.sha) } : {}), ...(time(c.commit?.committer?.date) ? { at: time(c.commit?.committer?.date) } : {}) });
    }
    if (got.json.length < 100) break;
  }
  return found;
}

/**
 * Where each of one repository's pull requests stands on GitHub: merged, landed (its squash on its base branch), closed,
 * open, or unreadable. A pull request GitHub couldn't be asked about is left out, so it's asked again on the next read.
 */
export async function readPulls(repo: string, numbers: readonly number[], now: number): Promise<PullState[]> {
  const read = await Promise.all(numbers.map(async (number) => ({ number, got: await github(`/repos/${repo}/pulls/${number}`) })));
  const out: PullState[] = [], waiting: { number: number; pull: RawPull; base: string }[] = [];
  for (const { number, got } of read) {
    const key = pullKey({ repo, number });
    if (!got || got.status >= 500 || got.status === 429) continue;
    const pull = got.json as RawPull | null;
    if (got.status !== 200 || !pull || typeof pull !== 'object') {
      out.push({ key, state: 'unreadable', checkedAt: now });
      continue;
    }
    const base = pull.base?.ref || 'main';
    if (pull.merged || pull.merged_at) out.push({ key, state: 'merged', base, ...(short(pull.merge_commit_sha) ? { commit: short(pull.merge_commit_sha) } : {}), ...(time(pull.merged_at) ? { at: time(pull.merged_at) } : {}), checkedAt: now });
    else waiting.push({ number, pull, base });
  }
  for (const base of new Set(waiting.map((w) => w.base))) {
    const here = waiting.filter((w) => w.base === base);
    const found = await squashes(repo, base, Math.min(...here.map((w) => time(w.pull.created_at) ?? now - 7 * 86_400_000)));
    for (const { number, pull } of here) {
      const key = pullKey({ repo, number }), squash = found?.get(number);
      if (squash) out.push({ key, state: 'landed', base, ...squash, checkedAt: now });
      else if (pull.state === 'closed') {
        if (found) out.push({ key, state: 'closed', base, ...(time(pull.closed_at) ? { at: time(pull.closed_at) } : {}), checkedAt: now });
      } else out.push({ key, state: 'open', base, checkedAt: now });
    }
  }
  return out;
}

/** A stored check as a ship card shows it: landed, merged or closed, else nothing yet. */
const landing = (p: PullState | undefined): PullLanding | undefined =>
  p && (p.state === 'merged' || p.state === 'landed' || p.state === 'closed') ? { state: p.state, base: p.base ?? 'main', ...(p.commit ? { commit: p.commit } : {}), ...(p.at !== undefined ? { at: p.at } : {}) } : undefined;

/** The chat's messages with each ship card's pull request as GitHub settled it (ShipRow.pull), from the stored checks. */
export function withPulls(messages: CaptainMessage[], checks: ReadonlyMap<string, PullState>): CaptainMessage[] {
  return messages.map((m) => {
    if (!m.ships?.some((s) => landing(checks.get(pullKey(s))))) return m;
    return { ...m, ships: m.ships.map((s): ShipRow => { const pull = landing(checks.get(pullKey(s))); return pull ? { ...s, pull } : s; }) };
  });
}

/**
 * The chat's messages with their ship cards checked against GitHub: the stored checks, after asking GitHub again about
 * the pull requests that are due (pullDue), newest cards first, at most PULL_READS of them. A chat without ship cards
 * costs nothing; one whose checks all hold costs one query.
 */
export async function checkPulls(ctx: ActionCtx, messages: CaptainMessage[]): Promise<CaptainMessage[]> {
  const ships = messages.flatMap((m) => m.ships ?? []).reverse();
  if (!ships.length) return messages;
  const keys = [...new Set(ships.map(pullKey))];
  const stored = new Map((await ctx.runQuery(internal.pulls.stored, { keys })).map((p) => [p.key, p]));
  const now = Date.now();
  const due = keys.filter((k) => pullDue(stored.get(k), now)).slice(0, PULL_READS);
  if (due.length) {
    const byRepo = new Map<string, number[]>();
    for (const k of due) {
      const [repo, n] = k.split('#') as [string, string];
      byRepo.set(repo, [...(byRepo.get(repo) ?? []), Number(n)]);
    }
    const fresh = (await Promise.all([...byRepo].map(([repo, numbers]) => readPulls(repo, numbers, now)))).flat();
    if (fresh.length) {
      await ctx.runMutation(internal.pulls.save, { checks: fresh });
      for (const p of fresh) stored.set(p.key, p);
    }
  }
  return withPulls(messages, stored);
}

/** The stored checks for these pull requests. */
export const stored = internalQuery({
  args: { keys: v.array(v.string()) },
  handler: async (ctx, { keys }): Promise<PullState[]> => {
    const rows = await Promise.all(keys.map((key) => ctx.db.query('pullStates').withIndex('by_key', (q) => q.eq('key', key)).unique()));
    return rows.flatMap((r) => (r ? [{ key: r.key, state: r.state, ...(r.base ? { base: r.base } : {}), ...(r.commit ? { commit: r.commit } : {}), ...(r.at !== undefined ? { at: r.at } : {}), checkedAt: r.checkedAt }] : []));
  },
});

/** Keeps fresh checks, one row per pull request. */
export const save = internalMutation({
  args: { checks: v.array(pullStateFields) },
  handler: async (ctx, { checks }): Promise<void> => {
    for (const c of checks) {
      const row = await ctx.db.query('pullStates').withIndex('by_key', (q) => q.eq('key', c.key)).unique();
      if (row) await ctx.db.replace(row._id, c);
      else await ctx.db.insert('pullStates', c);
    }
  },
});
