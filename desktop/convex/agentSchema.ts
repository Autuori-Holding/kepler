// Kepler Agent's tables: chats, their messages (a reply's change cards live on it), saved playbooks, and what Settings ›
// Kepler Agent adds to every run: standing instructions and skills (convex/agentGuidance.ts).
import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { reasoningMode } from './integrationsSchema';
import { undoEntry } from './validators';

export const changeLine = v.object({
  key: v.string(),
  task: v.optional(v.string()),
  label: v.optional(v.string()),
  text: v.string(),
  from: v.optional(v.string()),
  to: v.optional(v.string()),
  when: v.optional(v.string()),
  plus: v.optional(v.boolean()),
  sub: v.optional(v.boolean()),
});

export const playbookFields = {
  name: v.string(),
  instructions: v.string(),
  steps: v.array(v.object({ text: v.string(), offsetDays: v.number(), labels: v.optional(v.array(v.string())) })),
  createdAt: v.number(),
  updatedAt: v.number(),
};

/**
 * Text the agent wrote: a reply for an Inbox item's reply box or a question for the agent or Capy, which the user sends
 * themselves, or a new Slack message with the channel or person it resolved to (`target`), which posts only when the
 * user presses Send on its card, and once sent, where it landed (`sent`), or a call to a connected source's tool that
 * runs only when the user presses Run (`run`; `text` is its arguments, and `result` what the tool answered).
 */
export const agentDraft = v.object({
  item: v.optional(v.string()),
  provider: v.optional(v.string()),
  to: v.string(),
  text: v.string(),
  target: v.optional(v.object({ kind: v.union(v.literal('channel'), v.literal('person')), id: v.string() })),
  sent: v.optional(v.object({ channel: v.string(), ts: v.string(), permalink: v.optional(v.string()) })),
  /** A Slack card's Send or a tool card's Run: the app passes it back to agent:sendSlackCard or agent:runToolCard; the model never sees it. */
  sendKey: v.optional(v.string()),
  run: v.optional(v.object({ source: v.string(), tool: v.string(), result: v.optional(v.string()) })),
  /** A hand-off (handToCaptain): the Captain it goes to, the name the routing Captain was asked to pass it to, and when Capy took it. */
  captain: v.optional(v.object({ id: v.string(), name: v.string(), via: v.optional(v.string()), sentAt: v.optional(v.number()) })),
});

/**
 * A card: what the agent changed (applied, with its undo), wants to change (proposed, with the calls Apply runs),
 * drafted (a reply or handoff that only the user sends, a Slack message waiting on Send, a source tool call waiting
 * on Run, or a brief for a Captain waiting on Send), or sent (a Slack message Kepler posted as the user, undone once
 * deleted from Slack; a tool call that ran; or a brief handed to a Captain).
 */
export const agentCard = v.object({
  id: v.string(),
  kind: v.union(v.literal('edit'), v.literal('delete'), v.literal('reply'), v.literal('handoff'), v.literal('slack'), v.literal('tool')),
  state: v.union(v.literal('applied'), v.literal('proposed'), v.literal('discarded'), v.literal('undone'), v.literal('drafted'), v.literal('sent')),
  lines: v.array(changeLine),
  /** The validated tool calls, as the model sent them; Apply plans them again against the data as it is then. */
  calls: v.array(v.object({ tool: v.string(), args: v.any() })),
  undo: v.optional(v.array(undoEntry)),
  playbooks: v.optional(v.array(v.object({ id: v.string(), before: v.union(v.null(), v.object(playbookFields)) }))),
  /** Inbox items this card linked to the tasks it made, and the task each was linked to before. */
  links: v.optional(v.array(v.object({ item: v.string(), before: v.optional(v.string()) }))),
  draft: v.optional(agentDraft),
  error: v.optional(v.string()),
  /** How many of the reply's steps came before this card, so the apps list it where it happened among them. */
  after: v.optional(v.number()),
  /** When you pressed Apply on this proposal. A change the agent made straight away has none. */
  appliedAt: v.optional(v.number()),
});

export const agentContext = v.object({
  kind: v.union(v.literal('task'), v.literal('tasks'), v.literal('project'), v.literal('inbox'), v.literal('item'), v.literal('view')),
  label: v.string(),
  ids: v.optional(v.array(v.string())),
});

/** What a reply ran with from Settings › Kepler Agent: the levels of standing instructions it had and the skills it loaded. */
export const agentApplied = v.object({
  instructions: v.array(v.object({ scope: v.union(v.literal('workspace'), v.literal('personal')), updatedAt: v.optional(v.number()), isDefault: v.optional(v.boolean()) })),
  skills: v.array(v.string()),
});

/** A skill (src/shared/agentGuidance.ts): its SKILL.md's name, description and body, and the text files it carries. */
export const skillFields = {
  name: v.string(),
  description: v.string(),
  body: v.string(),
  files: v.optional(v.array(v.object({ path: v.string(), text: v.string() }))),
  enabled: v.boolean(),
  createdAt: v.number(),
  updatedAt: v.number(),
};

export const sourceLink = v.object({ kind: v.union(v.literal('task'), v.literal('project'), v.literal('item'), v.literal('url')), id: v.string(), label: v.string() });

export const agentTables = {
  agentChats: defineTable({
    title: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    /** The model this chat runs on (convex/models.ts AgentPick), as it started; none follows Settings › Chats. */
    model: v.optional(v.object({ provider: v.string(), kind: v.string(), model: v.string() })),
    /** A plain chat with a model in Agents › Chats (convex/plainChats.ts), with no tools; Kepler Agent's own chats leave it out. */
    plain: v.optional(v.boolean()),
    /** A plain chat's reasoning effort, from its composer or Settings › Chats' default; none runs at the provider's own. */
    reasoning: v.optional(reasoningMode),
    /** A plain chat: when you last opened it or sent in it, so a reply that ends after it shows as unread (or failed) in the Agents lists. */
    readAt: v.optional(v.number()),
    /** A plain chat: the doneAt of the newest reply a notification went out for (push.ts, src/main/notify.ts), so each reply notifies once. */
    notifiedAt: v.optional(v.number()),
  }).index('by_updated', ['updatedAt']),
  agentMessages: defineTable({
    chatId: v.id('agentChats'),
    role: v.union(v.literal('user'), v.literal('assistant')),
    text: v.string(),
    status: v.union(v.literal('working'), v.literal('done'), v.literal('error')),
    /** What the agent read or did on the way, shown above its reply ("Found YJ-27"). */
    steps: v.array(v.string()),
    cards: v.array(agentCard),
    choices: v.optional(v.array(v.string())),
    sources: v.optional(v.array(sourceLink)),
    context: v.optional(agentContext),
    today: v.optional(v.string()),
    timezone: v.optional(v.string()),
    /** The sending device's language (src/shared/i18n), which Kepler Agent answers in. */
    language: v.optional(v.string()),
    /** When the reply finished, so the apps can say how long it worked. */
    doneAt: v.optional(v.number()),
    /** The user stopped it before it answered. */
    stopped: v.optional(v.boolean()),
    /** On a reply: its scheduled run (plainChats.run or agent.run), so a reply whose run ended without finishing it counts as stalled (convex/turns.ts). */
    runId: v.optional(v.id('_scheduled_functions')),
    /** On a reply: it stalled (its run ended without finishing it, or it outlived TURN_LEASE_MS), so it was ended as an error. */
    stalled: v.optional(v.boolean()),
    /** On a reply: it read text from outside Kepler (Inbox, docs, a tool's answer), so later turns ask before outbound tools too. */
    untrusted: v.optional(v.boolean()),
    /** On a reply: the standing instructions and skills it ran with, for its Applied note. */
    applied: v.optional(agentApplied),
    /** On the user's message: the id the app sent it under, so a send it repeats (a relaunch, Retry) never makes a second turn. */
    requestId: v.optional(v.string()),
    /** On your message in a plain chat: its images and PDFs, in Convex storage (src/shared/chatFiles.ts). */
    files: v.optional(v.array(v.object({ storageId: v.id('_storage'), name: v.string(), type: v.string(), bytes: v.number() }))),
    createdAt: v.number(),
  }).index('by_chat', ['chatId']).index('by_request', ['requestId']),
  playbooks: defineTable(playbookFields).index('by_name', ['name']),
  /** Standing instructions, one row per level that was edited; a workspace with no row uses the built-in default. */
  agentInstructions: defineTable({ scope: v.union(v.literal('workspace'), v.literal('personal')), text: v.string(), updatedAt: v.number() }).index('by_scope', ['scope']),
  agentSkills: defineTable(skillFields).index('by_name', ['name']),
};
