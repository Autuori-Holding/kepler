// Agents: the agent’s chat turns, one Inbox row per turn, grouped into chats. A chat's state comes from its
// newest turn, and what you sent is read from the comments inbox:canvasSent writes. The Inbox keeps an
// agent row only while it needs you. The Mac app, the phone app and Convex share this file.
import type { CanvasAttachment, CanvasPreview, CanvasSend, InboxComment, InboxItem } from './integrations';

import type { ChatPlace } from './chatScroll';
import { plainText } from './markdown';
import { withFiles } from './uploads';
import { CANVAS, CANVAS_NAME, type CanvasId } from './canvasAgent';
import { t } from './i18n';
export type AgentId = CanvasId;
/** An agent Kepler works with; each app supplies avatar from its own image assets. */
export interface Agent<Avatar = unknown> { id: AgentId; name: string; avatar: Avatar }
export const AGENTS: Record<AgentId, Omit<Agent, 'avatar'>> = { [CANVAS]: { id: CANVAS, name: CANVAS_NAME } };
let home = '';
/** The agent on the web, as the deployment serves it with the connection (Connection.web); empty until then, or without one. */
export const agentHome = (): string => home;
export function setAgentHome(url: string | undefined): void {
  home = url ?? '';
}

/**
 * A turn with no end event after this long is stale. The hosted agent stops a turn at its session's
 * max_turn_minutes (240 at most) and a local Studio has no cap, so a shorter limit calls live runs stale.
 */
export const TURN_LIMIT = 4 * 3_600_000;
/** Sync checks a working turn against the agent's sessions once neither an event nor a check has confirmed it for this long. */
export const LIVE_CHECK = 5 * 60_000;
/**
 * A working turn neither an agent event nor a session check has confirmed for this long is stale: its session went
 * away without a word, or sync can't reach the agent. Three missed checks, so one slow sync never calls a live run stale.
 */
export const LIVE_LIMIT = 15 * 60_000;
export const STALE_LINE = `No update from ${CANVAS_NAME}`;
/** Why a stale chat stopped, in the language in use: its agent session ended under it, or nothing confirmed it was running. */
const endedLine = (): string => t('agents.status.ended', { name: CANVAS_NAME });
export const staleLine = (chat: Pick<Chat, 'latest'>): string => (chat.latest[CANVAS]?.endedAt ? endedLine() : t('agents.status.stale', { name: CANVAS_NAME }));
/** A message the agent hasn't started on after this long gets a nudge. */
export const PICKUP_LIMIT = 2 * 60_000;

const DAY = 86_400_000;
/** How long a finished chat you've read stays in the list after its last activity, before it clears into Archived. */
export const CLEAR_AFTER = { '1d': DAY, '3d': 3 * DAY, '1w': 7 * DAY, never: Infinity } as const;
export type ClearAfter = keyof typeof CLEAR_AFTER;
/** What a fresh install uses, and what a stored copy of the retired default (`3d`, written by an earlier version) becomes. */
export const CLEAR_CHATS_DEFAULT: ClearAfter = '1w';
export const CLEAR_CHATS_RETIRED: ClearAfter = '3d';
export const CLEAR_LABELS: Record<ClearAfter, string> = {
  get '1d'() {
    return t('agents.panel.clearDays', { count: 1 });
  },
  get '3d'() {
    return t('agents.panel.clearDays', { count: 3 });
  },
  get '1w'() {
    return t('agents.panel.clearWeek');
  },
  get never() {
    return t('agents.panel.clearNever');
  },
};

export type ChatState = 'sending' | 'working' | 'needs' | 'ready' | 'stale';
/** Which chat an agent turn belongs to. */
export type ChatRef = { canvasId: string; chatId: string };

export interface Chat {
  key: string;
  ref: ChatRef;
  agent: AgentId;
  title: string;
  /** The canvas's own name, without the "› Chat N" that `title` adds when a canvas has several chats. */
  canvas: string;
  /** Which chat this is on a canvas with several, oldest first from 1; unset when it's the canvas's only chat. */
  chatNo?: number;
  url: string;
  /** Oldest first. */
  turns: InboxItem[];
  latest: InboxItem;
  state: ChatState;
  need?: 'question' | 'failed';
  /** A finished turn you haven't opened. */
  unread: boolean;
  /** When your message or answer went out, while the chat is sending. */
  sentAt?: number;
  /** How many of your messages the agent has queued behind a running turn and not started yet. */
  queued?: number;
  /** The newest activity, for sorting and the row's time. */
  at: number;
  /** The row's one quiet line: the latest thing the agent or you said. */
  line: string;
  taskId?: string;
  archived: boolean;
  /** When you pinned it; pinned chats sit on top and never clear. */
  pinnedAt?: number;
  /** When you last brought it back from Archived. */
  keptAt?: number;
}

/** Files you sent, as the agent's `user` event recorded them on the turn they started; `item` is the row that signs them (canvasMedia). */
export type YouFiles = { item: InboxItem; list: CanvasAttachment[] };
/** `queued`: the agent has your message behind a running turn and hasn't started it. */
export type ChatEntry = { kind: 'you'; key: string; text: string; at: number; files?: YouFiles; queued?: boolean } | { kind: 'agent'; key: string; turn: InboxItem };

export const chatKey = (ref: ChatRef): string => `${CANVAS}:${ref.canvasId}:${ref.chatId}`;
export const chatKeyOf = (item: Pick<InboxItem, typeof CANVAS>): string | undefined => (item[CANVAS] ? chatKey(item[CANVAS]) : undefined);

/** Where a reply box keeps its unsent text: one per agent chat, else per Inbox item (letters, digits, `.`, `_` and `-` only, for the phone keychain). */
export const draftKey = (item: Pick<InboxItem, '_id' | typeof CANVAS>): string => `kepler.draft.${chatKeyOf(item) ?? item._id}`.replace(/[^\w.-]/g, '_');

/** An unsent reply: its text and the people picked from @ suggestions in it. */
export interface Draft { text: string; picked: { id: string; name: string }[] }
export function readDraft(raw: string | null | undefined): Draft {
  try {
    const d = JSON.parse(raw ?? '') as Partial<Draft>;
    return { text: typeof d.text === 'string' ? d.text : '', picked: Array.isArray(d.picked) ? d.picked : [] };
  } catch {
    return { text: '', picked: [] };
  }
}

const yours = (turn: InboxItem) => (turn.comments ?? []).filter((c) => c.author === 'You');
/**
 * Whether a message of yours is still waiting in the agent's queue. One queued longer than a turn can run never started
 * (its session ended or it was removed in the agent), so it reads as sent rather than queued forever.
 */
export const isQueued = (c: Pick<InboxComment, 'queued' | 'createdAt'>, now = Date.now()): boolean => !!c.queued && now - c.createdAt < TURN_LIMIT;
const firstLine = (text: string) => text.split('\n').find((l) => l.trim())?.trim() ?? '';
const last = <T,>(list: readonly T[]): T | undefined => list[list.length - 1];

/** Whether an Inbox row shows in the Inbox: everything but the agent, and the agent only while a turn needs you. */
export function inInbox(item: Pick<InboxItem, 'provider' | 'kind' | 'read' | typeof CANVAS>): boolean {
  if (item.provider !== CANVAS) return true;
  if (item.kind === 'question') return !item[CANVAS]?.answeredAt;
  return item.kind === 'failed' && !item.read;
}

type Countable = Pick<InboxItem, 'provider' | 'kind' | 'read' | 'archived' | typeof CANVAS>;
/** What the Inbox badge counts. */
export const countsUnread = (item: Countable): boolean => !item.read && !item.archived && inInbox(item);
export const inboxUnread = (items: readonly Countable[]): number => items.filter(countsUnread).length;

function chatOf(turns: InboxItem[], now: number): Chat {
  const latest = last(turns)!;
  const a = latest[CANVAS]!;
  const sent = last(yours(latest));
  let state: ChatState, need: Chat['need'], sentAt: number | undefined, line: string;
  const over = latest.kind === 'working' && (!!a.endedAt || now - latest.createdAt > TURN_LIMIT || now - Math.max(latest.createdAt, a.liveAt ?? 0) > LIVE_LIMIT);
  if (latest.kind === 'question' && !a.answeredAt) {
    state = 'needs';
    need = 'question';
    line = latest.body || latest.title;
  } else if (latest.kind === 'question') {
    state = 'sending';
    sentAt = a.answeredAt;
    line = Object.values(a.answers ?? {}).flat().join(', ') || latest.title;
  } else if (sent && !a.start && !over) {
    state = 'sending';
    sentAt = sent.createdAt;
    line = sent.text;
  } else if (latest.kind === 'working') {
    state = over ? 'stale' : 'working';
    line = a.endedAt ? endedLine() : t('agents.list.working');
  } else if (latest.kind === 'failed' && !latest.read) {
    state = 'needs';
    need = 'failed';
    line = latest.body || latest.title;
  } else {
    state = 'ready';
    line = latest.body || latest.title;
  }
  const queued = turns.flatMap(yours).filter((c) => isQueued(c, now)).length;
  const linked = turns.slice().reverse().find((t) => t.taskId)?.taskId;
  const pinnedAt = Math.max(0, ...turns.map((t) => t.pinnedAt ?? 0)), keptAt = Math.max(0, ...turns.map((t) => t.keptAt ?? 0));
  return {
    key: chatKey(a),
    ref: { canvasId: a.canvasId, chatId: a.chatId },
    agent: CANVAS,
    title: latest.context,
    canvas: latest.context,
    url: latest.url,
    turns,
    latest,
    state,
    ...(need ? { need } : {}),
    unread: state === 'ready' && !latest.read,
    ...(sentAt ? { sentAt } : {}),
    ...(queued ? { queued } : {}),
    at: Math.max(latest.createdAt, sentAt ?? 0),
    line: plainText(firstLine(line)),
    ...(linked ? { taskId: linked } : {}),
    archived: latest.archived,
    ...(pinnedAt ? { pinnedAt } : {}),
    ...(keptAt ? { keptAt } : {}),
  };
}

/** Every chat, archived ones included, in no particular order. */
export function groupChats(items: readonly InboxItem[], now = Date.now()): Chat[] {
  const by = new Map<string, InboxItem[]>();
  for (const i of items) {
    if (i.provider !== CANVAS || !i[CANVAS]) continue;
    const k = chatKey(i[CANVAS]);
    const list = by.get(k);
    if (list) list.push(i);
    else by.set(k, [i]);
  }
  const chats = [...by.values()].map((turns) => chatOf(turns.sort((x, y) => x.createdAt - y.createdAt), now));
  const canvases = new Map<string, Chat[]>();
  for (const c of chats) canvases.set(c.ref.canvasId, [...(canvases.get(c.ref.canvasId) ?? []), c]);
  for (const list of canvases.values()) {
    if (list.length < 2) continue;
    list.sort((x, y) => x.turns[0]!.createdAt - y.turns[0]!.createdAt).forEach((c, i) => {
      c.chatNo = i + 1;
      c.title = `${c.canvas} › Chat ${c.chatNo}`;
    });
  }
  return chats;
}

/** Whether a chat has cleared into Archived on its own: finished, read, unpinned and quiet for `after`. */
export const cleared = (c: Chat, now: number, after: number): boolean =>
  !c.pinnedAt && (c.state === 'ready' || c.state === 'stale') && !c.unread && now - Math.max(c.at, c.keptAt ?? 0) > after;

/**
 * The Agents list and what's behind its Archived row. The list puts pinned chats first, then what needs
 * you, then replies you haven't seen, then recency. Archived holds chats you archived (until their next
 * turn) and chats that cleared on their own, newest first.
 */
export function agentLists(items: readonly InboxItem[], now = Date.now(), after = Infinity): { chats: Chat[]; archived: Chat[] } {
  const chats: Chat[] = [], archived: Chat[] = [];
  for (const c of groupChats(items, now)) (c.archived || cleared(c, now, after) ? archived : chats).push(c);
  chats.sort((x, y) => Number(!!y.pinnedAt) - Number(!!x.pinnedAt) || Number(y.state === 'needs') - Number(x.state === 'needs') || Number(y.unread) - Number(x.unread) || y.at - x.at);
  archived.sort((x, y) => y.at - x.at);
  return { chats, archived };
}

/** The Agents list alone; see agentLists. */
export const chatList = (items: readonly InboxItem[], now = Date.now(), after = Infinity): Chat[] => agentLists(items, now, after).chats;

/** Finished chats that bulk "Archive all finished" sweeps: done or stale, and not pinned. */
export const finishedChats = (chats: readonly Chat[]): Chat[] => chats.filter((c) => !c.pinnedAt && (c.state === 'ready' || c.state === 'stale'));

export const needsYouCount = (chats: readonly Chat[]): number => chats.filter((c) => c.state === 'needs' && !c.archived).length;
/** The Agents tab's badge, like Inbox's: chats that need you plus replies you haven't read. */
export const agentsBadgeCount = (chats: readonly Chat[]): number => chats.filter((c) => !c.archived && (c.state === 'needs' || c.unread)).length;
export const anyWorking = (chats: readonly Chat[]): boolean => chats.some((c) => !c.archived && (c.state === 'working' || c.state === 'sending'));

const FILES_LINE = /\n\n📎 \d+ attachments?$/;

/**
 * The agent’s turns and your messages, in order. A working turn that a later turn replaced (a run stopped and restarted) has
 * nothing to show, so only your messages to it stay. The files a turn's `user` event recorded go on your message that
 * started it: the newest one since the agent's last shown turn that was sent with files (its "📎" line). With no such message
 * (you sent them from the agent itself) they show as a message of their own, except on the newest turn while `drawn`: the
 * message you're sending is still drawn and its stored copy is on the way.
 *
 * A message the agent queued behind a running turn comes last, marked `queued`, until a turn starts it; then it shows just
 * above that turn (its `ranTurn`), wherever its comment is kept.
 */
export function chatEntries(chat: Pick<Chat, 'turns'>, drawn = false, now = Date.now()): ChatEntry[] {
  type You = Extract<ChatEntry, { kind: 'you' }>;
  const out: ChatEntry[] = [], waiting: You[] = [], ran = new Map<string, You[]>(), own = new Map<InboxItem, You[]>();
  const newest = last(chat.turns);
  const index = new Map(chat.turns.map((t, i) => [t[CANVAS]?.turnId, i]));
  chat.turns.forEach((t, ti) => {
    own.set(t, []);
    yours(t).forEach((c, i) => {
      const e: You = { kind: 'you', key: `${t._id}:${i}`, text: c.text, at: c.createdAt, ...(c.files?.length ? { files: { item: t, list: c.files } } : {}) };
      if (isQueued(c, now)) waiting.push({ ...e, queued: true });
      else if (c.ranTurn && (index.get(c.ranTurn) ?? -1) > ti) ran.set(c.ranTurn, [...(ran.get(c.ranTurn) ?? []), e]);
      else own.get(t)!.push(e);
    });
  });
  let since: You[] = [];
  const you = (list: You[]) => (out.push(...list), since.push(...list));
  for (const t of chat.turns) {
    const mine = own.get(t)!;
    you(ran.get(t[CANVAS]?.turnId ?? '') ?? []);
    if (t[CANVAS]?.start) you(mine);
    const files = t[CANVAS]?.attachments ?? [];
    if (files.length) {
      const to = since.filter((e) => !e.files && FILES_LINE.test(e.text)).pop();
      if (to) to.files = { item: t, list: files };
      else if (!(drawn && t === newest)) you([{ kind: 'you', key: `${t._id}:files`, text: '', at: t[CANVAS]?.startedAt ?? t.createdAt, files: { item: t, list: files } }]);
    }
    if (!t[CANVAS]?.start?.reconciledAt && (t.kind !== 'working' || t === newest)) {
      out.push({ kind: 'agent', key: t._id, turn: t });
      since = [];
    }
    if (!t[CANVAS]?.start) you(mine);
  }
  return [...out, ...waiting.sort((a, b) => a.at - b.at)];
}

/**
 * The lightbox pages for your sent files whose signed links are ready (a video shows its poster until it plays), and the
 * page each file opens at, or -1 for a file with none (audio, or a link not there yet).
 */
export function youFilePages(list: readonly CanvasAttachment[], media: readonly CanvasPreview[]): { pages: { url: string; video?: string }[]; at: number[] } {
  const pages: { url: string; video?: string }[] = [];
  const at = list.map((f, i) => {
    const m = media[i];
    if (typeof m !== 'object' || f.kind === 'audio') return -1;
    pages.push(f.kind === 'video' ? { url: m.posterUrl ?? '', video: m.url } : { url: m.url });
    return pages.length - 1;
  });
  return { pages, at };
}

/** How many recent entries stay open above the newest, so a working chat still reads as a thread. */
const RECENT = 4;

/**
 * The recent thread (the last RECENT entries, widened to your last message) and how many older entries fold above it.
 * `keep` holds the fold at that entry while you're scrolled up reading, so a new exchange doesn't fold it away.
 */
export function lastExchange(entries: readonly ChatEntry[], keep?: string | null): { earlier: number; shown: ChatEntry[] } {
  const held = keep ? entries.findIndex((e) => e.key === keep) : -1;
  if (held >= 0) return { earlier: held, shown: entries.slice(held) };
  let from = Math.max(0, entries.length - RECENT);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.kind === 'you') {
      from = Math.min(from, i);
      break;
    }
  }
  return { earlier: from, shown: entries.slice(from) };
}

/**
 * Where to hold the fold of a chat you left at `place`: on that message when the last exchange no longer shows it (a newer
 * exchange came in, or you'd opened the earlier messages), so it opens on it; nowhere otherwise.
 */
export function foldFor(place: ChatPlace, entries: readonly ChatEntry[]): string | null {
  if (place.end || lastExchange(entries).shown.some((e) => e.key === place.key)) return null;
  return entries.some((e) => e.key === place.key) ? place.key : null;
}

/** What a chat's last row says while it isn't settled: the agent at work (since when), gone quiet, or your message on its way. */
export type Tail = { kind: 'working'; since: number } | { kind: 'stale' } | { kind: 'sending' } | { kind: 'unpicked' };

/**
 * A message the agent has queued is confirmed, so it never reads as unpicked: it's on its way however long the turn ahead
 * of it runs.
 */
export function chatTail(chat: Pick<Chat, 'state' | 'latest' | 'sentAt' | 'queued'>, now = Date.now()): Tail | null {
  const since = chat.latest[CANVAS]?.startedAt ?? chat.latest.createdAt;
  if (chat.state === 'working') return { kind: 'working', since };
  if (chat.state === 'stale') return { kind: 'stale' };
  if (chat.state !== 'sending' || !chat.sentAt) return null;
  if (chat.latest.kind === 'working') return { kind: 'working', since };
  if (chat.latest.kind === 'question') return { kind: 'working', since: chat.sentAt };
  return now - chat.sentAt > PICKUP_LIMIT && !chat.queued ? { kind: 'unpicked' } : { kind: 'sending' };
}

/** Whether an entry is the turn the tail stands in for, so it isn't drawn twice. */
export const inTail = (chat: Pick<Chat, 'state' | 'latest' | 'sentAt' | 'queued'>, e: ChatEntry): boolean =>
  e.kind === 'agent' && e.turn._id === chat.latest._id && e.turn.kind === 'working' && chatTail(chat) !== null;

/** A reply of yours in the agent outbox as its chat draws it: the text with its "📎" line, and how it's going. */
export interface ChatSend { key: string; text: string; at: number; row: CanvasSend; send: { state: 'sending' | 'failed'; error?: string } }

/**
 * The chat's replies still in the outbox, oldest first. One the chat already shows (by requestId) is left out: it landed,
 * and its outbox row is on its way out, so it's never drawn twice.
 */
export function chatSends(rows: readonly CanvasSend[], chat: Pick<Chat, 'ref' | 'turns'>): ChatSend[] {
  const shown = new Set(chat.turns.flatMap(yours).flatMap((c) => (c.requestId ? [c.requestId] : [])));
  return rows
    .filter((r) => r.canvasId === chat.ref.canvasId && r.chatId === chat.ref.chatId && !shown.has(r.requestId))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((r) => ({ key: r.requestId, text: withFiles(r.text, r.files?.length ?? 0), at: r.createdAt, row: r, send: r.state === 'failed' ? { state: 'failed', ...(r.error ? { error: r.error } : {}) } : { state: 'sending' } }));
}

/** What Try again resends: your newest message in the chat. */
export const lastSent = (chat: Pick<Chat, 'turns'>): string | undefined => last(chat.turns.flatMap(yours))?.text;
/** Every message of yours the chat shows, oldest first. */
export const sentTexts = (chat: Pick<Chat, 'turns'>): string[] => chat.turns.flatMap(yours).map((c) => c.text);

/** How long a finished turn took, as "Worked for 42s", "Worked for 7m 10s" or "Worked for 1h 4m"; null when unknown. */
export function workedFor(turn: Pick<InboxItem, 'kind' | 'createdAt' | typeof CANVAS>): string | null {
  const from = turn[CANVAS]?.startedAt;
  if (from === undefined || turn.kind === 'working') return null;
  const s = Math.max(1, Math.round((turn.createdAt - from) / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return t('agents.panel.workedFor', { time: h ? t('time.hm', { h, m: m % 60 }) : m ? t('agents.panel.tickMS', { m, s: s % 60 }) : t('agents.panel.tickS', { s }) });
}

/** Time since from, as "1:42", or "1:05:09" past an hour. */
export function elapsed(from: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - from) / 1000)), pad = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}:${pad(s % 60)}` : `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}
