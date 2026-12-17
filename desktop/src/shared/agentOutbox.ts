// Ask Kepler's outbox: your questions, and your Stops, kept on this device until the server has them, the way #278 keeps
// Captain sends. A question is saved here before the box clears; while the connection is down it reads "Waiting for
// connection…" under your message, and it goes once when the connection is back, after a quit or a crash too, under its
// requestId, so a send that went out but never answered can't make a second turn (convex/agent.ts send). A Stop is kept
// the same way: the chat shows the reply stopped where you saw it at once, and the server takes back whatever it did
// after that once the Stop reaches it.
import { useEffect, useSyncExternalStore } from 'react';
import { agentSend, agentStop, getAgentChat, setAgentChat, type AgentConn, type AgentContext, type AgentMessage, type ChatPick } from './agentClient';
import { LANDING_WAIT_MS } from './outbox';
import { holdQuickReconnect } from './reconnect';
import { errorText } from './sync';

/** A question on its way: `going` is when it last went out, `sent` the chat the server put it in, kept until that chat shows it. */
/** `model` is what the composer picked for a new chat. */
export interface AgentSend { kind: 'send'; id: string; chat: string | null; text: string; context: AgentContext | null; model?: ChatPick; at: number; going?: number; failed?: string; sent?: { chat: string; at: number } }
/** A Stop on its way: the reply it stops, and how many of its steps and cards were on screen when you pressed it. */
export interface AgentStop { kind: 'stop'; id: string; chat: string; message: string; steps: number; cards: number; at: number }
export type AgentOutboxItem = AgentSend | AgentStop;

/** Where the outbox is kept between launches: the Mac's localStorage, the phone's documents folder. */
export interface AgentOutboxStore { read(id: string): string | null; write(id: string, json: string): void }

const FILE = 'agent.sends';
let store: AgentOutboxStore | null = null;
let items: readonly AgentOutboxItem[] | null = null;
const listeners = new Set<() => void>();

export function keepAgentSends(next: AgentOutboxStore | null): void {
  store = next;
  items = null;
}

const isItem = (x: unknown): x is AgentOutboxItem => {
  const i = x as AgentOutboxItem | null;
  if (!i || typeof i.id !== 'string' || typeof i.at !== 'number') return false;
  return i.kind === 'send' ? typeof i.text === 'string' : i.kind === 'stop' && typeof i.chat === 'string' && typeof i.message === 'string';
};

/** Everything on its way, oldest first. */
export function agentOutbox(): readonly AgentOutboxItem[] {
  if (items) return items;
  try {
    const raw = store?.read(FILE);
    const value: unknown = raw ? JSON.parse(raw) : [];
    items = Array.isArray(value) ? value.filter(isItem) : [];
  } catch {
    items = [];
  }
  return items;
}

function setOutbox(next: readonly AgentOutboxItem[]): void {
  items = next;
  try {
    store?.write(FILE, JSON.stringify(next));
  } catch {}
  for (const l of listeners) l();
}
const patchSend = (id: string, patch: Partial<AgentSend>) => setOutbox(agentOutbox().map((x) => (x.id === id && x.kind === 'send' ? { ...x, ...patch } : x)));
const dropItem = (id: string) => setOutbox(agentOutbox().filter((x) => x.id !== id));

/** Calls `l` whenever the outbox changes; returns the unsubscribe. */
export const subscribeAgentOutbox = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useAgentOutbox = (): readonly AgentOutboxItem[] => useSyncExternalStore(subscribeAgentOutbox, agentOutbox, agentOutbox);

const up = (c: AgentConn) => c.client.connectionState().isWebSocketConnected;
const noSubscribe = () => () => undefined;
/** Whether the agent's connection is up; a question asked while it's down waits on this device. */
export function useAgentUp(conn: AgentConn | null): boolean {
  return useSyncExternalStore(conn ? (l) => conn.client.subscribeToConnectionState(() => l()) : noSubscribe, () => (conn ? up(conn) : true));
}

function whenUp(c: AgentConn): Promise<void> {
  return new Promise((resolve) => {
    const off = c.client.subscribeToConnectionState(() => {
      if (!up(c)) return;
      off();
      resolve();
    });
    if (up(c)) {
      off();
      resolve();
    }
  });
}

/**
 * Sends what's waiting, oldest first, one at a time, so a Stop always lands before the question you asked after it.
 * Nothing is handed to Convex while the connection is down: Convex would hold it only in memory. While it waits, the
 * client tries to reconnect every second or so (shared/reconnect).
 */
let pumping: AgentConn | null = null;
async function pump(c: AgentConn): Promise<void> {
  if (pumping === c) return;
  pumping = c;
  try {
    for (;;) {
      if (pumping !== c) return;
      const next = agentOutbox().find((x) => x.kind === 'stop' || (!x.sent && !x.failed));
      if (!next) return;
      if (!up(c)) {
        const release = holdQuickReconnect(c.client);
        await whenUp(c);
        release();
        continue;
      }
      try {
        if (next.kind === 'stop') {
          await agentStop(c, next.chat, { messageId: next.message, seen: { steps: next.steps, cards: next.cards, at: next.at } });
          dropItem(next.id);
        } else {
          patchSend(next.id, { going: Date.now() });
          const r = await agentSend(c, next.text, next.chat, next.context, next.id, next.model);
          patchSend(next.id, { sent: { chat: r.chatId, at: Date.now() } });
          if (next.chat === null && getAgentChat() === null) setAgentChat(r.chatId);
        }
      } catch (e) {
        if (next.kind === 'stop') dropItem(next.id);
        else patchSend(next.id, { failed: errorText(e) });
      }
    }
  } finally {
    if (pumping === c) pumping = null;
  }
}

/** Keeps a question on this device, then sends it. Call it before clearing the box. */
export function queueAgentSend(conn: AgentConn, send: { id: string; chat: string | null; text: string; context: AgentContext | null; model?: ChatPick }): void {
  setOutbox([...agentOutbox(), { kind: 'send', ...send, text: send.text.trim(), at: Date.now() }]);
  void pump(conn);
}

/** Stops a reply where it is on screen: kept on this device until the server has it. */
export function queueAgentStop(conn: AgentConn, chat: string, reply: Pick<AgentMessage, '_id' | 'steps' | 'cards'>): void {
  if (agentOutbox().some((x) => x.kind === 'stop' && x.message === reply._id)) return;
  setOutbox([...agentOutbox(), { kind: 'stop', id: `stop:${reply._id}`, chat, message: reply._id, steps: reply.steps.length, cards: reply.cards.length, at: Date.now() }]);
  void pump(conn);
}

export function retryAgentSend(conn: AgentConn, id: string): void {
  patchSend(id, { failed: undefined });
  void pump(conn);
}

/** Takes a question that didn't go off the chat; null if it's gone. */
export function removeAgentSend(id: string): AgentSend | null {
  const s = agentOutbox().find((x): x is AgentSend => x.id === id && x.kind === 'send');
  if (s) dropItem(id);
  return s ?? null;
}

/**
 * Sends what an earlier run left (it quit, crashed or iOS ended it), and opens the chat the newest question or Stop waits
 * in, so it's on screen when the panel opens. Questions that failed wait for Retry.
 */
export function resumeAgentOutbox(conn: AgentConn): void {
  const last = agentOutbox().findLast((x) => x.kind === 'stop' || !x.sent);
  if (last?.chat && getAgentChat() === null) setAgentChat(last.chat);
  void pump(conn);
}

/** Resumes the outbox whenever the agent's connection is (re)made. Mount once, at the app's root. */
export function useResumeAgentSends(conn: AgentConn | null): void {
  useEffect(() => {
    if (conn) resumeAgentOutbox(conn);
  }, [conn]);
}

/** Drops sent questions the chat now shows, and any whose chat hasn't shown them LANDING_WAIT_MS after they went. */
export function settleAgentSends(chat: string, messages: readonly AgentMessage[], now = Date.now()): void {
  const shown = new Set(messages.flatMap((m) => (m.requestId ? [m.requestId] : [])));
  const list = agentOutbox(), keep = list.filter((x) => x.kind !== 'send' || !x.sent || (x.sent.chat === chat ? !shown.has(x.id) && now - x.sent.at < LANDING_WAIT_MS : now - x.sent.at < LANDING_WAIT_MS));
  if (keep.length !== list.length) setOutbox(keep);
}

/** The questions to draw under this chat (null is a new chat), oldest first: on their way, failed, or sent and not shown yet. */
export function sendsIn(list: readonly AgentOutboxItem[], chat: string | null, messages: readonly AgentMessage[] | undefined): AgentSend[] {
  const shown = new Set((messages ?? []).flatMap((m) => (m.requestId ? [m.requestId] : [])));
  return list.filter((x): x is AgentSend => x.kind === 'send' && (x.sent ? x.sent.chat === chat && !shown.has(x.id) : x.chat === chat));
}

/** The chat's messages with each reply you stopped drawn stopped where you saw it, until the server has the Stop. */
export function withStops(messages: readonly AgentMessage[] | undefined, list: readonly AgentOutboxItem[]): AgentMessage[] | undefined {
  if (!messages) return messages;
  const stops = new Map(list.flatMap((x) => (x.kind === 'stop' ? [[x.message, x] as const] : [])));
  if (!stops.size) return messages as AgentMessage[];
  return messages.map((m) => {
    const s = stops.get(m._id);
    if (!s || m.stopped) return m;
    const late = m.status !== 'working';
    return { ...m, status: 'done', stopped: true, doneAt: Math.max(m.createdAt, s.at), steps: m.steps.slice(0, s.steps), cards: m.cards.slice(0, s.cards), ...(late ? { text: '', choices: undefined, sources: undefined } : {}) };
  });
}

/** Whether a Stop for this reply is still on its way. */
export const stopping = (list: readonly AgentOutboxItem[], replyId: string): boolean => list.some((x) => x.kind === 'stop' && x.message === replyId);
