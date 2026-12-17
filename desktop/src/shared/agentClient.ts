// Kepler Agent from the apps: live chats and messages over the app's own Convex client, the calls its cards make,
// and which chat the panel or sheet shows. Desktop and phone render it their own way.
import type { ConvexReactClient } from 'convex/react';
import type { FunctionArgs, FunctionReference, FunctionReturnType } from 'convex/server';
import { useMemo, useSyncExternalStore } from 'react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { AgentContext, ChangeLine } from './agent';
import type { ReasoningMode } from './capyModels';
import { readDraft } from './agents';
import { todayKey } from './time';
import { lang, t } from './i18n';

export interface AgentConn { client: ConvexReactClient }
export type AgentChat = FunctionReturnType<typeof api.agent.chats>[number];
export type AgentMessage = FunctionReturnType<typeof api.agent.messages>[number];
export type AgentCard = AgentMessage['cards'][number];
export type { AgentContext, ChangeLine };

type Store<T> = { subscribe: (l: () => void) => () => void; get: () => T | undefined };
const idle: Store<never> = { subscribe: () => () => undefined, get: () => undefined };

/** A live query as an immutable snapshot for useSyncExternalStore (the React Compiler on the phone needs that). */
function watch<Q extends FunctionReference<'query'>>(conn: AgentConn | null, ref: Q, args: FunctionArgs<Q> | null): Store<FunctionReturnType<Q>> {
  if (!conn || !args) return idle;
  const w = conn.client.watchQuery(ref, args);
  let value: FunctionReturnType<Q> | undefined;
  const read = () => {
    try {
      value = w.localQueryResult() ?? value;
    } catch {
      value = value ?? undefined;
    }
  };
  read();
  return {
    subscribe: (l) => w.onUpdate(() => {
      read();
      l();
    }),
    get: () => value,
  };
}

export function useAgentChats(conn: AgentConn | null): AgentChat[] | undefined {
  const store = useMemo(() => watch(conn, api.agent.chats, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}

export function useAgentMessages(conn: AgentConn | null, chatId: string | null): AgentMessage[] | undefined {
  const store = useMemo(() => watch(conn, api.agent.messages, chatId ? { chatId } : null), [conn, chatId]);
  return useSyncExternalStore(store.subscribe, store.get);
}

export type ModelStatus = FunctionReturnType<typeof api.models.status>;
export type ModelKind = FunctionArgs<typeof api.models.check>['kind'];

/** Which model answers Kepler Agent and the drafts, and every connected provider (never a key). */
export function useModelStatus(conn: AgentConn | null): ModelStatus | undefined {
  const store = useMemo(() => watch(conn, api.models.status, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}

export const modelCheck = (c: AgentConn, kind: ModelKind, apiKey: string, baseUrl?: string) => c.client.action(api.models.check, { kind, apiKey, ...(baseUrl ? { baseUrl } : {}) });
export const modelConnect = (c: AgentConn, kind: ModelKind, apiKey: string, model: string, baseUrl?: string) => c.client.action(api.models.connect, { kind, apiKey, model, ...(baseUrl ? { baseUrl } : {}) });
export const modelRemove = (c: AgentConn, id: string) => c.client.mutation(api.models.remove, { id: id as Id<'modelProviders'> });

export type VoiceStatus = FunctionReturnType<typeof api.voice.status>;

/** What voice input runs on (convex/voice.ts status): its via is null while it isn't set up. Never a key. */
export function useVoiceStatus(conn: AgentConn | null): VoiceStatus | undefined {
  const store = useMemo(() => watch(conn, api.voice.status, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}
export const voiceConnect = (c: AgentConn, apiKey: string) => c.client.action(api.voice.connectElevenLabs, { apiKey });
export const voiceDisconnect = (c: AgentConn) => c.client.mutation(api.voice.disconnectElevenLabs, {});

export type WebSearchStatus = FunctionReturnType<typeof api.webSearch.status>;

/** Whether plain Chats search the web (convex/webSearch.ts status): the Firecrawl key added, the deployment's, the switch. Never a key. */
export function useWebSearch(conn: AgentConn | null): WebSearchStatus | undefined {
  const store = useMemo(() => watch(conn, api.webSearch.status, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}
export const webConnect = (c: AgentConn, apiKey: string) => c.client.action(api.webSearch.connect, { apiKey });
export const webDisconnect = (c: AgentConn) => c.client.mutation(api.webSearch.disconnect, {});
export const webSetEnabled = (c: AgentConn, enabled: boolean) => c.client.mutation(api.webSearch.setEnabled, { enabled });

/** Kepler Agent's own model pick, and whether its key is gone (convex/models.ts agentModel). */
export function useAgentModel(conn: AgentConn | null): FunctionReturnType<typeof api.models.agentModel> | undefined {
  const store = useMemo(() => watch(conn, api.models.agentModel, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}
/** Every model Kepler Agent can pick, from each connected key's own list (calls each provider). */
export const agentModelOptions = (c: AgentConn) => c.client.action(api.models.agentOptions, {});
/** Picks the model new chats start on, and the effort new plain chats start at; null hands it back to the model in use. */
export const agentModelSet = (c: AgentConn, pick: { provider: string; model: string; reasoning?: ReasoningMode } | null) =>
  c.client.mutation(api.models.setAgentModel, pick ? { provider: pick.provider, model: pick.model, ...(pick.reasoning ? { reasoning: pick.reasoning } : {}) } : {});

export type ToolSourcesStatus = FunctionReturnType<typeof api.toolSources.status>;
export type ListedTool = FunctionReturnType<typeof api.toolSources.check>[number];

/** MCP servers Kepler Agent may call (never a token), and the deployment's built-in docs tools with whether they're on. */
export function useToolSources(conn: AgentConn | null): ToolSourcesStatus | undefined {
  const store = useMemo(() => watch(conn, api.toolSources.status, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}

export const toolCheck = (c: AgentConn, url: string, token: string) => c.client.action(api.toolSources.check, { url, token });
/**
 * `auto`: the allowed tools you marked to run without asking; every other call shows a card with Run. Without `tools`
 * the server allows every tool it lists, and the ones safe to run without asking start that way.
 */
export const toolConnect = (c: AgentConn, name: string, url: string, token: string, tools?: string[], auto?: string[]) => c.client.action(api.toolSources.connect, { name, url, token, ...(tools ? { tools } : {}), ...(auto ? { auto } : {}) });
export const toolList = (c: AgentConn, id: string) => c.client.action(api.toolSources.tools, { id: id as Id<'toolSources'> });
export const toolAllow = (c: AgentConn, id: string, tools: string[], auto: string[]) => c.client.action(api.toolSources.setTools, { id: id as Id<'toolSources'>, tools, auto });
/** Switches a server on or off; an off server keeps its token and tools, but Kepler Agent doesn't see it. */
export const toolEnable = (c: AgentConn, id: string, enabled: boolean) => c.client.mutation(api.toolSources.setEnabled, { id: id as Id<'toolSources'>, enabled });
/** Switches the built-in docs tools on or off. */
export const toolDocs = (c: AgentConn, enabled: boolean) => c.client.mutation(api.toolSources.setDocs, { enabled });
export const toolRemove = (c: AgentConn, id: string) => c.client.mutation(api.toolSources.remove, { id: id as Id<'toolSources'> });

/** Settings › Kepler Agent's standing instructions and skills (convex/agentGuidance.ts). */
export type AgentGuidanceSettings = FunctionReturnType<typeof api.agentGuidance.settings>;
export type AgentSkill = AgentGuidanceSettings['skills'][number];
export function useAgentGuidance(conn: AgentConn | null): AgentGuidanceSettings | undefined {
  const store = useMemo(() => watch(conn, api.agentGuidance.settings, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}
export const guidanceSet = (c: AgentConn, scope: 'workspace' | 'personal', text: string) => c.client.mutation(api.agentGuidance.setInstructions, { scope, text });
export const skillSave = (c: AgentConn, s: { id?: string; name: string; description: string; body: string; files?: { path: string; text: string }[] }) => c.client.mutation(api.agentGuidance.saveSkill, s);
export const skillEnable = (c: AgentConn, id: string, enabled: boolean) => c.client.mutation(api.agentGuidance.setSkillEnabled, { id, enabled });
export const skillDelete = (c: AgentConn, id: string) => c.client.mutation(api.agentGuidance.deleteSkill, { id });

export const timezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export type PlainChat = FunctionReturnType<typeof api.plainChats.list>[number];
/** The plain model chats in Agents › Chats, newest first (convex/plainChats.ts). Their messages come from useAgentMessages. */
export function usePlainChats(conn: AgentConn | null): PlainChat[] | undefined {
  const store = useMemo(() => watch(conn, api.plainChats.list, {}), [conn]);
  return useSyncExternalStore(store.subscribe, store.get);
}
/**
 * Asks a plain chat's model at `reasoning`, the effort its composer shows (agentModels chatChoice); no chatId starts a
 * chat on `model`, or on Settings › Chats' default without one. `files` are uploaded attachments (uploads.ts plainFiles).
 */
export const plainSend = (c: AgentConn, text: string, chatId: string | null, requestId: string, model?: ChatPick | null, reasoning?: ReasoningMode, files?: { storageId: string; name: string }[]) =>
  c.client.mutation(api.plainChats.send, { text, today: todayKey(), timezone: timezone(), requestId, ...(chatId ? { chatId } : {}), ...(model && !chatId ? { model: { provider: model.provider, model: model.model } } : {}), ...(reasoning ? { reasoning } : {}), ...(files?.length ? { files: files.map((f) => ({ storageId: f.storageId as Id<'_storage'>, name: f.name })) } : {}) });
/** Sets a started plain chat's effort from its composer. */
export const plainReasoning = (c: AgentConn, chatId: string, reasoning: ReasoningMode) => c.client.mutation(api.plainChats.setReasoning, { chatId, reasoning });
/** Marks a plain chat read on every device: its unread dot or failed badge clears and its notification comes down. */
export const plainRead = (c: AgentConn, chatId: string) => c.client.mutation(api.plainChats.read, { chatId });

/** A model a picker chose, as the backend stores it: a connected provider's id, or the house model's, and the model on it. */
export interface ChatPick { provider: string; model: string }

/** Asks Kepler Agent; a new chat (no chatId) starts on `model`: Settings › Chats' default, or what the Agents page's new chat picked. */
export const agentSend = (c: AgentConn, text: string, chatId: string | null, context: AgentContext | null, requestId?: string, model?: ChatPick | null) =>
  c.client.mutation(api.agent.send, { text, today: todayKey(), timezone: timezone(), language: lang(), ...(chatId ? { chatId } : {}), ...(context ? { context } : {}), ...(requestId ? { requestId } : {}), ...(model && !chatId ? { model } : {}) });
export const agentApply = (c: AgentConn, messageId: string, cardId: string, skip: string[]) => c.client.mutation(api.agent.applyCard, { messageId, cardId, skip });
export const agentDiscard = (c: AgentConn, messageId: string, cardId: string) => c.client.mutation(api.agent.discardCard, { messageId, cardId });
export const agentUndo = (c: AgentConn, messageId: string, cardId: string) => c.client.mutation(api.agent.undoCard, { messageId, cardId });
/** Send on a Slack card: posts it as you from Kepler's own Slack app, with `text` when you edited it. Only a card's own sendKey sends. */
export const agentSlackSend = (c: AgentConn, messageId: string, cardId: string, sendKey: string, text?: string) => c.client.action(api.agent.sendSlackCard, { messageId, cardId, sendKey, ...(text !== undefined ? { text } : {}) });
/** Run on a tool card: runs the call its card shows on its source. Only a card's own key runs it. */
export const agentToolRun = (c: AgentConn, messageId: string, cardId: string, sendKey: string) => c.client.action(api.agent.runToolCard, { messageId, cardId, sendKey });
/** Send on a hand-off card that waits (the chat read text from outside Kepler) or that Capy refused. Only a card's own key sends. */
export const agentHandoffSend = (c: AgentConn, messageId: string, cardId: string, sendKey: string) => c.client.action(api.agent.sendHandoffCard, { messageId, cardId, sendKey });
/** Deletes a sent Slack card's message from Slack. */
export const agentSlackDelete = (c: AgentConn, messageId: string, cardId: string) => c.client.action(api.agent.deleteSlackCard, { messageId, cardId });
export const agentDeleteChat = (c: AgentConn, chatId: string) => c.client.mutation(api.agent.deleteChat, { chatId });
export const agentStop = (c: AgentConn, chatId: string, stop?: { messageId: string; seen: { steps: number; cards: number; at: number } }) => c.client.mutation(api.agent.stop, { chatId, ...stop });

/* ---------- which chat is open ---------- */

let openChat: string | null = null;
const chatListeners = new Set<() => void>();
/** The chat the panel or sheet shows; it stays put while the panel is closed. Null is a new chat. */
export const getAgentChat = (): string | null => openChat;
export function setAgentChat(id: string | null): void {
  openChat = id;
  for (const l of chatListeners) l();
}
/** Calls `l` whenever the open chat changes; returns the unsubscribe. */
export const subscribeAgentChat = (l: () => void) => {
  chatListeners.add(l);
  return () => void chatListeners.delete(l);
};
export const useAgentChat = (): string | null => useSyncExternalStore(subscribeAgentChat, getAgentChat);

/* ---------- pure helpers the views share ---------- */

/** Recent chats as Today, This week and Older. */
export function groupChats(chats: readonly AgentChat[], now = Date.now()): { label: string; chats: AgentChat[] }[] {
  const d = new Date(now), today = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), week = today - 6 * 864e5;
  const groups = [
    { label: t('agents.panel.today'), chats: chats.filter((c) => c.updatedAt >= today) },
    { label: t('agents.panel.thisWeek'), chats: chats.filter((c) => c.updatedAt < today && c.updatedAt >= week) },
    { label: t('agents.panel.older'), chats: chats.filter((c) => c.updatedAt < week) },
  ];
  return groups.filter((g) => g.chats.length);
}

/** A draft card's header: who the reply, question, brief or Slack message is for, and whether a Slack message or brief went; for a tool call, whether it ran. */
export function draftTitle(card: AgentCard): string {
  const to = card.draft?.to ?? '';
  const gone = card.state === 'discarded' ? ` · ${t('agents.change.discarded')}` : '';
  if (card.kind === 'handoff' && card.draft?.captain) return card.state === 'sent' ? t(card.draft.captain.sentAt ? 'agents.change.handedTo' : 'agents.change.handingTo', { to }) : `${t('agents.change.briefFor', { to })}${gone}`;
  if (card.kind === 'tool') return card.state === 'sent' ? t(card.draft?.run?.result !== undefined ? 'agents.change.ranTo' : 'agents.change.runningTo', { to }) : `${t('agents.change.runAsk', { to })}${gone}`;
  if (card.kind === 'slack') return card.state === 'sent' ? t(card.draft?.sent ? 'agents.change.sentTo' : 'agents.change.sendingTo', { to }) : card.state === 'undone' ? t('agents.change.deletedFrom', { to }) : `${t('agents.change.slackTo', { to })}${gone}`;
  return `${t(card.kind === 'reply' ? 'agents.change.replyTo' : 'agents.change.questionFor', { to })}${gone}`;
}

/**
 * A hand-off card's chip: the Captain whose chat it opens, and the line under the brief. Null for any other card. It
 * only names the chat; the apps open it when you press it, never on their own.
 */
export function handoffChip(card: AgentCard): { id: string; name: string; label: string; note: string } | null {
  const to = card.kind === 'handoff' ? card.draft?.captain : undefined;
  if (!to) return null;
  const route = { name: to.name, via: to.via ?? '' };
  const note = card.state === 'sent'
    ? to.sentAt ? t(to.via ? 'agents.change.sentViaRoute' : 'agents.change.sentVia', route) : t(to.via ? 'agents.change.sendingViaRoute' : 'agents.change.sendingVia', route)
    : card.state === 'drafted' ? t(to.via ? 'agents.change.sendsViaRoute' : 'agents.change.sendsVia', route) : t(to.via ? 'agents.change.notSentRoute' : 'agents.change.notSent', route);
  return { id: to.id, name: to.name, label: t('agents.change.openCaptain', { name: to.name }), note };
}

/** The card header: what happened, or what's waiting. */
export function cardTitle(card: AgentCard): string {
  if (card.draft) return draftTitle(card);
  const creates = card.lines.filter((l) => l.plus && !l.sub).length;
  if (card.kind === 'delete') return t(card.state === 'applied' ? 'agents.change.deleted' : card.state === 'proposed' ? (card.lines.filter((l) => !l.sub).length === 1 ? 'agents.change.deleteOne' : 'agents.change.deleteMany') : card.state === 'undone' ? 'agents.change.deleteUndone' : 'agents.change.kept');
  if (card.state === 'proposed') return t('agents.change.proposed');
  if (card.state === 'discarded') return t('agents.change.discardedTitle');
  if (card.state === 'undone') return t('agents.change.undone');
  if (card.appliedAt) return t('agents.change.appliedTitle');
  return t(creates && creates === card.lines.filter((l) => !l.sub).length ? 'agents.change.created' : 'agents.change.changed');
}

/** A proposal's footer: "1 task · 7 subtasks · 8 dates". */
export function cardSummary(card: AgentCard, skip: readonly string[]): string {
  const on = card.lines.filter((l) => !skip.includes(l.key) && !skip.includes(l.key.split('.')[0]));
  const tasks = new Set(on.filter((l) => !l.sub).map((l) => l.task ?? l.key)).size, subs = on.filter((l) => l.sub).length, dates = on.filter((l) => l.when).length;
  return [tasks ? t(card.kind === 'delete' ? 'agents.change.tasks' : 'agents.change.changes', { count: tasks }) : '', subs ? t('agents.change.subtasks', { count: subs }) : '', dates ? t('agents.change.dates', { count: dates }) : ''].filter(Boolean).join(' · ') || t('agents.change.nothingSelected');
}

/** A card's lines for one task: its heading (a new task, or a task named by its id) and the changes under it. */
export interface LineGroup { id: string; label?: string; task?: string; title?: string; plus?: boolean; when?: string; rows: ChangeLine[]; keys: string[] }

/**
 * A card's lines grouped under each task, so a proposal reads task by task: a new task with its subtasks, an existing
 * task with each field it changes and the subtasks it adds. `keys` are the call keys a group's checkbox unticks.
 */
export function groupLines(lines: readonly ChangeLine[]): LineGroup[] {
  const out: LineGroup[] = [];
  for (const l of lines) {
    const last = out[out.length - 1];
    const top = l.key.split('.')[0]!;
    const add = (g: LineGroup) => void (g.keys.includes(top) || g.keys.push(top));
    if (l.sub && last) {
      last.rows.push(l);
      add(last);
    } else if (!l.plus && l.label && last && !last.plus && last.label === l.label) {
      if (l.from !== undefined) last.rows.push(l);
      add(last);
    } else if (l.plus || l.from === undefined) {
      out.push({ id: l.key, label: l.label, task: l.task, title: l.text, plus: l.plus, when: l.when, rows: [], keys: [top] });
    } else out.push({ id: l.key, label: l.label, task: l.task, rows: [l], keys: [top] });
  }
  return out;
}

/** Proposals and changes longer than this start folded to their one-line summary. */
export const FOLD_LINES = 6;

/** A card's one-line summary: "2 tasks · 6 subtasks · 7 dates". */
export function cardBrief(card: AgentCard, skip: readonly string[] = []): string {
  const kept = card.lines.filter((l) => !skip.includes(l.key) && !skip.includes(l.key.split('.')[0]!));
  const groups = groupLines(kept);
  const subs = groups.reduce((n, g) => n + g.rows.filter((r) => r.sub).length, 0), dates = kept.filter((l) => l.when || l.text === 'Date').length;
  return [groups.length ? t('agents.change.tasks', { count: groups.length }) : '', subs ? t('agents.change.subtasks', { count: subs }) : '', dates ? t('agents.change.dates', { count: dates }) : ''].filter(Boolean).join(' · ') || t('agents.change.nothingSelected');
}

/** Unticking a line also unticks its subtasks; ticking a subtask ticks its parent. */
export function toggleSkip(skip: readonly string[], key: string, lines: readonly ChangeLine[]): string[] {
  const off = skip.includes(key), parent = key.split('.')[0];
  if (off) return skip.filter((k) => k !== key && k !== parent);
  const kids = key.includes('.') ? [] : lines.filter((l) => l.key.startsWith(`${key}.`)).map((l) => l.key);
  return [...new Set([...skip, key, ...kids])];
}

/* ---------- drafted replies, handed to the Inbox reply box ---------- */

/**
 * The reply box's saved draft (same JSON the box itself keeps under draftKey) with the agent's text added: on its own
 * when the box is empty, below what's there otherwise, and unchanged when it's already in.
 */
export function mergeDraft(raw: string | null | undefined, text: string): string {
  const cur = readDraft(raw), add = text.trim();
  const merged = !cur.text.trim() ? add : cur.text.includes(add) ? cur.text : `${cur.text.trimEnd()}\n\n${add}`;
  return JSON.stringify({ text: merged, picked: cur.picked });
}

const offered = new Map<string, string>();
const offerListeners = new Set<() => void>();
const subscribeOffers = (l: () => void) => {
  offerListeners.add(l);
  return () => void offerListeners.delete(l);
};

/** Queues a drafted reply for the reply box with this draftKey. The screen that shows that box writes it in; nothing is sent. */
export function offerDraft(key: string, text: string): void {
  offered.set(key, text);
  for (const l of offerListeners) l();
}

/** Takes the drafted reply queued for this reply box, once. */
export function takeDraft(key: string): string | undefined {
  const text = offered.get(key);
  offered.delete(key);
  return text;
}

/** The drafted reply waiting for this reply box, if any. */
export const useOfferedDraft = (key: string): string | undefined => useSyncExternalStore(subscribeOffers, () => offered.get(key));

/** Whether the agent is still working on the newest reply. */
export const answering = (messages: readonly AgentMessage[] | undefined): boolean => !!messages?.some((m) => m.status === 'working');
