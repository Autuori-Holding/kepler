// Task drafts written by a model from an Inbox item or a document excerpt: a short title and a few lines of what's
// needed, instead of the text copied verbatim. Runs on the model connected in Settings › Chats (convex/models.ts), or
// on the overlay's model (convex/overlay.ts) with the agent connection's own token when none is active; with neither,
// returns null and the app falls back to its plain draft.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalQuery, type ActionCtx } from './_generated/server';
import { accessToken } from './integrations';
import { userAction } from './lib';
import { isLang, LANGUAGE_ENGLISH } from '../src/shared/i18n';
import { HOUSE, openEndpoint } from './models';
import { convexOverlay } from './overlay';
import { slack } from './providers';
import * as models from './providers/models';
import type { ChatTurn, GenerateOptions, Generated, ToolKit } from './providers/models';
import type { SlackMeta } from './providers/slack';
import { CANVAS } from '../src/shared/canvasAgent';

/** `aiDraft` is set when a Claude model wrote it, so the task can say so. */
export interface AiTaskDraft { title: string; notes: string; due?: string; subtasks?: string[]; aiDraft?: 'claude' }

const SUBTASKS = `- subtasks: 0 to 5 concrete steps, each imperative and at most 8 words, only when the task has distinct parts someone would tick off separately. An atomic task (one reply, one fix, one review) gets []. Never restate the title as a step.`;

const SYSTEM = `You turn a Slack or Asana message into a task for the person it was sent to.
Reply with JSON only: {"title": string, "notes": string, "due": string | null, "subtasks": string[]}.
- title: what they need to do, imperative, at most 8 words, no names unless essential, no trailing period.
- notes: 1 to 3 short plain lines of the specifics needed to do it (what, where, constraints). No greetings, no restating the title, no markdown headings or bullets.
- due: YYYY-MM-DD only when the messages state or clearly imply a deadline, else null.
${SUBTASKS}
If the message asks for nothing (thanks, FYI, approval), the task is to follow up on what it refers to.`;

const EXCERPT = `You turn a passage someone selected in their own document into a task for them.
Reply with JSON only: {"title": string, "notes": string, "due": string | null, "subtasks": string[]}.
- title: what they need to do about the passage, imperative, at most 8 words, no trailing period.
- notes: 1 to 3 short plain lines of the specifics from the passage needed to do it. No restating the title, no markdown headings or bullets. Empty when the title says it all.
- due: YYYY-MM-DD only when the passage states or clearly implies a deadline, else null.
${SUBTASKS}
If the passage is a note or a fact rather than an action, the task is to act on or follow up on it.`;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The agent connection whose token the overlay's model runs on, or null when the agent isn't connected. */
export const canvasConnection = internalQuery({
  args: {},
  handler: async (ctx): Promise<Doc<'connections'> | null> =>
    ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).first(),
});

export type { ChatTurn };

/**
 * One reply from the active model provider: its text, whether a Claude model wrote it, and its cost when known. With
 * no provider active it is the overlay's model on the agent connection's token, and null without either. `use: 'agent'`
 * runs on Kepler Agent's model for that chat (its own pick, else Settings › Chats' default); everything else, task drafts
 * and Captain summaries, on Settings › Chats' default too. `tools` (a plain chat's web tools) run as the provider's own
 * tool calls, or on the text protocol (models.textTools) for the house model and a server that refuses tool calls.
 */
export async function generate(ctx: ActionCtx, messages: ChatTurn[], options: GenerateOptions = {}, use?: 'agent' | { chat: Id<'agentChats'> }, tools?: ToolKit): Promise<Generated | null> {
  const pick = use ? await ctx.runQuery(internal.models.agentEndpoint, typeof use === 'object' ? { chatId: use.chat } : {}) : await ctx.runQuery(internal.models.backgroundEndpoint, {});
  const house = pick?.kind === HOUSE ? pick : null;
  const row = pick?.kind === HOUSE ? null : pick ?? (await ctx.runQuery(internal.models.activeEndpoint, {}));
  if (row) {
    const e = await openEndpoint(row);
    try {
      return await models.generate(e, messages, options, tools);
    } catch (err) {
      if (!(err instanceof models.ToolsRefused) || !tools) throw err;
      return (await models.textTools((m) => models.generate(e, m, options), messages, tools))!;
    }
  }
  const fallback = convexOverlay.model;
  const c = fallback && (await ctx.runQuery(internal.ai.canvasConnection, {}));
  if (!c) return null;
  const token = await accessToken(ctx, c), opts = house ? { ...options, model: house.model } : options;
  const ask = (m: ChatTurn[]) => fallback.generate(token, models.textOnly(m), opts);
  return tools ? models.textTools(ask, messages, tools) : ask(messages);
}

/** A task draft's prompt with its language line: the sending device's language, from an app that sends one. */
const withLanguage = (system: string, language: string | undefined): string => (isLang(language) && language !== 'en' ? `${system}\nWrite the title, notes and subtasks in ${LANGUAGE_ENGLISH[language]}.` : system);

const complete = (ctx: ActionCtx, system: string, prompt: string) => generate(ctx, [{ role: 'system', content: system }, { role: 'user', content: prompt }]);

/** The draft in a model's reply, or null when it has no usable title. */
export function readDraft(reply: { text: string | null; claude: boolean } | null): AiTaskDraft | null {
  const json = reply?.text && /\{[\s\S]*\}/.exec(reply.text)?.[0];
  if (!json) return null;
  let out: { title?: unknown; notes?: unknown; due?: unknown; subtasks?: unknown };
  try {
    out = JSON.parse(json);
  } catch {
    return null;
  }
  const title = typeof out.title === 'string' ? out.title.trim().replace(/\.$/, '') : '';
  if (!title) return null;
  const subtasks = [...new Set((Array.isArray(out.subtasks) ? out.subtasks : []).filter((x): x is string => typeof x === 'string').map((x) => clip(x.trim().replace(/\.$/, ''), 120)).filter((x) => x && x.toLowerCase() !== title.toLowerCase()))].slice(0, 5);
  return {
    title,
    notes: typeof out.notes === 'string' ? out.notes.trim() : '',
    ...(typeof out.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(out.due) ? { due: out.due } : {}),
    ...(subtasks.length ? { subtasks } : {}),
    ...(reply?.claude ? { aiDraft: 'claude' as const } : {}),
  };
}

/** Drafts a task from an Inbox item, or from one message (`ts`) of its Slack conversation. Null without a model. */
export const draftTask = userAction({
  args: { id: v.string(), ts: v.optional(v.string()), today: v.string(), language: v.optional(v.string()) },
  handler: async (ctx, { id, ts, today, language }): Promise<AiTaskDraft | null> => {
    const item = await ctx.runQuery(internal.inbox.get, { id });
    if (!item) return null;
    const lines: string[] = [];
    let focus = `${item.author}: ${item.body || item.title}`;
    if (item.provider === 'slack') {
      const c = await ctx.runQuery(internal.integrations.getConnection, { id: item.connectionId });
      const to = slack.replyTarget(item.externalId, item.url);
      if (c && to) {
        const meta = c.meta as SlackMeta | undefined, token = await accessToken(ctx, c);
        const s = slack.direct(token);
        const raw = await (item.kind === 'dm' && !to.threadTs
          ? slack.history(s, to.channel, meta?.users ?? {}, meta?.userId)
          : slack.thread(s, { channel: to.channel, threadTs: to.threadTs ?? '' }, meta?.users ?? {}, meta?.userId)).catch(() => null);
        const messages = raw?.messages ?? [];
        const own = ts ?? (item.kind === 'dm' ? messages[messages.length - 1]?.ts : slack.messageTs(item.externalId));
        const at = Math.max(0, messages.findIndex((m) => m.ts === own));
        const target = messages[at];
        if (target) focus = `${target.author}: ${target.text}`;
        for (const m of messages.slice(Math.max(0, at - 12), at + 4)) if (m !== target) lines.push(`${m.mine ? 'Me' : m.author}: ${clip(m.text, 600)}`);
      }
    } else {
      lines.push(`Asana task: ${item.title}${item.due ? ` (due ${item.due})` : ''}`);
      for (const c of item.comments ?? []) lines.push(`${c.author}: ${clip(c.text, 600)}`);
    }
    const prompt = [
      `Today is ${today}. Where: ${item.context}.`,
      lines.length ? `Conversation for context:\n${lines.join('\n')}` : '',
      `Make the task from this message:\n${clip(focus, 2000)}`,
    ].filter(Boolean).join('\n\n');
    return readDraft(await complete(ctx, withLanguage(SYSTEM, language), prompt));
  },
});

/** Drafts a task from text selected in a document. Null without a model. */
export const draftFromText = userAction({
  args: { text: v.string(), docTitle: v.string(), today: v.string(), language: v.optional(v.string()) },
  handler: async (ctx, { text, docTitle, today, language }): Promise<AiTaskDraft | null> => {
    if (!text.trim()) return null;
    const prompt = [`Today is ${today}. Document: ${clip(docTitle.trim() || 'Untitled', 200)}.`, `Make the task from this passage:\n${clip(text.trim(), 4000)}`].join('\n\n');
    return readDraft(await complete(ctx, withLanguage(EXCERPT, language), prompt));
  },
});
