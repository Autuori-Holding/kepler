// A reply's turn: one scheduled action (plainChats.run for a plain chat, agent.run for Kepler Agent) that runs on the
// server, so leaving the chat, closing the window or switching tabs never stops it. A run that ends without finishing its
// reply (a crash outside its own error handling, a deploy, Convex's ten-minute action limit) would leave the reply
// working for good, and every later message in that chat refused as still answering. So each reply keeps its run's id
// and counts as stalled once that run is no longer pending or running (a reply with no run on record, once it outlives
// TURN_LEASE_MS, src/shared/turnLease.ts). A stalled reply reads as ended at once in what the apps read (agent.messages,
// agent.chats, plainChats.list), and is ended as an error by the next message sent in its chat, or by the check that
// runs TURN_LEASE_MS after it started, past Convex's ten-minute limit, by when any run has ended one way or the other.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalMutation, type MutationCtx, type QueryCtx } from './_generated/server';
import type { FunctionReference } from 'convex/server';
import { TURN_LEASE_MS, turnStalled } from '../src/shared/turnLease';

/** What a stalled reply that had no words yet says. */
export const STALLED_TEXT = 'This reply stopped before it finished. Ask again?';

/**
 * Whether a working reply has stalled: its run is no longer pending or running, yet the reply never finished. A reply
 * with no run on record (one sent before runs were kept, or whose job row is gone) has stalled once it is past its lease.
 */
export async function stalled(ctx: QueryCtx, m: Doc<'agentMessages'>, now = Date.now()): Promise<boolean> {
  if (m.status !== 'working') return false;
  const job = m.runId ? await ctx.db.system.get(m.runId) : null;
  if (job) return job.state.kind !== 'pending' && job.state.kind !== 'inProgress';
  return turnStalled(m, now);
}

/** A reply as the apps read it: a stalled one already reads as ended, before the server has written that. */
export const asRead = (m: Doc<'agentMessages'>, isStalled: boolean): Doc<'agentMessages'> => (isStalled ? { ...m, status: 'error', stalled: true, text: m.text.trim() ? m.text : STALLED_TEXT } : m);

/** Ends a stalled reply as an error, keeping the steps and words it had. */
export async function endStalled(ctx: MutationCtx, m: Doc<'agentMessages'>): Promise<void> {
  const now = Date.now();
  await ctx.db.patch(m._id, { status: 'error', stalled: true, doneAt: now, ...(m.text.trim() ? {} : { text: STALLED_TEXT }) });
  await ctx.db.patch(m.chatId, { updatedAt: now });
}

/** Schedules a reply's run, keeps its id on the reply, and schedules the check that ends the reply if the run never does. */
export async function startTurn(ctx: MutationCtx, reply: Id<'agentMessages'>, run: FunctionReference<'action', 'internal', { messageId: Id<'agentMessages'> }>): Promise<void> {
  const runId = await ctx.scheduler.runAfter(0, run, { messageId: reply });
  await ctx.db.patch(reply, { runId });
  await ctx.scheduler.runAfter(TURN_LEASE_MS + 1000, internal.turns.reap, { messageId: reply });
}

/** Ends the reply if it stalled; a reply that finished, or whose run is still going, is left alone. */
export const reap = internalMutation({
  args: { messageId: v.id('agentMessages') },
  handler: async (ctx, { messageId }) => {
    const m = await ctx.db.get(messageId);
    if (m && (await stalled(ctx, m))) await endStalled(ctx, m);
  },
});
