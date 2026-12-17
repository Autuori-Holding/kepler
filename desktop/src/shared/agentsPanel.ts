// The Mac's agents panel: one list of Pinned, Captains and Chats. Every conversation starts as a chat; it's an agent once it has a name and instructions ("Make this an
// agent") or runs a crew. On Capy, the main backend, an agent is a Captain and a chat a plain thread
// (convex/capyChats.ts). Rows stay quiet: an agent row is its face, name and time, and a chat row adds its newest
// message. Live status lines belong to In flight's rows alone. The Mac app, the phone app and Convex share this file.
import type { Chat } from './agents';
import type { FlightThread } from './inFlight';
import { QUEUED } from './inFlight';
import { t } from './i18n';

/** A Capy chat as convex/capyChats.ts lists it: a thread you started from Kepler that isn't an agent's. */
export interface CapyChat {
  id: string;
  title: string;
  status: string;
  needsYou: boolean;
  unread: boolean;
  lastActivityAt: number;
  createdAt: number;
  /** Its newest message in one line, once read. */
  line?: string;
  pinnedAt?: number;
  /** You archived it in Kepler and it hasn't moved on since: the panel shows it under Archived. */
  archived?: boolean;
}

/**
 * Whether a chat you archived in Kepler is still archived: until it moves on (a new message either way brings it back),
 * the way an archived agent chat comes back with a new turn.
 */
export const stillArchived = (c: { archivedAt?: number; lastActivityAt: number }): boolean => !!c.archivedAt && c.archivedAt >= c.lastActivityAt;

/**
 * What tells a chat from an agent. `captain` is a Capy Captain: Capy makes one only with a name, and its instructions
 * live in Capy (its brief and AGENTS.md), so it's an agent even before it runs a crew.
 */
export interface Conversation { name?: string | null; instructions?: string | null; crewCount?: number; captain?: boolean }

export type ConversationKind = 'agent' | 'chat';

/** An agent has a name and instructions, or runs a crew; everything else, every new conversation included, is a chat. */
export function conversationKind(c: Conversation): ConversationKind {
  if (c.captain || (c.crewCount ?? 0) > 0) return 'agent';
  return c.name?.trim() && c.instructions?.trim() ? 'agent' : 'chat';
}

/** One block of the panel. `starter`: the first-run block, the starter agent and a New agent button. */
export interface PanelSection<A, C> { id: 'pinned' | 'agents' | 'chats'; title: string; agents: A[]; chats: C[]; starter?: boolean }

/**
 * The live panel (Archived aside): Pinned on top exactly as today (pinned agents, then pinned chats, each in its own
 * order), then Agents in the order given (those that need you first, then the most recently active), then Chats
 * newest first. Capy chats sit under Captains, after the Captains themselves, and every other chat (plain model chats,
 * the agent's) under Chats. Pinned and Captains show only with rows, or Captains always when `captains` (its + starts a Capy
 * chat); Chats always shows, empty or not, so its header and + are there to start one. An empty workspace (nothing live
 * at all) gets the starter block in place of Captains: the starter agent and a New agent button.
 */
export function panelSections<A extends { pinnedAt?: number }, C extends { pinnedAt?: number; at: number; capy?: unknown }>(agents: readonly A[], chats: readonly C[], captains = false): PanelSection<A, C>[] {
  const pinned = (x: { pinnedAt?: number }) => !!x.pinnedAt;
  const newest = (list: readonly C[]) => list.filter((c) => !pinned(c)).sort((a, b) => b.at - a.at);
  const chatsBlock: PanelSection<A, C> = { id: 'chats', title: t('agents.panel.chats'), agents: [], chats: newest(chats.filter((c) => !c.capy)) };
  if (!agents.length && !chats.length) return [{ id: 'agents', title: 'Captains', agents: [], chats: [], starter: true }, chatsBlock];
  const blocks: PanelSection<A, C>[] = [
    { id: 'pinned', title: t('agents.panel.pinned'), agents: agents.filter(pinned), chats: chats.filter(pinned) },
    { id: 'agents', title: 'Captains', agents: agents.filter((a) => !pinned(a)), chats: newest(chats.filter((c) => c.capy)) },
  ];
  return [...blocks.filter((b) => b.agents.length + b.chats.length || (captains && b.id === 'agents')), chatsBlock];
}

/** The agent an empty workspace starts with: a template, made in Capy only once you set it up. */
export const STARTER_AGENT = {
  name: 'Assistant',
  instructions: 'Help me plan and get things done. Split bigger asks into crew threads, keep me posted in one short line, and check with me before anything that can’t be undone.',
};

/** A Capy chat's row key in the panel. */
export const capyChatKey = (c: Pick<CapyChat, 'id'>): string => `capychat:${c.id}`;

/**
 * A plain model chat as convex/plainChats.ts lists it: `working` while its reply runs, `stalled` while a reply that
 * stopped showing life waits for recovery (src/shared/turnLease.ts), `repliedAt` once its reply ended and `failed`
 * when that ended in an error, `readAt` when you last opened or sent in it, and `line` its newest reply's first line.
 */
export interface PlainPanelChat { _id: string; title: string; updatedAt: number; working: boolean; stalled?: boolean; repliedAt?: number; failed?: boolean; readAt?: number; line?: string; model?: { provider: string; model: string } }

/**
 * A plain chat's row state in the agent chats' own terms (Chat's state, need and unread), so the Mac and the phone
 * draw it with the agent chats' ChatBadge: working while its reply runs, stale once that reply stalled, failed (needs)
 * when it ended in an error you haven't opened, and unread when it finished after you last opened the chat. A chat
 * with no readAt (one from before Kepler kept it) reads as read.
 */
export function plainChatState(c: Pick<PlainPanelChat, 'working' | 'stalled' | 'repliedAt' | 'failed' | 'readAt'>): Pick<Chat, 'state' | 'need' | 'unread'> {
  if (c.stalled) return { state: 'stale', unread: false };
  if (c.working) return { state: 'working', unread: false };
  const fresh = c.readAt !== undefined && c.repliedAt !== undefined && c.repliedAt > c.readAt;
  if (c.failed && fresh) return { state: 'needs', need: 'failed', unread: false };
  return { state: 'ready', unread: fresh };
}

/** Whether a plain chat counts toward the Agents counter and app badge, as an agent chat that needs you or has a reply you haven't read does. */
export const plainWaiting = (c: Pick<PlainPanelChat, 'working' | 'stalled' | 'repliedAt' | 'failed' | 'readAt'>): boolean => {
  const s = plainChatState(c);
  return s.state === 'needs' || s.unread;
};
/** A plain chat's row key in the Agents list. */
export const plainKey = (id: string): string => `plain:${id}`;

/** A chat in the agents panel, whichever backend it's on. */
export interface PanelChat { key: string; at: number; pinnedAt?: number; canvas?: Chat; capy?: CapyChat; plain?: PlainPanelChat }

const asPanelChats = (canvas: readonly Chat[], capy: readonly CapyChat[], plain: readonly PlainPanelChat[] = []): PanelChat[] => [
  ...plain.map((c): PanelChat => ({ key: plainKey(c._id), at: c.updatedAt, plain: c })),
  ...canvas.map((c): PanelChat => ({ key: c.key, at: c.at, pinnedAt: c.pinnedAt, canvas: c })),
  ...capy.map((c): PanelChat => ({ key: capyChatKey(c), at: c.lastActivityAt, pinnedAt: c.pinnedAt, capy: c })),
];

/**
 * Every live chat the panel lists, from what the Mac reads: the agent’s (agents:list, its live chats), Capy's
 * (capyChats:list) and the plain model chats (plainChats:list), leaving out the ones you archived.
 */
export function panelChats(canvas: readonly Chat[], capy: readonly CapyChat[], plain: readonly PlainPanelChat[] = []): PanelChat[] {
  return asPanelChats(canvas, capy.filter((c) => !c.archived), plain);
}

/**
 * What Archived lists under its agents, newest first, from the same reads as panelChats: the agent’s archived chats
 * (agents:list's archived), and the Capy chats capyChats:list marks `archived`. Its count is this list's length, so the
 * number on the Archived row is always the rows it opens to.
 */
export function archivedChats(canvas: readonly Chat[], capy: readonly CapyChat[]): PanelChat[] {
  return asPanelChats(canvas, capy.filter((c) => c.archived)).sort((a, b) => b.at - a.at);
}

/** The title a panel chat row shows: an agent chat's canvas, or a Capy or plain chat's title. */
export const panelTitle = (c: PanelChat): string => c.canvas?.canvas ?? c.capy?.title ?? c.plain?.title ?? '';

export const NAME_MAX = 60;
export const INSTRUCTIONS_MAX = 8000;

/**
 * The brief a new agent's Captain gets: your instructions as they are, and where it came from: `crew` when the chat
 * joins its crew, or a chat on another backend by title and link, which can't.
 */
export function agentBrief(a: { name: string; instructions: string; from: 'crew' | { title: string; url: string } | null }): { text: string } | { error: string } {
  const name = a.name.trim(), instructions = a.instructions.trim();
  if (!name) return { error: t('agents.panel.brief.noName') };
  if (name.length > NAME_MAX) return { error: t('agents.panel.brief.longName', { max: NAME_MAX }) };
  if (!instructions) return { error: t('agents.panel.brief.noInstructions') };
  if (instructions.length > INSTRUCTIONS_MAX) return { error: t('agents.panel.brief.longInstructions', { count: instructions.length - INSTRUCTIONS_MAX }) };
  const from = a.from === 'crew' ? 'You were made from a chat in Kepler. It is now in your crew, so read it for what we already said.' : a.from ? `You were made from the chat “${a.from.title}” (${a.from.url}). Read it for what we already said.` : null;
  return { text: from ? `${instructions}\n\n${from}` : instructions };
}

/** A crew thread's line where its title already shows (the agent's waiting-on list): Working, Queued to start, or what it waits on. */
export const crewLine = (thread: Pick<FlightThread, 'status' | 'queued' | 'reason'>): string => (thread.status === 'working' ? t('agents.panel.crewWorking') : thread.queued ? QUEUED : (thread.reason ?? t('agents.panel.crewWaiting')));
