import { ConvexError, type Infer, type ObjectType, type PropertyValidators } from 'convex/values';
import type { FunctionReference, WithoutSystemFields } from 'convex/server';
import { getAuthSessionId, getAuthUserId } from '@convex-dev/auth/server';
import { applyOp, Draft, opDeps, type Change, type Op, type OpResult } from '../src/shared/ops';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { action, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import type { sessionMirror, undoEntry } from './validators';
import { localBackend } from './net';

declare const process: { env: Record<string, string | undefined> };

export type UndoEntry = Infer<typeof undoEntry>;
export type Mirror = Infer<typeof sessionMirror>;

/**
 * An open development deployment: KEPLER_DEV_OPEN is exactly "1" on a backend running on this machine (its
 * CONVEX_CLOUD_URL is localhost), so every caller gets in. A cloud deployment never opens, whatever its variables say.
 */
export function devOpen(): boolean {
  return process.env.KEPLER_DEV_OPEN === '1' && localBackend();
}

let warned = false;

/**
 * Kepler retired its shared access key, and the plain claim code that lived in KEPLER_CLAIM_CODE, and never reads either
 * variable. A deployment that still sets one gets a warning per server instance, so the leftover can be removed; it
 * grants nothing either way.
 */
function warnRetiredKey(): void {
  if (warned) return;
  warned = true;
  if (process.env.KEPLER_ACCESS_KEY !== undefined) console.warn('Kepler ignores KEPLER_ACCESS_KEY; remove it with npx convex env remove KEPLER_ACCESS_KEY');
  if (process.env.KEPLER_CLAIM_CODE) console.warn('Kepler ignores KEPLER_CLAIM_CODE, since claim codes are kept only as hashes; remove it with npx convex env remove KEPLER_CLAIM_CODE');
}

/** The caller is signed in as the deployment's owner, on a session that still exists (signing a device out ends it). */
export async function isOwner(ctx: QueryCtx): Promise<boolean> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return false;
  const sessionId = await getAuthSessionId(ctx);
  const owner = await ctx.db.query('owner').first();
  return owner?.userId === userId && !!sessionId && !!(await ctx.db.get(sessionId));
}

export const ownerCall = internalQuery({ args: {}, handler: (ctx): Promise<boolean> => isOwner(ctx) });

/** What a caller without the owner's session hears. Clients match its start to show their sign-in screen. */
export const SIGN_IN = 'Sign in to Kepler. This needs your Kepler account.';

/** Kepler has one owner: every public function runs for the owner's signed-in session, or for anyone on an open development deployment. */
async function requireOwner(ctx: QueryCtx): Promise<void> {
  warnRetiredKey();
  if (devOpen() || (await isOwner(ctx))) return;
  throw new ConvexError(SIGN_IN);
}

export function userQuery<A extends PropertyValidators, R>(def: {
  args: A;
  handler: (ctx: QueryCtx, args: ObjectType<A>) => Promise<R>;
}) {
  return query({
    args: def.args as A & {},
    handler: async (ctx, args): Promise<R> => {
      await requireOwner(ctx);
      return def.handler(ctx, args as ObjectType<A>);
    },
  });
}

export function userMutation<A extends PropertyValidators, R>(def: {
  args: A;
  handler: (ctx: MutationCtx, args: ObjectType<A>) => Promise<R>;
}) {
  return mutation({
    args: def.args as A & {},
    handler: async (ctx, args): Promise<R> => {
      await requireOwner(ctx);
      return def.handler(ctx, args as ObjectType<A>);
    },
  });
}

/** What a userAction's `load` query answers: whether the caller is the owner (isOwner), and what its handler reads. */
export type Loaded<L> = { owner: boolean; data: L };

/**
 * An action for the owner. With `load`, one internal query both checks a signed-in caller and reads what the handler
 * needs, so the action costs one query instead of ownerCall plus its own read.
 */
export function userAction<A extends PropertyValidators, R, L = undefined>(def: {
  args: A;
  load?: FunctionReference<'query', 'internal', Record<string, never>, Loaded<L>>;
  handler: (ctx: ActionCtx, args: ObjectType<A>, data: L) => Promise<R>;
}) {
  return action({
    args: def.args as A & {},
    handler: async (ctx, args): Promise<R> => {
      warnRetiredKey();
      const signedIn = (await ctx.auth.getUserIdentity()) !== null;
      if (!signedIn && !devOpen()) throw new ConvexError(SIGN_IN);
      const { owner, data } = def.load ? await ctx.runQuery(def.load, {}) : { owner: signedIn && (await ctx.runQuery(internal.lib.ownerCall, {})), data: undefined as L };
      if (!owner && !devOpen()) throw new ConvexError(SIGN_IN);
      return def.handler(ctx, args as ObjectType<A>, data);
    },
  });
}

/** The task number counter, created on first use from the highest existing number. */
export async function counter(ctx: MutationCtx): Promise<Doc<'counters'>> {
  const c = await ctx.db.query('counters').withIndex('by_name', (q) => q.eq('name', 'tasks')).unique();
  if (c) return c;
  const last = await ctx.db.query('tasks').withIndex('by_num').order('desc').first();
  const id = await ctx.db.insert('counters', { name: 'tasks', value: last?.num ?? 0 });
  return (await ctx.db.get(id))!;
}

async function loadSession(ctx: MutationCtx, d: Draft, id: string): Promise<void> {
  const sid = ctx.db.normalizeId('sessions', id);
  if (!sid || d.sessions.has(sid)) return;
  const s = await ctx.db.get(sid);
  if (!s) return;
  d.addSession(s);
  const ts = await ctx.db.query('tasks').withIndex('by_session', (q) => q.eq('sessionId', sid)).collect();
  for (const t of ts) d.addTask(t);
}

async function loadTask(ctx: MutationCtx, d: Draft, id: string): Promise<void> {
  const tid = ctx.db.normalizeId('tasks', id);
  if (!tid) return;
  const t = await ctx.db.get(tid);
  if (!t) return;
  d.addTask(t);
  if (t.sessionId) await loadSession(ctx, d, t.sessionId);
}

type TaskDoc = WithoutSystemFields<Doc<'tasks'>>;
type SessionDoc = WithoutSystemFields<Doc<'sessions'>>;

/** Writes a draft's changes and records each document's prior state for undo. */
async function commit(ctx: MutationCtx, changes: Change[], undo: UndoEntry[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const c of changes) {
    if (c.table !== 'sessions' || !c.after) continue;
    if (!c.before) {
      const id = await ctx.db.insert('sessions', c.after as SessionDoc);
      ids.set(c.id, id);
      undo.push({ table: 'sessions', id, before: null });
    } else {
      await ctx.db.replace(c.id as Id<'sessions'>, c.after as SessionDoc);
      undo.push({ table: 'sessions', id: c.id, before: c.before as SessionDoc });
    }
  }
  for (const c of changes) {
    if (c.table !== 'tasks') continue;
    if (c.after?.sessionId) c.after.sessionId = ids.get(c.after.sessionId) ?? c.after.sessionId;
    if (!c.before && c.after) {
      const id = await ctx.db.insert('tasks', c.after as TaskDoc);
      ids.set(c.id, id);
      undo.push({ table: 'tasks', id, before: null });
    } else if (c.before && c.after) {
      await ctx.db.replace(c.id as Id<'tasks'>, c.after as TaskDoc);
      undo.push({ table: 'tasks', id: c.id, before: c.before as TaskDoc });
    } else if (c.before) {
      await ctx.db.delete(c.id as Id<'tasks'>);
      undo.push({ table: 'tasks', id: c.id, before: c.before as TaskDoc });
    }
  }
  for (const c of changes) {
    if (c.table !== 'sessions' || c.after || !c.before) continue;
    await ctx.db.delete(c.id as Id<'sessions'>);
    undo.push({ table: 'sessions', id: c.id, before: c.before as SessionDoc });
  }
  return ids;
}

/** Lets a burst of edits (typing a session's name) reach Google as one write. */
const MIRROR_SETTLE = 1000;

/**
 * Schedules the Google side of session changes (mirror.ts): a sync for each session that has an event or
 * may need one, unless one is already waiting, and a delete for each event whose session is gone.
 * A draft gets none until sessions.keep, so one that's discarded never reaches Google.
 */
export async function scheduleMirror(ctx: MutationCtx, sessions: Iterable<string>, gone: Mirror[] = []): Promise<void> {
  for (const mirror of gone) await ctx.scheduler.runAfter(0, internal.mirror.remove, { mirror });
  const on = !!(await ctx.db.query('calendars').filter((q) => q.eq(q.field('sessions'), true)).first());
  let i = 0;
  for (const id of new Set(sessions)) {
    const sid = ctx.db.normalizeId('sessions', id), s = sid && await ctx.db.get(sid);
    if (!s || ((!on || s.draft) && !s.mirror)) continue;
    const job = s.mirrorJob && await ctx.db.system.get(s.mirrorJob);
    if (job?.state.kind === 'pending') continue;
    await ctx.db.patch(s._id, { mirrorJob: await ctx.scheduler.runAfter(MIRROR_SETTLE + 200 * i++, internal.mirror.sync, { id: s._id }) });
  }
}

export interface OpReturn {
  undo: UndoEntry[];
  taskId?: string;
  sessionId?: string;
}

/** Loads what an op touches, applies the shared rules, writes the result. */
export const runOp = (ctx: MutationCtx, op: Op): Promise<OpReturn> => runOps(ctx, [op]);

/**
 * Runs several ops as one transaction on one draft, so a bulk edit is one write per document and one undo step
 * whose entries hold each document as it was before the first op. Returns the last op's new ids.
 */
export async function runOps(ctx: MutationCtx, ops: Op[]): Promise<OpReturn> {
  const d = new Draft();
  for (const op of ops) {
    const deps = opDeps(op);
    for (const id of deps.sessions) await loadSession(ctx, d, id);
    for (const id of deps.tasks) await loadTask(ctx, d, id);
  }
  const now = Date.now(), undo: UndoEntry[] = [];
  let res: OpResult = {};
  for (const op of ops) {
    let num: number | undefined;
    if (op.kind === 'createTask') {
      const c = await counter(ctx);
      num = c.value + 1;
      await ctx.db.patch(c._id, { value: num });
      undo.push({ table: 'counter', before: c.value, after: num });
    }
    res = applyOp(d, op, { now, num });
  }
  const changes = d.changes(now);
  const ids = await commit(ctx, changes, undo);
  const touched: string[] = [], gone: Mirror[] = [];
  for (const c of changes) {
    if (c.table === 'sessions') {
      if (c.after) touched.push(ids.get(c.id) ?? c.id);
      else if (c.before?.mirror) gone.push(c.before.mirror as Mirror);
    } else if (!c.before || !c.after || c.before.title !== c.after.title || c.before.status !== c.after.status || c.before.sessionId !== c.after.sessionId) {
      for (const sid of [c.before?.sessionId, c.after?.sessionId]) if (sid) touched.push(ids.get(sid) ?? sid);
    }
  }
  await scheduleMirror(ctx, touched, gone);
  return {
    undo,
    taskId: res.taskId && (ids.get(res.taskId) ?? res.taskId),
    sessionId: res.sessionId && (ids.get(res.sessionId) ?? res.sessionId),
  };
}
