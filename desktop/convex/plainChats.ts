// Agents › Chats: a plain conversation with a model, like ChatGPT or Claude, for quick questions. It has nothing from
// Kepler in it, so it can't read or change tasks, the calendar or the Inbox, but it can search the web and read pages
// (convex/webSearch.ts) while a Firecrawl key is set and web search is on, on every model: its calls show as the reply's
// steps and the pages its answer cites as its sources. A plain chat is an agentChats row
// marked `plain` (Kepler Agent's own chats leave it out) with its messages in agentMessages, and it runs on the model its
// new chat picked (agentChats.model), or Settings › Chats' default when that one's key is gone, at the reasoning effort its
// composer shows (agentChats.reasoning), which the provider gets in its own field (providers/models.ts generate). Your
// messages can carry images and PDFs (src/shared/chatFiles.ts) when that model reads them: they upload to Convex storage
// first, and each reply sends the chat's newest ones again within CHAT_FILES_MAX.
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import { internalAction, internalQuery, type QueryCtx } from './_generated/server';
import { nudgePush } from './push';
import type { Doc } from './_generated/dataModel';
import { generate, type ChatTurn } from './ai';
import { webTools } from './webSearch';
import { chatReply, webOffPrompt, webOnPrompt } from '../src/shared/webSearch';
import { endStalled, stalled, startTurn } from './turns';
import { reasoningMode } from './integrationsSchema';
import { userMutation, userQuery } from './lib';
import { chatRuns, defaultReasoning, makePick, type AgentPick } from './models';
import type { TurnFile } from './providers/models';
import { CHAT_FILES_MAX, chatFileRefusal, chatTakes } from '../src/shared/chatFiles';
import { mediaTypeOf, UPLOAD_MAX } from '../src/shared/uploads';

/** How many earlier messages a reply sees. */
const HISTORY = 40;

/** The system prompt: the date, the chat's limits, and what it can do on the web (src/shared/webSearch.ts). */
export const system = (today: string, timezone: string, web: string) =>
  `You are a helpful assistant. Today is ${today} (${timezone}). Answer in clear, short Markdown. This is a plain chat: you can't see or change anything in the person's apps, so if they ask about their own tasks, calendar or inbox, say that Kepler Agent (⌘J) can help with those. ${web}`;

/** The newest reply's first line, as the Agents rows and a notification show it. */
const firstLine = (text: string) => (text.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 160);

/**
 * The 60 newest plain chats, each with `working` while its last reply is going, `stalled` when that reply's run ended
 * without finishing it and the server hasn't ended it yet (convex/turns.ts; `working` is false then), `repliedAt` once it
 * finished and `failed` when that was an error, `readAt` (src/shared/agentsPanel.ts plainChatState), its newest reply's first line,
 * its model and its effort. The list, the counters (attention.ts) and the pushes (push.ts) all read it.
 */
export async function plainRows(ctx: QueryCtx) {
  return Promise.all((await ctx.db.query('agentChats').withIndex('by_updated').order('desc').filter((q) => q.eq(q.field('plain'), true)).take(60)).map(async (c) => {
    const last = await ctx.db.query('agentMessages').withIndex('by_chat', (q) => q.eq('chatId', c._id)).order('desc').first();
    const dead = !!last && (await stalled(ctx, last)), working = last?.status === 'working' && !dead;
    const replied = last?.role === 'assistant' && !working && !dead ? last : undefined;
    const repliedAt = replied ? replied.doneAt ?? replied.createdAt : undefined;
    const line = replied ? firstLine(replied.text) : '';
    return { _id: c._id, title: c.title, updatedAt: c.updatedAt, working, ...(dead ? { stalled: true } : {}), ...(repliedAt ? { repliedAt } : {}), ...(replied?.status === 'error' ? { failed: true } : {}), ...(c.readAt ? { readAt: c.readAt } : {}), ...(line ? { line } : {}), ...(c.model ? { model: { provider: c.model.provider, model: c.model.model } } : {}), ...(c.reasoning ? { reasoning: c.reasoning } : {}) };
  }));
}

export const list = userQuery({
  args: {},
  handler: async (ctx) => plainRows(ctx),
});

/** Marks a plain chat read: opening it clears its unread dot or failed badge on every device, and takes its notification down. */
export const read = userMutation({
  args: { chatId: v.string() },
  handler: async (ctx, { chatId }) => {
    const id = ctx.db.normalizeId('agentChats', chatId), row = id && (await ctx.db.get(id));
    if (!id || !row?.plain) return null;
    await ctx.db.patch(id, { readAt: Date.now() });
    await nudgePush(ctx);
    return null;
  },
});

/** A one-time URL the app POSTs an attachment to; its answer's storageId goes with send. */
export const uploadUrl = userMutation({
  args: {},
  handler: async (ctx) => ctx.storage.generateUploadUrl(),
});

/**
 * Adds your message and a reply that fills in when the model answers. No chatId starts a chat, on `model` when the new
 * chat picked one. `reasoning` is the effort the composer shows, kept on the chat; a new chat without one starts at
 * Settings › Chats' default. A requestId already here answers with the turn it made, so a resend never asks twice.
 * `files` are uploaded attachments, refused unless the model the chat runs on reads each one.
 */
export const send = userMutation({
  args: { chatId: v.optional(v.string()), text: v.string(), today: v.string(), timezone: v.string(), requestId: v.optional(v.string()), model: v.optional(v.object({ provider: v.string(), model: v.string() })), reasoning: v.optional(reasoningMode), files: v.optional(v.array(v.object({ storageId: v.id('_storage'), name: v.string() }))) },
  handler: async (ctx, { chatId, text, today, timezone, requestId, model, reasoning, files = [] }) => {
    if (requestId) {
      const had = await ctx.db.query('agentMessages').withIndex('by_request', (q) => q.eq('requestId', requestId)).first();
      if (had) {
        const reply = await ctx.db.query('agentMessages').withIndex('by_chat', (q) => q.eq('chatId', had.chatId)).filter((q) => q.and(q.eq(q.field('role'), 'assistant'), q.gt(q.field('_creationTime'), had._creationTime))).first();
        return { chatId: had.chatId as string, messageId: (reply?._id ?? had._id) as string };
      }
    }
    const body = text.trim();
    if (!body && !files.length) throw new ConvexError('Type a message');
    if (body.length > 20000) throw new ConvexError('That message is too long');
    if (files.length > UPLOAD_MAX) throw new ConvexError(`Attach at most ${UPLOAD_MAX} files to one message`);
    const now = Date.now();
    let chat = chatId ? ctx.db.normalizeId('agentChats', chatId) : null;
    const row = chat ? await ctx.db.get(chat) : null;
    if (chat && !row?.plain) throw new ConvexError('That chat was deleted');
    const pick = row ? (row.model as AgentPick | undefined) : model ? await makePick(ctx, model.provider, model.model) : null;
    const attached: NonNullable<Doc<'agentMessages'>['files']> = [];
    if (files.length) {
      const runs = await chatRuns(ctx, pick), takes = runs ? chatTakes(runs.kind, runs.model) : [];
      for (const f of files) {
        const meta = await ctx.db.system.get(f.storageId);
        if (!meta) throw new ConvexError(`${f.name} didn’t upload. Attach it again.`);
        const type = meta.contentType || mediaTypeOf({ name: f.name }), why = chatFileRefusal(takes, { name: f.name, type, size: meta.size });
        if (why) throw new ConvexError(why);
        attached.push({ storageId: f.storageId, name: f.name, type, bytes: meta.size });
      }
      if (attached.reduce((n, f) => n + f.bytes, 0) > CHAT_FILES_MAX) throw new ConvexError(`One message’s files can add up to ${CHAT_FILES_MAX / 1024 / 1024} MB`);
    }
    if (chat) {
      const last = await ctx.db.query('agentMessages').withIndex('by_chat', (q) => q.eq('chatId', chat!)).order('desc').first();
      if (last?.status === 'working') {
        if (!(await stalled(ctx, last))) throw new ConvexError('Still answering');
        await endStalled(ctx, last);
      }
      await ctx.db.patch(chat, { updatedAt: now, readAt: now, ...(reasoning ? { reasoning } : {}) });
    } else {
      const effort = reasoning ?? (await defaultReasoning(ctx));
      chat = await ctx.db.insert('agentChats', { title: (body || files[0]!.name).replace(/\s+/g, ' ').slice(0, 60), createdAt: now, updatedAt: now, readAt: now, plain: true, ...(pick ? { model: pick } : {}), ...(effort ? { reasoning: effort } : {}) });
    }
    await ctx.db.insert('agentMessages', { chatId: chat, role: 'user', text: body, status: 'done', steps: [], cards: [], ...(attached.length ? { files: attached } : {}), ...(requestId ? { requestId } : {}), createdAt: now });
    const reply = await ctx.db.insert('agentMessages', { chatId: chat, role: 'assistant', text: '', status: 'working', steps: [], cards: [], today, timezone, createdAt: now + 1 });
    await startTurn(ctx, reply, internal.plainChats.run);
    return { chatId: chat as string, messageId: reply as string };
  },
});

/** Sets a plain chat's effort from its composer; its next reply runs at it. */
export const setReasoning = userMutation({
  args: { chatId: v.string(), reasoning: reasoningMode },
  handler: async (ctx, { chatId, reasoning }) => {
    const id = ctx.db.normalizeId('agentChats', chatId), row = id && (await ctx.db.get(id));
    if (!id || !row?.plain) throw new ConvexError('That chat was deleted');
    if (row.reasoning !== reasoning) await ctx.db.patch(id, { reasoning });
  },
});

export const turn = internalQuery({
  args: { messageId: v.id('agentMessages') },
  handler: async (ctx, { messageId }) => {
    const reply = await ctx.db.get(messageId);
    if (!reply || reply.status !== 'working') return null;
    const all = await ctx.db.query('agentMessages').withIndex('by_chat', (q) => q.eq('chatId', reply.chatId)).collect();
    const before = all.slice(0, all.findIndex((m) => m._id === messageId)).filter((m) => m.text.trim() || m.files?.length).slice(-HISTORY);
    const chat = await ctx.db.get(reply.chatId);
    return { chatId: reply.chatId, today: reply.today ?? '', timezone: reply.timezone ?? 'UTC', ...(chat?.reasoning ? { reasoning: chat.reasoning } : {}), before: before.map((m) => ({ role: m.role, text: m.text, files: m.files ?? [] })) };
  },
});

function base64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const run = internalAction({
  args: { messageId: v.id('agentMessages') },
  handler: async (ctx, { messageId }) => {
    const t = await ctx.runQuery(internal.plainChats.turn, { messageId });
    if (!t) return;
    const end = (text: string, status: 'done' | 'error', sources: { kind: 'url'; id: string; label: string }[] = []) => ctx.runMutation(internal.agent.finish, { messageId, text, status, ...(sources.length ? { sources } : {}) });
    try {
      let room = CHAT_FILES_MAX;
      const sent = new Set<string>();
      for (const m of [...t.before].reverse()) for (const f of m.files) if (f.bytes <= room) (room -= f.bytes), sent.add(f.storageId);
      const turns = await Promise.all(t.before.map(async (m): Promise<ChatTurn> => {
        const files: TurnFile[] = [], left: string[] = [];
        for (const f of m.files) {
          const blob = sent.has(f.storageId) ? await ctx.storage.get(f.storageId) : null;
          if (blob) files.push({ type: f.type, name: f.name, data: base64(await blob.arrayBuffer()) });
          else left.push(f.name);
        }
        const content = [m.text, left.length ? `(Attached ${left.join(', ')} earlier, not sent again with this message.)` : ''].filter(Boolean).join('\n\n');
        return { role: m.role, content, ...(files.length ? { files } : {}) };
      }));
      const web = await webTools(ctx, messageId);
      const messages: ChatTurn[] = [{ role: 'system', content: system(t.today, t.timezone, 'kit' in web ? webOnPrompt(t.today) : webOffPrompt(web.off)) }, ...turns];
      const r = await generate(ctx, messages, t.reasoning ? { effort: t.reasoning } : {}, { chat: t.chatId }, 'kit' in web ? web.kit : undefined);
      if (!r) return void (await end('This chat needs a model. Connect one in Settings › Chats, then ask again.', 'error'));
      const raw = r.text?.trim() ?? '', text = chatReply(raw);
      await end(text || (raw ? 'I didn’t get an answer back. Try again?' : 'The model sent back an empty answer.'), text ? 'done' : 'error', text && 'kit' in web ? web.sources(text) : []);
    } catch (e) {
      await end(e instanceof Error ? e.message : String(e), 'error');
    }
  },
});
