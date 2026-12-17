// Favorites: the agent conversations you keep at the top of the sidebar, one click from opening on their own. A favorite
// is a conversation's key, the one the Agents list already gives it: a Captain (capy:), a Capy chat (capychat:), an
// agent chat (<agent id>:), or a Kepler Agent chat (kepler:); any other key is dropped when the list is read. The list is yours
// rather than one device's, so it lives in the prefs table as JSON (convex/prefs.ts) beside a copy in this Mac's
// localStorage. Pins are separate: a pin orders a row inside the Agents list, a favorite puts it in the sidebar.
import type { Chat } from './agents';
import type { Captain } from './captains';
import type { CapyChat } from './agentsPanel';
import { CANVAS, type CanvasId } from './canvasAgent';

/** The prefs row that holds the list. */
export const FAVORITES_PREF = 'favorites';
/** At most this many favorites; adding past it is refused rather than dropping one you picked. */
export const MAX_FAVORITES = 20;
/** A key longer than this isn't one of ours. */
const MAX_KEY = 300;

export type FavoriteKind = 'captain' | 'capychat' | typeof CANVAS | 'kepler';
const PREFIX: Record<string, FavoriteKind> = { capy: 'captain', capychat: 'capychat', [CANVAS]: CANVAS, kepler: 'kepler' };

/** Which kind of conversation a key names, or null for anything that can't be a favorite (a task, a document, New chat). */
export function favoriteKind(key: string): FavoriteKind | null {
  if (key.length > MAX_KEY) return null;
  const at = key.indexOf(':');
  if (at <= 0 || at === key.length - 1) return null;
  return PREFIX[key.slice(0, at)] ?? null;
}

/** The key a Kepler Agent chat goes by among favorites. */
export const keplerChatKey = (chatId: string): string => `kepler:${chatId}`;

/** The list a stored value holds: favorite keys in order, without repeats or anything else, at most MAX_FAVORITES. */
export function parseFavorites(raw: string | null | undefined): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const k of value) if (typeof k === 'string' && favoriteKind(k) && !out.includes(k)) out.push(k);
  return out.slice(0, MAX_FAVORITES);
}

/**
 * Whether the backend takes a value for the prefs row: exactly what parseFavorites would keep, plus the local: keys an
 * older Mac still writes for its Claude Code, Codex and custom agent chats, so its favorites keep saving until it
 * updates (parseFavorites drops them when a newer client reads the list).
 */
export function validFavorites(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    const kept = (k: unknown) => typeof k === 'string' && (!!favoriteKind(k) || (k.startsWith('local:') && k.length > 6 && k.length <= MAX_KEY));
    return Array.isArray(value) && value.length <= MAX_FAVORITES && value.every(kept) && new Set(value).size === value.length;
  } catch {
    return false;
  }
}

export const isFavorite = (list: readonly string[], key: string): boolean => list.includes(key);

/** The list with `key` added at the end; unchanged when it's already there, isn't a conversation, or the list is full. */
export function withFavorite(list: readonly string[], key: string): readonly string[] {
  if (list.includes(key) || !favoriteKind(key) || list.length >= MAX_FAVORITES) return list;
  return [...list, key];
}

export const withoutFavorite = (list: readonly string[], key: string): readonly string[] => (list.includes(key) ? list.filter((k) => k !== key) : list);

/** A drag in the sidebar: `key` moves to just before `before`, or to the end for null. */
export function movedFavorite(list: readonly string[], key: string, before: string | null): readonly string[] {
  if (!list.includes(key) || key === before) return list;
  const rest = list.filter((k) => k !== key);
  const at = before === null ? rest.length : rest.indexOf(before);
  if (at < 0) return list;
  const next = [...rest.slice(0, at), key, ...rest.slice(at)];
  return next.every((k, i) => k === list[i]) ? list : next;
}

/** A Kepler Agent chat as agent:chats lists it, as far as a favorite needs. */
export interface FavoriteKeplerChat { _id: string; title: string; updatedAt: number; working?: boolean; repliedAt?: number }

/** Where each kind of conversation comes from; null while that list hasn't loaded, or isn't asked for. */
export interface FavoriteSources {
  captains: readonly Captain[] | null;
  canvas: readonly Chat[] | null;
  capyChats: readonly CapyChat[] | null;
  kepler: readonly FavoriteKeplerChat[] | null;
}

export type FavoriteRow =
  | { key: string; kind: 'captain'; title: string; captain: Captain }
  | { key: string; kind: CanvasId; title: string; chat: Chat }
  | { key: string; kind: 'capychat'; title: string; capyChat: CapyChat }
  | { key: string; kind: 'kepler'; title: string; kepler: FavoriteKeplerChat };

/**
 * The rows the sidebar draws, in the list's order: each favorite whose conversation is there and not archived. One
 * that's archived, deleted or not loaded yet draws nothing and stays in the list, so moving it out of Archived brings
 * its row back; deleting a Kepler Agent chat also takes it out of the list (removeFavorite in the panel's History).
 */
export function favoriteRows(list: readonly string[], s: FavoriteSources): FavoriteRow[] {
  const rows: FavoriteRow[] = [];
  for (const key of list) {
    const kind = favoriteKind(key), id = key.slice(key.indexOf(':') + 1);
    if (kind === 'captain') {
      const c = s.captains?.find((x) => x.id === id);
      if (c && !c.cleared) rows.push({ key, kind, title: c.name, captain: c });
    } else if (kind === CANVAS) {
      const c = s.canvas?.find((x) => x.key === key);
      if (c) rows.push({ key, kind, title: c.title, chat: c });
    } else if (kind === 'capychat') {
      const c = s.capyChats?.find((x) => x.id === id);
      if (c && !c.archived) rows.push({ key, kind, title: c.title, capyChat: c });
    } else if (kind === 'kepler') {
      const c = s.kepler?.find((x) => x._id === id);
      if (c) rows.push({ key, kind, title: c.title || 'New chat', kepler: c });
    }
  }
  return rows;
}

/** Which lists the sidebar has to read for these favorites, so it asks for nothing it won't draw. */
export function favoriteNeeds(list: readonly string[]): Record<FavoriteKind, boolean> {
  const need: Record<FavoriteKind, boolean> = { captain: false, capychat: false, [CANVAS]: false, kepler: false };
  for (const key of list) {
    const kind = favoriteKind(key);
    if (kind) need[kind] = true;
  }
  return need;
}
