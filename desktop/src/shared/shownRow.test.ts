import { describe, expect, it } from 'vitest';
import { sortCaptains, type Captain } from './captains';
import { filterInbox, type InboxItem } from './integrations';
import { panelSections } from './agentsPanel';
import { agentRows, shownRow } from './shownRow';
import { CANVAS } from './canvasAgent';

const cap = (id: string, extra: Partial<Captain> = {}): Captain => ({ id, name: id, color: '#000', avatar: { emoji: '⭐' }, status: 'idle', needsYou: false, crewNeedsYou: 0, crewCount: 0, unread: false, lastActivityAt: 0, ...extra });
const chat = (key: string, at = 0) => ({ key, at });
const live = (id: string): { id: string; pinnedAt?: number } => ({ id });

/** The agents panel as the Mac draws it: what the list and pane show for these Captains and chats (newest first, as given). */
function agents(captains: Captain[], chats: string[], archived: string[], picked: string | null, kept: string | null, showArchived = false) {
  const list = sortCaptains(captains);
  const { order, rows } = agentRows(panelSections(list.filter((c) => !c.cleared), chats.map((k, i) => chat(k, chats.length - i))), list.filter((c) => c.cleared), archived.map((k) => chat(k)), showArchived);
  return { top: order[0], shown: shownRow(picked, rows, kept, order) };
}

describe('Agents pane: an update never moves the view', () => {
  const crew = [cap('kepler', { lastActivityAt: 30 }), cap('bramble', { lastActivityAt: 10 }), cap('quill', { lastActivityAt: 5 })];

  it('arrives on the first row when nothing is picked or on screen yet', () => {
    expect(agents(crew, [`${CANVAS}:a`], [], null, null).shown).toBe('capy:kepler');
  });

  it('stays on the row on screen when another Captain posts and sorts to the top', () => {
    const posted = crew.map((c) => (c.id === 'bramble' ? { ...c, lastActivityAt: 99 } : c));
    const after = agents(posted, [`${CANVAS}:a`], [], null, 'capy:kepler');
    expect(after.top).toBe('capy:bramble');
    expect(after.shown).toBe('capy:kepler');
  });

  it('stays on the row on screen when another Captain starts needing you', () => {
    const needs = crew.map((c) => (c.id === 'quill' ? { ...c, needsYou: true, status: 'waiting' as const } : c));
    const after = agents(needs, [], [], null, 'capy:kepler');
    expect(after.top).toBe('capy:quill');
    expect(after.shown).toBe('capy:kepler');
  });

  it('stays on the row on screen when a brand-new agent sends its first message', () => {
    const after = agents([cap('brandNew', { needsYou: true, lastActivityAt: 100 }), ...crew], [`${CANVAS}:new`, `${CANVAS}:a`], [], null, `${CANVAS}:a`);
    expect(after.top).toBe('capy:brandNew');
    expect(after.shown).toBe(`${CANVAS}:a`);
  });

  it('stays on the row on screen when a poll or reconnect brings a whole new order', () => {
    const reordered = crew.map((c, i) => ({ ...c, lastActivityAt: 100 - (2 - i) * 10 })).reverse();
    expect(agents(reordered, [`${CANVAS}:b`, `${CANVAS}:a`], [], null, `${CANVAS}:a`).shown).toBe(`${CANVAS}:a`);
  });

  it('stays on the picked chat when an update moves it to Archived (cleared after finishing)', () => {
    expect(agents(crew, [`${CANVAS}:b`], [`${CANVAS}:a`], `${CANVAS}:a`, `${CANVAS}:a`).shown).toBe(`${CANVAS}:a`);
  });

  it('stays on the Captain on screen when it is cleared from another device', () => {
    const cleared = crew.map((c) => (c.id === 'kepler' ? { ...c, cleared: true } : c));
    expect(agents(cleared, [], [], null, 'capy:kepler').shown).toBe('capy:kepler');
  });

  it('shows what you pick, wherever it sits in the list', () => {
    expect(agents(crew, [`${CANVAS}:a`], [], 'capy:quill', 'capy:kepler').shown).toBe('capy:quill');
  });

  it('stays on the row on screen while the lists are still loading, as at launch, and once they arrive reordered', () => {
    expect(shownRow(null, null, `${CANVAS}:a`)).toBe(`${CANVAS}:a`);
    expect(shownRow('capy:quill', null, `${CANVAS}:a`)).toBe('capy:quill');
    const posted = crew.map((c) => (c.id === 'quill' ? { ...c, lastActivityAt: 99 } : c));
    expect(agents(posted, [`${CANVAS}:a`], [], null, `${CANVAS}:a`).shown).toBe(`${CANVAS}:a`);
  });

  it('moves on only when the row on screen is gone altogether', () => {
    expect(agents(crew.filter((c) => c.id !== 'kepler'), [], [], null, 'capy:kepler').shown).toBe('capy:bramble');
  });

  it('stays on the row on screen when you pin or unpin it, or another row, and the list reorders', () => {
    const pinned = (id: string) => crew.map((c) => (c.id === id ? { ...c, pinnedAt: 1 } : c));
    expect(agents(pinned('quill'), [`${CANVAS}:a`], [], null, 'capy:bramble')).toEqual({ top: 'capy:quill', shown: 'capy:bramble' });
    expect(agents(pinned('bramble'), [`${CANVAS}:a`], [], 'capy:bramble', 'capy:bramble').shown).toBe('capy:bramble');
    expect(agents(crew, [`${CANVAS}:a`], [], 'capy:quill', 'capy:quill').shown).toBe('capy:quill');
  });

  it('draws pinned Captains and chats first, then the other Captains, then the other chats', () => {
    const { order } = agentRows(panelSections([{ id: 'x' }, { id: 'y', pinnedAt: 2 }], [chat('a'), { ...chat('b'), pinnedAt: 1 }]), [], [], false);
    expect(order).toEqual(['capy:y', 'b', 'capy:x', 'a']);
  });

  it('keeps Archived rows out of the drawn order, and draws only them while Archived is open', () => {
    expect(agentRows(panelSections([live('x')], [chat('a')]), [{ id: 'y' }], [chat('b')], false)).toEqual({ order: ['capy:x', 'a'], rows: ['capy:x', 'a', 'capy:y', 'b'] });
    expect(agentRows(panelSections([live('x')], [chat('a')]), [{ id: 'y' }], [chat('b')], true).order).toEqual(['capy:y', 'b']);
  });

  it('draws the starter agent alone in an empty workspace', () => {
    expect(agentRows(panelSections([], []), [], [], false)).toEqual({ order: ['starter'], rows: ['starter'] });
  });
});

const item = (id: string, createdAt: number, extra: Partial<InboxItem> = {}): InboxItem => ({
  _id: id, provider: 'slack', connectionId: 'c', externalId: id, kind: 'mention', title: id, body: id, author: 'Ana', context: '#design', url: 'https://slack.com', createdAt, read: false, archived: false, ...extra,
});

describe('Inbox pane: an arriving item never takes the pane', () => {
  const shown = (items: InboxItem[], picked: string | null, kept: string | null) => {
    const list = filterInbox(items, 'all', picked ?? kept);
    return shownRow(picked, list.map((i) => i._id), kept);
  };

  it('stays on the item on screen when a new one arrives on top', () => {
    const before = [item('a', 2), item('b', 1)];
    expect(shown(before, null, null)).toBe('a');
    expect(shown([item('new', 3), ...before], null, 'a')).toBe('a');
  });

  it('stays on the item on screen when it is archived from another device', () => {
    expect(shown([item('new', 3), item('a', 2, { archived: true })], null, 'a')).toBe('a');
  });

  it('shows the item you pick', () => {
    expect(shown([item('new', 3), item('a', 2)], 'new', 'a')).toBe('new');
  });
});
