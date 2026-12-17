import { describe, expect, it } from 'vitest';
import type { Chat } from './agents';
import type { Captain } from './captains';
import type { CapyChat } from './agentsPanel';
import { MAX_FAVORITES, favoriteKind, favoriteNeeds, favoriteRows, movedFavorite, parseFavorites, validFavorites, withFavorite, withoutFavorite, keplerChatKey, type FavoriteSources } from './favorites';
import { CANVAS } from './canvasAgent';

const captain = (id: string, more: Partial<Captain> = {}): Captain => ({ id, name: 'Captain ' + id, color: '#6B7BD6', avatar: { emoji: '🌙' }, status: 'idle', needsYou: false, crewNeedsYou: 0, crewCount: 0, unread: false, lastActivityAt: 0, ...more });
const capyChat = (id: string, more: Partial<CapyChat> = {}): CapyChat => ({ id, title: 'Chat ' + id, status: 'idle', needsYou: false, unread: false, lastActivityAt: 0, createdAt: 0, ...more });
const chat = (key: string, title: string) => ({ key, title }) as Chat;
const none: FavoriteSources = { captains: null, canvas: null, capyChats: null, kepler: null };

describe('favorite keys', () => {
  it('are the Agents keys of conversations, and nothing else', () => {
    expect(favoriteKind('capy:c1')).toBe('captain');
    expect(favoriteKind('capychat:t1')).toBe('capychat');
    expect(favoriteKind(`${CANVAS}:canvas:chat`)).toBe(CANVAS);
    expect(favoriteKind(keplerChatKey('abc'))).toBe('kepler');
    for (const k of ['task:1', 'document:1', 'new:chat', 'starter', 'local:conn:th1', 'capy:', ':x', 'capy:' + 'x'.repeat(400)]) expect(favoriteKind(k)).toBeNull();
  });

  it('read back from storage in order, without repeats or anything that is not a conversation', () => {
    expect(parseFavorites(JSON.stringify(['capy:a', 'task:1', 'capy:a', 7, 'local:conn:th1', 'kepler:b']))).toEqual(['capy:a', 'kepler:b']);
    expect(parseFavorites('not json')).toEqual([]);
    expect(parseFavorites('{"capy:a":1}')).toEqual([]);
    expect(parseFavorites(null)).toEqual([]);
    expect(parseFavorites(JSON.stringify(Array.from({ length: 30 }, (_, i) => 'capy:' + i)))).toHaveLength(MAX_FAVORITES);
  });

  it('are taken by the backend only as a clean list', () => {
    expect(validFavorites('[]')).toBe(true);
    expect(validFavorites(JSON.stringify(['capy:a', `${CANVAS}:cv:ch`]))).toBe(true);
    expect(validFavorites(JSON.stringify(['capy:a', 'local:c:t']))).toBe(true);
    expect(validFavorites(JSON.stringify(['capy:a', 'capy:a']))).toBe(false);
    expect(validFavorites(JSON.stringify(['task:1']))).toBe(false);
    expect(validFavorites(JSON.stringify(Array.from({ length: MAX_FAVORITES + 1 }, (_, i) => 'capy:' + i)))).toBe(false);
    expect(validFavorites('{')).toBe(false);
  });
});

describe('editing favorites', () => {
  it('adds at the end, once, and refuses past the limit', () => {
    const one = withFavorite([], 'capy:a');
    expect(one).toEqual(['capy:a']);
    expect(withFavorite(one, 'capy:a')).toBe(one);
    expect(withFavorite(one, 'task:1')).toBe(one);
    const full = Array.from({ length: MAX_FAVORITES }, (_, i) => 'capy:' + i);
    expect(withFavorite(full, 'capy:new')).toBe(full);
  });

  it('removes one and leaves the rest in order', () => {
    expect(withoutFavorite(['capy:a', 'capy:b', 'capy:c'], 'capy:b')).toEqual(['capy:a', 'capy:c']);
    const list = ['capy:a'];
    expect(withoutFavorite(list, 'capy:z')).toBe(list);
  });

  it('reorders by drag: before another row, or to the end', () => {
    const list = ['capy:a', 'capy:b', 'capy:c'];
    expect(movedFavorite(list, 'capy:c', 'capy:a')).toEqual(['capy:c', 'capy:a', 'capy:b']);
    expect(movedFavorite(list, 'capy:a', null)).toEqual(['capy:b', 'capy:c', 'capy:a']);
    expect(movedFavorite(list, 'capy:a', 'capy:b')).toBe(list);
    expect(movedFavorite(list, 'capy:z', 'capy:a')).toBe(list);
    expect(movedFavorite(list, 'capy:a', 'capy:z')).toBe(list);
  });
});

describe('favorite rows', () => {
  const list = ['capy:c1', `${CANVAS}:cv:ch`, 'capychat:t1', 'kepler:y1'];
  const sources: FavoriteSources = {
    captains: [captain('c1')],
    canvas: [chat(`${CANVAS}:cv:ch`, 'Launch notes')],
    capyChats: [capyChat('t1')],
    kepler: [{ _id: 'y1', title: 'Plan the week', updatedAt: 0 }],
  };

  it('draw each conversation in the list order, named as Agents names it', () => {
    expect(favoriteRows(list, sources).map((r) => [r.kind, r.title])).toEqual([
      ['captain', 'Captain c1'],
      [CANVAS, 'Launch notes'],
      ['capychat', 'Chat t1'],
      ['kepler', 'Plan the week'],
    ]);
    expect(favoriteRows([...list].reverse(), sources).map((r) => r.key)).toEqual([...list].reverse());
  });

  it('drop a conversation that was deleted, without touching the list', () => {
    const gone: FavoriteSources = { ...sources, captains: [], capyChats: [], kepler: [], canvas: [] };
    expect(favoriteRows(list, gone)).toEqual([]);
    expect(list).toHaveLength(4);
  });

  it('drop one that is archived, and bring it back when it moves out of Archived', () => {
    const archived: FavoriteSources = { ...sources, captains: [captain('c1', { cleared: true })], capyChats: [capyChat('t1', { archived: true })] };
    expect(favoriteRows(list, archived).map((r) => r.kind)).toEqual([CANVAS, 'kepler']);
    expect(favoriteRows(list, sources)).toHaveLength(4);
  });

  it('draw nothing for a list that has not loaded yet', () => {
    expect(favoriteRows(list, none)).toEqual([]);
  });

  it('only read the lists the favorites need', () => {
    expect(favoriteNeeds(['capy:c1', 'kepler:y1'])).toEqual({ captain: true, capychat: false, [CANVAS]: false, kepler: true });
    expect(favoriteNeeds([])).toEqual({ captain: false, capychat: false, [CANVAS]: false, kepler: false });
  });
});
