import { v } from 'convex/values';
import type { WithoutSystemFields } from 'convex/server';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { counter, scheduleMirror, userMutation, type Mirror, type UndoEntry } from './lib';
import { undoEntry } from './validators';

/**
 * Puts documents back the way an action found them. Documents the action created are
 * deleted; documents it deleted come back with new ids, returned in `remap` so the client
 * can update older undo entries. Sessions keep their current Google mirror and draft state, then sync.
 */
export const restore = userMutation({
  args: { entries: v.array(undoEntry) },
  handler: (ctx, { entries }) => restoreEntries(ctx, entries),
});

/** What restore does, for Kepler Agent's change cards too. */
export async function restoreEntries(ctx: MutationCtx, entries: UndoEntry[]): Promise<{ remap: Record<string, string> }> {
  const remap: Record<string, string> = {};
  const touched: string[] = [], gone: Mirror[] = [];
  for (const e of entries) {
    if (e.table !== 'counter') continue;
    const c = await counter(ctx);
    if (c.value === e.after) await ctx.db.patch(c._id, { value: e.before });
  }
  for (const e of entries) {
    if (e.table !== 'tags') continue;
    const id = ctx.db.normalizeId('tags', e.id);
    const cur = id ? await ctx.db.get(id) : null;
    if (!e.before) {
      if (cur) await ctx.db.delete(cur._id);
    } else if (cur) await ctx.db.replace(cur._id, e.before);
    else remap[e.id] = await ctx.db.insert('tags', e.before);
  }
  for (const e of entries) {
    if (e.table !== 'projects') continue;
    const id = ctx.db.normalizeId('projects', e.id);
    const cur = id ? await ctx.db.get(id) : null;
    if (!e.before) {
      if (cur) await ctx.db.delete(cur._id);
    } else if (cur) await ctx.db.replace(cur._id, e.before);
    else remap[e.id] = await ctx.db.insert('projects', e.before);
  }
  for (const e of entries) {
    if (e.table !== 'sessions') continue;
    const id = ctx.db.normalizeId('sessions', e.id);
    const cur = id ? await ctx.db.get(id) : null;
    if (!e.before) {
      if (cur) await ctx.db.delete(cur._id);
      if (cur?.mirror) gone.push(cur.mirror);
    } else if (cur) {
      await ctx.db.replace(cur._id, { ...e.before, draft: cur.draft, mirror: cur.mirror, mirrorJob: cur.mirrorJob });
      touched.push(cur._id);
    } else {
      const { draft: _d, mirror: _m, mirrorJob: _j, ...fresh } = e.before;
      remap[e.id] = await ctx.db.insert('sessions', fresh);
      touched.push(remap[e.id]);
    }
  }
  for (const e of entries) {
    if (e.table !== 'tasks') continue;
    const id = ctx.db.normalizeId('tasks', e.id);
    const cur = id ? await ctx.db.get(id) : null;
    if (cur?.sessionId) touched.push(cur.sessionId);
    if (!e.before) {
      if (cur) await ctx.db.delete(cur._id);
      continue;
    }
    const before: WithoutSystemFields<Doc<'tasks'>> = { ...e.before };
    if (before.project && remap[before.project]) before.project = remap[before.project];
    if (before.sessionId) {
      const sid = ctx.db.normalizeId('sessions', remap[before.sessionId] ?? before.sessionId);
      before.sessionId = sid && (await ctx.db.get(sid)) ? (sid as Id<'sessions'>) : undefined;
    }
    if (before.sessionId) touched.push(before.sessionId);
    if (cur) await ctx.db.replace(cur._id, before);
    else remap[e.id] = await ctx.db.insert('tasks', before);
  }
  await scheduleMirror(ctx, touched, gone);
  return { remap };
}
