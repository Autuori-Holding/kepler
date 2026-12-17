// New agents panel (beta): plain Capy chats, and making a conversation an agent. Every new conversation starts as a
// chat: a Capy thread Kepler started (POST /threads), kept here so the panel can list it, since Capy's own thread list
// holds every thread you have. It becomes an agent through "Make this an agent", which Capy's API can't do in place
// (Capy's Promote to Captain is in its app only): Kepler creates a Captain with the name, the instructions as its brief and
// the model (POST /captains), and moves the chat into its crew (POST /captains/{id}/crew), so its history stays
// one click away. The Captain's crew threads use its model in Capy, which is how they inherit the agent's default.
import { ConvexError, v } from 'convex/values';
import { agentBrief, stillArchived, type CapyChat } from '../src/shared/agentsPanel';
import type { ModelChoice } from '../src/shared/capyModels';
import { internal } from './_generated/api';
import { internalMutation, internalQuery, type ActionCtx } from './_generated/server';
import { capyRequest, transcript, type CapyConn } from './adapters/capy';
import { capyAction } from './capy';
import { saveDefault } from './capyModels';
import { modelChoice } from './integrationsSchema';
import { userMutation, userQuery } from './lib';

/** A thread as GET /threads/{id} gives it, as far as a chat row reads. */
type RawThread = { id: string; title?: string | null; status: string; archived: boolean; needsYou?: boolean; hasUnreads: boolean; lastActivityAt?: string | null; createdAt: string; captain?: { id: string } | null };

const REQUEST_ID = /^[\w-]{1,100}$/;
/** How many of your newest chats a refresh rereads from Capy; older ones keep what they last said. */
export const REFRESH_CHATS = 25;
/** How many transcript events a refresh reads back for a chat that moved on, to find its newest message. */
const LINE_ROWS = 12;

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200);

/** The Capy project new chats and agents go in: the one you picked in Settings, else Capy's first. */
async function projectOf(ctx: ActionCtx, conn: CapyConn): Promise<string> {
  const picked = await ctx.runQuery(internal.capyChats.project, {});
  if (picked) return picked;
  const { items } = await capyRequest<{ items: { id: string }[] }>(conn, '/projects');
  if (!items[0]) throw new ConvexError('Capy has no project to start a chat in');
  return items[0].id;
}

const modelBody = (model: ModelChoice | undefined) => (model ? { model: { modelId: model.modelId, ...(model.reasoningMode ? { reasoningMode: model.reasoningMode } : {}), ...(model.modes ? { modes: model.modes } : {}) } } : {});

export const project = internalQuery({
  args: {},
  handler: async (ctx): Promise<string | null> => (await ctx.db.query('agentDefaults').withIndex('by_key', (q) => q.eq('key', 'project')).unique())?.projectId ?? null,
});

/**
 * Your chats, newest first, leaving out the ones you made agents and the ones archived in Capy. One you archived in Kepler
 * comes with `archived`, so the panel's Archived count and list read the same rows as Chats.
 */
export const list = userQuery({
  args: {},
  handler: async (ctx): Promise<CapyChat[]> =>
    (await ctx.db.query('capyChats').collect())
      .filter((c) => !c.captainId && !c.archived)
      .map(({ _id, _creationTime, captainId: _c, archived: _a, lineAt: _l, archivedAt, ...c }) => ({ ...c, ...(stillArchived({ archivedAt, lastActivityAt: c.lastActivityAt }) ? { archived: true } : {}) }))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
});

const rowOf = (t: RawThread) => ({
  id: t.id,
  title: t.title?.trim() || 'New chat',
  status: t.archived ? 'archived' : t.status,
  needsYou: !!t.needsYou,
  unread: t.hasUnreads,
  lastActivityAt: Date.parse(t.lastActivityAt ?? '') || Date.parse(t.createdAt) || Date.now(),
  createdAt: Date.parse(t.createdAt) || Date.now(),
  archived: t.archived,
  ...(t.captain?.id ? { captainId: t.captain.id } : {}),
});

/** Starts a chat: a Capy thread with your first message, on the model you picked or the workspace's. */
export const start = capyAction({
  args: { requestId: v.string(), text: v.string(), model: v.optional(modelChoice) },
  handler: async (ctx, { requestId, text, model }, conn): Promise<{ id: string }> => {
    const message = text.trim();
    if (!message) throw new ConvexError('Write something first');
    if (!REQUEST_ID.test(requestId)) throw new ConvexError('That chat lost its request id; try again');
    const projectId = await projectOf(ctx, conn);
    const t = await capyRequest<RawThread>(conn, '/threads', { method: 'POST', body: JSON.stringify({ requestId, projectId, message, ...modelBody(model) }) });
    await ctx.runMutation(internal.capyChats.save, { rows: [{ ...rowOf(t), title: t.title?.trim() || oneLine(message).slice(0, 60), line: oneLine(message) }] });
    return { id: t.id };
  },
});

const chatRow = v.object({ id: v.string(), title: v.string(), status: v.string(), needsYou: v.boolean(), unread: v.boolean(), lastActivityAt: v.number(), createdAt: v.number(), archived: v.boolean(), captainId: v.optional(v.string()), line: v.optional(v.string()) });

/** Writes what Capy said about each chat, only where it changed; a chat Capy moved into a crew stops being a chat. */
export const save = internalMutation({
  args: { rows: v.array(chatRow) },
  handler: async (ctx, { rows }): Promise<null> => {
    for (const r of rows) {
      const old = await ctx.db.query('capyChats').withIndex('by_thread', (q) => q.eq('id', r.id)).unique();
      if (!old) {
        await ctx.db.insert('capyChats', { ...r, ...(r.line ? { lineAt: r.lastActivityAt } : {}) });
        continue;
      }
      const next = { ...r, title: r.title === 'New chat' ? old.title : r.title, archived: r.archived || !!old.archived, captainId: r.captainId ?? old.captainId, line: r.line ?? old.line, lineAt: r.line ? r.lastActivityAt : old.lineAt };
      if ((Object.keys(next) as (keyof typeof next)[]).some((k) => next[k] !== old[k])) await ctx.db.patch(old._id, next);
    }
    return null;
  },
});

export const stored = internalQuery({
  args: {},
  handler: async (ctx) =>
    (await ctx.db.query('capyChats').collect())
      .filter((c) => !c.captainId && !c.archived)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, REFRESH_CHATS)
      .map((c) => ({ id: c.id, lineAt: c.lineAt ?? 0 })),
});

/**
 * Rereads your newest chats from Capy (status, title, needs-you, unread), and for one that moved on since its line was
 * read, its newest message as the row's line. The beta panel asks while it's on screen, at the Captains list's pace
 * (CAPTAINS_REFRESH); nothing polls it otherwise.
 */
export const refresh = capyAction({
  args: {},
  handler: async (ctx, _args, conn): Promise<null> => {
    const chats = await ctx.runQuery(internal.capyChats.stored, {});
    const rows = await Promise.all(chats.map(async (c) => {
      const t = await capyRequest<RawThread>(conn, `/threads/${encodeURIComponent(c.id)}`).catch(() => null);
      if (!t) return null;
      const row = rowOf(t);
      if (row.lastActivityAt <= c.lineAt) return row;
      const page = await transcript(conn, c.id, undefined, LINE_ROWS).catch(() => null);
      const said = page?.items.filter((m) => (m.source === 'assistant' || m.source === 'user') && m.text?.trim()).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      return said ? { ...row, line: oneLine(said.text!) } : row;
    }));
    const found = rows.filter((r) => r !== null);
    if (found.length) await ctx.runMutation(internal.capyChats.save, { rows: found });
    return null;
  },
});

/** Pins or unpins a chat; like a Captain's pin, it moves the row and nothing else. */
export const pin = userMutation({
  args: { id: v.string(), pinned: v.boolean() },
  handler: async (ctx, { id, pinned }): Promise<null> => {
    const row = await ctx.db.query('capyChats').withIndex('by_thread', (q) => q.eq('id', id)).unique();
    if (row) await ctx.db.patch(row._id, { pinnedAt: pinned ? Date.now() : undefined });
    return null;
  },
});

/**
 * Archives a chat in Kepler only, as a Captain's Archive does: Capy keeps the thread as it is, and the chat is back in
 * Chats once it moves on. Archiving unpins it; bringing it back doesn't ask.
 */
export const archive = userMutation({
  args: { id: v.string(), archived: v.boolean() },
  handler: async (ctx, { id, archived }): Promise<null> => {
    const row = await ctx.db.query('capyChats').withIndex('by_thread', (q) => q.eq('id', id)).unique();
    if (row) await ctx.db.patch(row._id, archived ? { archivedAt: Math.max(Date.now(), row.lastActivityAt), pinnedAt: undefined } : { archivedAt: undefined });
    return null;
  },
});

/** Records a new agent: its default model, and the chat it was made from, which is now in its crew and no longer a chat. */
export const agentMade = internalMutation({
  args: { captainId: v.string(), model: v.optional(modelChoice), chatId: v.optional(v.string()) },
  handler: async (ctx, { captainId, model, chatId }): Promise<null> => {
    const row = chatId ? await ctx.db.query('capyChats').withIndex('by_thread', (q) => q.eq('id', chatId)).unique() : null;
    if (row) await ctx.db.patch(row._id, { captainId, pinnedAt: undefined });
    if (model) await saveDefault(ctx, `agent:${captainId}`, { model });
    return null;
  },
});

/**
 * Makes an agent: a Capy Captain named `name`, briefed with `instructions` (its first message, which is how Capy's API
 * takes a Captain's instructions), on `model`, which becomes the agent's default and its crew's. With `chatId` (a Capy
 * chat of yours) the chat joins its crew, so the conversation it came from stays with it; `from` names a chat on another
 * backend (the agent, a local agent) whose link goes in the brief instead, since only Capy threads can join a crew. Answers
 * the Captain's id, and whether the chat joined (Capy refuses a crew move that would change who can see the chat).
 */
export const makeAgent = capyAction({
  args: { requestId: v.string(), name: v.string(), instructions: v.string(), model: v.optional(modelChoice), chatId: v.optional(v.string()), from: v.optional(v.object({ title: v.string(), url: v.string() })) },
  handler: async (ctx, { requestId, name, instructions, model, chatId, from }, conn): Promise<{ captainId: string; joined: boolean }> => {
    if (!REQUEST_ID.test(requestId)) throw new ConvexError('That agent lost its request id; try again');
    const brief = agentBrief({ name, instructions, from: chatId ? 'crew' : (from ?? null) });
    if ('error' in brief) throw new ConvexError(brief.error);
    const projectId = await projectOf(ctx, conn);
    const captain = await capyRequest<{ id: string }>(conn, '/captains', { method: 'POST', body: JSON.stringify({ requestId, projectId, name: name.trim(), brief: brief.text, ...modelBody(model) }) });
    const joined = !chatId
      ? false
      : await capyRequest(conn, `/captains/${encodeURIComponent(captain.id)}/crew`, { method: 'POST', body: JSON.stringify({ threadId: chatId }) }).then(
          () => true,
          (e: unknown) => {
            console.warn(`Kepler: the new agent ${captain.id} couldn't take chat ${chatId} into its crew: ${String(e instanceof ConvexError ? e.data : e)}`);
            return false;
          },
        );
    await ctx.runMutation(internal.capyChats.agentMade, { captainId: captain.id, ...(model ? { model } : {}), ...(joined ? { chatId } : {}) });
    return { captainId: captain.id, joined };
  },
});
