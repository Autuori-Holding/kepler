import { describe, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => {
  const saved = new Map<string, string>();
  globalThis.localStorage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) } as Storage;
  return saved;
});

import { openAgents } from './actions';
import { getUI, setUI } from './store';
import { openTab } from './Tabs';
import { sortCaptains, type Captain } from '../../shared/captains';
import { panelSections } from '../../shared/agentsPanel';
import { agentRows, shownRow } from '../../shared/shownRow';
import { CANVAS } from '../../shared/canvasAgent';

const cap = (id: string, extra: Partial<Captain> = {}): Captain => ({ id, name: id, color: '#000', avatar: { emoji: '⭐' }, status: 'idle', needsYou: false, crewNeedsYou: 0, crewCount: 0, unread: false, lastActivityAt: 0, ...extra });

/** The agents panel as Agents.tsx draws it for these Captains: the row it shows, which it then keeps as on screen and last seen. */
function pane(captains: Captain[]): { top: string | undefined; shown: string | null } {
  const { order, rows } = agentRows(panelSections(sortCaptains(captains), []), [], [], false);
  const shown = shownRow(getUI().agentChat, rows, getUI().agentShown, order);
  setUI({ agentShown: shown, ...(shown ? { agentLast: shown } : {}) });
  return { top: order[0], shown };
}

const before = [cap('juniper', { lastActivityAt: 50 }), cap('halcyon', { lastActivityAt: 40 }), cap('bramble', { lastActivityAt: 30 })];
/** Juniper passes a message on to Halcyon, which starts working on it and sorts to the top. */
const relayed = before.map((c) => (c.id === 'halcyon' ? { ...c, status: 'working' as const, lastActivityAt: 60 } : c));

describe('going to Agents never lands on the Captain an agent just messaged', () => {
  it('opens on the Captain you were reading after Juniper relays to another Captain', () => {
    openTab({ kind: 'tasks' });
    openAgents();
    expect(pane(before).shown).toBe('capy:juniper');
    openTab({ kind: 'inbox' });
    openAgents();
    const after = pane(relayed);
    expect(after.top).toBe('capy:halcyon');
    expect(after.shown).toBe('capy:juniper');
  });

  it('opens on a Captain you picked, after a crew report reorders the list', () => {
    setUI({ agentChat: 'capy:bramble', agentShown: 'capy:bramble' });
    expect(pane(relayed).shown).toBe('capy:bramble');
    openTab({ kind: 'cal' });
    openAgents();
    expect(getUI().agentChat).toBeNull();
    expect(pane(relayed.map((c) => (c.id === 'juniper' ? { ...c, lastActivityAt: 99 } : c))).shown).toBe('capy:bramble');
  });

  it('still lands on the top row the very first time, with nothing seen before', () => {
    setUI({ agentLast: null });
    openTab({ kind: 'tasks' });
    openAgents();
    expect(pane(relayed).shown).toBe('capy:halcyon');
  });

  it('remembers the last chat across a relaunch', async () => {
    setUI({ agentLast: 'capy:juniper' });
    expect(saved.get('kepler.agentLast')).toBe('capy:juniper');
    vi.resetModules();
    const store = await import('./store');
    expect(store.getUI().agentLast).toBe('capy:juniper');
  });

  it('opens on the chat asked for (a link, a notification, the Inbox) whatever was last', () => {
    openTab({ kind: 'tasks' });
    openAgents(`${CANVAS}:board:chat`);
    expect(getUI().agentFocus).toBe(`${CANVAS}:board:chat`);
  });
});
