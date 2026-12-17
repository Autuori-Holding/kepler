// What needs you, counted one way on every device: the Inbox and Agents counters, the app icon badge on the
// Mac and phone, and which delivered notifications have been handled (read or archived, anywhere) and
// should come down. Convex (push.ts, attention.ts), the Mac and the phone share this file.
import { agentsBadgeCount, chatList, inboxUnread } from './agents';
import { captainsBadge, type Captain } from './captains';
import type { InboxItem } from './integrations';
import { CANVAS } from './canvasAgent';
import { plainWaiting, type PlainPanelChat } from './agentsPanel';

type PlainState = Pick<PlainPanelChat, 'working' | 'stalled' | 'repliedAt' | 'failed' | 'readAt'>;

export interface Attention {
  /** Unread rows the Inbox shows. */
  inbox: number;
  /** Agent chats that need you or have a reply you haven't read. */
  canvas: number;
  /** Captains waiting on you that you haven't cleared. */
  captains: number;
  /** Plain model chats that failed or have a reply you haven't read (agentsPanel plainWaiting). */
  chats: number;
  /** The Agents counter: canvas + captains + chats. */
  agents: number;
  /** The app icon: inbox + agents. */
  badge: number;
}

type Row = Pick<InboxItem, 'provider' | 'kind' | 'read' | 'archived' | typeof CANVAS>;

/** `inbox` is the Inbox's rows, `canvas` every agent turn (agents:list), `captains` the Captains with Kepler's cleared flags, `plain` the plain chats (plainChats:list). */
export function attention(inbox: readonly Row[], canvas: readonly InboxItem[], captains: readonly Captain[], plain: readonly PlainState[] = []): Attention {
  const a = agentsBadgeCount(chatList(canvas)), c = captainsBadge(captains), i = inboxUnread(inbox), p = plain.filter(plainWaiting).length;
  return { inbox: i, canvas: a, captains: c, chats: p, agents: a + c + p, badge: i + a + c + p };
}

/** The Inbox items a notification stands for: its own id, or every item a summary covers. */
export const noticeItems = (data: { id?: unknown; ids?: unknown } | null | undefined): string[] =>
  Array.isArray(data?.ids) ? data.ids.filter((x): x is string => typeof x === 'string') : typeof data?.id === 'string' ? [data.id] : [];

/**
 * The items you've dealt with, as one device knows them: the backend's list of notified items since read or
 * archived (`handled` from attention:counts or a push), plus rows on hand that are read or archived.
 */
export function handledSet(handled: readonly string[], rows: Iterable<Pick<InboxItem, '_id' | 'read' | 'archived'>>): Set<string> {
  const out = new Set(handled);
  for (const r of rows) if (r.read || r.archived) out.add(r._id);
  return out;
}

/**
 * Whether a delivered notification should come down: every item it stands for has been handled. An item that's
 * merely missing from the device's list doesn't count, since a list that hasn't caught up yet looks the same.
 */
export const noticeHandled = (ids: readonly string[], handled: ReadonlySet<string>): boolean => ids.length > 0 && ids.every((id) => handled.has(id));

/** The handled ids a push carries, wherever iOS puts the push's data in a background task's payload. */
export function pushedHandled(payload: unknown): string[] {
  const seen = new Set<unknown>();
  const dig = (x: unknown): string[] | null => {
    if (typeof x === 'string') {
      try {
        return x.startsWith('{') ? dig(JSON.parse(x)) : null;
      } catch {
        return null;
      }
    }
    if (!x || typeof x !== 'object' || seen.has(x)) return null;
    seen.add(x);
    const o = x as Record<string, unknown>;
    if (Array.isArray(o.handled)) return o.handled.filter((id): id is string => typeof id === 'string');
    for (const k of ['data', 'dataString', 'body', 'notification', 'request', 'content']) {
      const found = dig(o[k]);
      if (found) return found;
    }
    return null;
  };
  return dig(payload) ?? [];
}

/** How far back the backend looks for handled notifications to take down. */
export const HANDLED_WINDOW = 24 * 3_600_000;
/** At most this many handled ids ride on one push, to stay inside APNs' 4 KB payload. */
export const HANDLED_LIMIT = 40;

/** A notification response as expo-notifications reports it: which action, on which notification. */
export interface NoticeResponse {
  actionIdentifier: string;
  notification: { request: { identifier: string; content: { data?: Record<string, unknown> | null } } };
}

/**
 * Where a notification you tapped opens: Settings › Devices for a new sign-in, its agent chat, else its Inbox item.
 * Only a tap (`tap`, the default action) opens anything, and each notification opens once: `opened` remembers it,
 * because iOS hands the app its last response again whenever the listener mounts (a reconnect, the tabs coming back),
 * long after the tap.
 */
export function tappedRoute(response: NoticeResponse | null | undefined, tap: string, opened: Set<string>): { signIn: string } | { chat: string } | { id: string } | null {
  if (!response || response.actionIdentifier !== tap) return null;
  const { identifier, content } = response.notification.request;
  if (opened.has(identifier)) return null;
  opened.add(identifier);
  const data = content.data;
  if (typeof data?.signIn === 'string') return { signIn: data.signIn };
  if (typeof data?.chat === 'string') return { chat: data.chat };
  if (typeof data?.id === 'string') return { id: data.id };
  return null;
}
