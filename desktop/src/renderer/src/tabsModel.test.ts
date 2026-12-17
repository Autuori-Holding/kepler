import { describe, expect, it, vi } from 'vitest';
import { activeRoute, addRoute, backRoute, carryViews, closeTab, createTabsStore, dragSlot, duplicateTab, newTab, restoreViews, serializeViews, TAB_VIEWS_STORAGE_KEY, initialTabs, moveTab, openRoute, openTaskRoute, parseRoute, restoreTabs, routeKey, selectTab, serializeTabs, tabAt, tabShortcut, TABS_STORAGE_KEY, type TabRoute, type TabsState } from './tabsModel';
import { CANVAS } from '../../shared/canvasAgent';

const routes: TabRoute[] = [{ kind: 'tasks' }, { kind: 'cal' }, { kind: 'project', id: 'p1' }, { kind: 'documents' }, { kind: 'document', id: 'd1' }];
const allTabs = () => routes.reduce(addRoute, initialTabs());

describe('tab navigation', () => {
  it('moves backward and forward through pages, then drops the forward branch on new navigation', () => {
    const store = createTabsStore();
    store.open({ kind: 'cal' });
    store.open({ kind: 'documents' });
    expect(store.getHistory()).toEqual({ canBack: true, canForward: false });
    store.previous();
    expect(activeRoute(store.getState())).toEqual({ kind: 'cal' });
    expect(store.getHistory()).toEqual({ canBack: true, canForward: true });
    store.next();
    expect(activeRoute(store.getState())).toEqual({ kind: 'documents' });
    store.previous();
    store.open({ kind: 'inbox' });
    expect(store.getHistory()).toEqual({ canBack: true, canForward: false });
    store.next();
    expect(activeRoute(store.getState())).toEqual({ kind: 'inbox' });
  });

  it('keeps forward navigation after leaving a task page via Escape', () => {
    const store = createTabsStore();
    store.openTask('t1');
    store.back();
    expect(activeRoute(store.getState())).toEqual({ kind: 'tasks' });
    expect(store.getHistory()).toEqual({ canBack: false, canForward: true });
    store.next();
    expect(activeRoute(store.getState())).toEqual({ kind: 'task', id: 't1', from: { kind: 'tasks' } });
  });

  it('opens every supported route and selects the new tab', () => {
    const state = allTabs();
    expect(state.tabs).toEqual(routes);
    expect(activeRoute(state)).toEqual(routes[4]);
    expect(state.active).toBe('document:d1');
  });

  it('deduplicates routes without moving existing tabs', () => {
    const state = addRoute(allTabs(), { kind: 'project', id: 'p1' });
    expect(state.tabs).toEqual(routes);
    expect(state.active).toBe('project:p1');
    expect(addRoute(state, { kind: 'project', id: 'p1' })).toBe(state);
  });

  it('navigates inside the current tab instead of adding one', () => {
    const state = openRoute(openRoute(initialTabs(), { kind: 'cal' }), { kind: 'project', id: 'p1' });
    expect(state).toEqual({ tabs: [{ kind: 'project', id: 'p1' }], active: 'project:p1' });
    const two = addRoute(state, { kind: 'documents' });
    expect(openRoute(two, { kind: 'inbox' })).toEqual({ tabs: [{ kind: 'project', id: 'p1' }, { kind: 'inbox' }], active: 'inbox' });
  });

  it('switches to the tab that already shows a route rather than duplicating it', () => {
    const state = addRoute(addRoute(initialTabs(), { kind: 'cal' }), { kind: 'inbox' });
    expect(openRoute(state, { kind: 'tasks' })).toEqual({ ...state, active: 'tasks' });
  });

  it('keeps project and document ids in separate namespaces', () => {
    const state = addRoute(addRoute(initialTabs(), { kind: 'project', id: 'same:id' }), { kind: 'document', id: 'same:id' });
    expect(state.tabs).toHaveLength(3);
  });

  it('selects existing tabs and ignores missing ones', () => {
    const state = allTabs();
    expect(activeRoute(selectTab(state, 'cal'))).toEqual({ kind: 'cal' });
    expect(selectTab(state, 'missing')).toBe(state);
  });

  it('selects the next tab when closing the active tab, or the previous tab at the end', () => {
    expect(closeTab(selectTab(allTabs(), 'project:p1')).active).toBe('documents');
    expect(closeTab(allTabs()).active).toBe('documents');
  });

  it('preserves the active tab when closing a background tab', () => {
    expect(closeTab(allTabs(), 'tasks').active).toBe('document:d1');
    const state = allTabs();
    expect(closeTab(state, 'missing')).toBe(state);
  });

  it('keeps a Tasks tab when the last tab is closed', () => {
    expect(closeTab(initialTabs())).toEqual(initialTabs());
    expect(closeTab({ tabs: [{ kind: 'document', id: 'd1' }], active: 'document:d1' })).toEqual(initialTabs());
  });
});

describe('tab persistence', () => {
  it('restores tab order and the active route across relaunch', () => {
    expect(restoreTabs(serializeTabs(allTabs()))).toEqual(allTabs());
  });

  it.each([null, '', 'broken', 'null', '[]', '{}', '{"version":2,"tabs":[]}', '{"version":1,"tabs":[]}'])('falls back safely for invalid storage %s', (raw) => {
    expect(restoreTabs(raw)).toEqual(initialTabs());
  });

  it('drops malformed routes and duplicates and uses the first valid tab if the active tab is invalid', () => {
    const state = restoreTabs(JSON.stringify({ version: 1, tabs: [null, {}, { kind: 'unknown' }, { kind: 'project' }, { kind: 'document', id: ' ' }, { kind: 'cal', extra: true }, { kind: 'cal' }, { kind: 'project', id: 'p1' }], active: 'missing' }));
    expect(state).toEqual({ tabs: [{ kind: 'cal' }, { kind: 'project', id: 'p1' }], active: 'cal' });
  });

  it('writes after opening, selecting and closing and restores in a new store', () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: vi.fn((key: string, value: string) => { values.set(key, value); }) };
    const store = createTabsStore(storage), listener = vi.fn(), unsubscribe = store.subscribe(listener);
    store.add({ kind: 'cal' });
    store.add({ kind: 'document', id: 'd1' });
    store.select('tasks');
    store.close('cal');
    expect(listener).toHaveBeenCalledTimes(4);
    expect(storage.setItem).toHaveBeenLastCalledWith(TABS_STORAGE_KEY, serializeTabs(store.getState()));
    expect(createTabsStore(storage).getState()).toEqual(store.getState());
    unsubscribe();
    store.open({ kind: 'documents' });
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it('keeps navigation working when storage is inaccessible or full', () => {
    const store = createTabsStore({ getItem: () => { throw Error('blocked'); }, setItem: () => { throw Error('full'); } });
    store.open({ kind: 'cal' });
    expect(routeKey(activeRoute(store.getState()))).toBe('cal');
    store.close();
    expect(store.getState()).toEqual(initialTabs());
  });
});

describe('task pages', () => {
  it('opens a task in the current tab and remembers the page it came from', () => {
    const state = openTaskRoute(addRoute(initialTabs(), { kind: 'project', id: 'p1' }), 't1');
    expect(state).toEqual({ tabs: [{ kind: 'tasks' }, { kind: 'task', id: 't1', from: { kind: 'project', id: 'p1' } }], active: 'task:t1' });
  });

  it('keeps the original page when moving between task pages', () => {
    const state = openTaskRoute(openTaskRoute(initialTabs(), 't1'), 't2');
    expect(state).toEqual({ tabs: [{ kind: 'task', id: 't2', from: { kind: 'tasks' } }], active: 'task:t2' });
  });

  it('goes back in place, or to the tab that already shows the page', () => {
    expect(backRoute(openTaskRoute(openRoute(initialTabs(), { kind: 'cal' }), 't1'))).toEqual({ tabs: [{ kind: 'cal' }], active: 'cal' });
    const two = addRoute(openTaskRoute(initialTabs(), 't1'), { kind: 'tasks' });
    expect(backRoute(selectTab(two, 'task:t1'))).toEqual({ tabs: [{ kind: 'tasks' }], active: 'tasks' });
    expect(backRoute({ tabs: [{ kind: 'task', id: 't1' }], active: 'task:t1' })).toEqual(initialTabs());
    const list = initialTabs();
    expect(backRoute(list)).toBe(list);
  });

  it('parses task routes and drops a malformed origin', () => {
    expect(parseRoute({ kind: 'task', id: 't1', from: { kind: 'project', id: 'p1' } })).toEqual({ kind: 'task', id: 't1', from: { kind: 'project', id: 'p1' } });
    expect(parseRoute({ kind: 'task', id: 't1', from: { kind: 'task', id: 't0' } })).toEqual({ kind: 'task', id: 't1' });
    expect(parseRoute({ kind: 'task', id: ' ' })).toBeNull();
    expect(parseRoute({ kind: 'task' })).toBeNull();
  });

  it('restores an open task page across relaunch', () => {
    const state = openTaskRoute(addRoute(initialTabs(), { kind: 'cal' }), 't1');
    expect(restoreTabs(serializeTabs(state))).toEqual(state);
  });
});

describe('reordering tabs', () => {
  it('moves a dragged tab to its drop slot and keeps the active tab', () => {
    const state = allTabs();
    expect(moveTab(state, 'tasks', 3).tabs.map(routeKey)).toEqual(['cal', 'project:p1', 'documents', 'tasks', 'document:d1']);
    expect(moveTab(state, 'document:d1', 0).tabs.map(routeKey)).toEqual(['document:d1', 'tasks', 'cal', 'project:p1', 'documents']);
    expect(moveTab(state, 'tasks', 3).active).toBe('document:d1');
  });

  it('clamps out-of-range slots and ignores no-op or missing moves', () => {
    const state = allTabs();
    expect(moveTab(state, 'tasks', 99).tabs.map(routeKey).at(-1)).toBe('tasks');
    expect(moveTab(state, 'cal', -4).tabs[0]).toEqual({ kind: 'cal' });
    expect(moveTab(state, 'cal', 1)).toBe(state);
    expect(moveTab(state, 'missing', 0)).toBe(state);
  });

  it('persists the new order across relaunch', () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const store = createTabsStore(storage);
    store.add({ kind: 'cal' });
    store.add({ kind: 'inbox' });
    store.move('inbox', 0);
    store.move('tasks', 2);
    const relaunched = createTabsStore(storage).getState();
    expect(relaunched.tabs).toEqual([{ kind: 'inbox' }, { kind: 'cal' }, { kind: 'tasks' }]);
    expect(relaunched.active).toBe('inbox');
  });

  const ids = (order: string): TabsState => ({ tabs: [...order].map((id) => ({ kind: 'project', id })), active: 'project:a' });
  const order = (state: TabsState): string => state.tabs.map((tab) => ('id' in tab ? tab.id : '?')).join('');
  it.each([
    ['ab', 'a', 1, 'ba'], ['ab', 'b', 0, 'ba'],
    ['abc', 'a', 1, 'bac'], ['abc', 'a', 2, 'bca'], ['abc', 'b', 0, 'bac'], ['abc', 'b', 2, 'acb'], ['abc', 'c', 0, 'cab'], ['abc', 'c', 1, 'acb'],
    ['abcd', 'a', 1, 'bacd'], ['abcd', 'a', 2, 'bcad'], ['abcd', 'a', 3, 'bcda'], ['abcd', 'b', 0, 'bacd'], ['abcd', 'b', 2, 'acbd'], ['abcd', 'b', 3, 'acdb'],
    ['abcd', 'c', 0, 'cabd'], ['abcd', 'c', 1, 'acbd'], ['abcd', 'c', 3, 'abdc'], ['abcd', 'd', 0, 'dabc'], ['abcd', 'd', 1, 'adbc'], ['abcd', 'd', 2, 'abdc'],
  ])('moves %s: tab %s to slot %i gives %s', (from, key, index, expected) => {
    const moved = moveTab(ids(from), `project:${key}`, index);
    expect(order(moved)).toBe(expected);
    expect(moved.active).toBe('project:a');
  });

  it('commits the slot the drag shows, so a drag can always reach the third and last slots', () => {
    const store = createTabsStore({ getItem: () => null, setItem: () => {} });
    store.add({ kind: 'cal' });
    store.add({ kind: 'inbox' });
    const strip = [0, 164, 328], widths = [160, 160, 160];
    store.move('tasks', dragSlot(strip, widths, 0, 400).to);
    expect(store.getState().tabs.map(routeKey)).toEqual(['cal', 'inbox', 'tasks']);
    store.move('inbox', dragSlot(strip, widths, 1, -400).to);
    expect(store.getState().tabs.map(routeKey)).toEqual(['inbox', 'cal', 'tasks']);
  });

  it('points command-number shortcuts at the new order', () => {
    const state = moveTab(allTabs(), 'document:d1', 0);
    expect(tabAt(state, 0)).toEqual({ kind: 'document', id: 'd1' });
    expect(tabAt(state, 1)).toEqual({ kind: 'tasks' });
    expect(tabAt(state, -1)).toEqual({ kind: 'documents' });
    expect(tabAt(state, 7)).toBeUndefined();
  });
});

describe('dragging a tab to a slot', () => {
  const strip = (widths: number[], gap = 4) => widths.map((_, i) => widths.slice(0, i).reduce((sum, w) => sum + w + gap, 0));
  const slots = (n: number) => [...Array(n).keys()];

  it.each([2, 3, 4])('drops a tab on any other tab of %i equal tabs, in both directions', (n) => {
    const widths = Array(n).fill(160), lefts = strip(widths);
    for (const from of slots(n)) {
      for (const to of slots(n)) expect(dragSlot(lefts, widths, from, lefts[to] - lefts[from])).toEqual({ dx: lefts[to] - lefts[from], to });
    }
  });

  it.each([2, 3, 4])('reaches the first and last slots of %i equal tabs when dragged past either end', (n) => {
    const widths = Array(n).fill(160), lefts = strip(widths);
    for (const from of slots(n)) {
      expect(dragSlot(lefts, widths, from, 5000).to).toBe(n - 1);
      expect(dragSlot(lefts, widths, from, -5000).to).toBe(0);
    }
  });

  it('swaps once the leading edge passes the neighbour\'s midpoint, not before', () => {
    const widths = [160, 160, 160, 160], lefts = strip(widths);
    expect(dragSlot(lefts, widths, 1, 83).to).toBe(1);
    expect(dragSlot(lefts, widths, 1, 85).to).toBe(2);
    expect(dragSlot(lefts, widths, 1, 85 + 164).to).toBe(3);
    expect(dragSlot(lefts, widths, 2, -83).to).toBe(2);
    expect(dragSlot(lefts, widths, 2, -85).to).toBe(1);
    expect(dragSlot(lefts, widths, 2, -85 - 164).to).toBe(0);
    expect(dragSlot(lefts, widths, 2, 0)).toEqual({ dx: 0, to: 2 });
  });

  it('clamps the drag to the strip and handles a wide tab dragged past narrow ones', () => {
    const widths = [220, 104, 104], lefts = strip(widths);
    expect(dragSlot(lefts, widths, 0, 5000)).toEqual({ dx: 216, to: 2 });
    expect(dragSlot(lefts, widths, 2, -5000)).toEqual({ dx: -lefts[2], to: 0 });
    expect(dragSlot(lefts, widths, 0, 60).to).toBe(1);
  });
});

describe('duplicating tabs', () => {
  it('opens an exact copy right after the current tab and selects it', () => {
    const state = duplicateTab(selectTab(allTabs(), 'cal'));
    expect(state.tabs.map(routeKey)).toEqual(['tasks', 'cal', 'cal~2', 'project:p1', 'documents', 'document:d1']);
    expect(state.active).toBe('cal~2');
    expect(activeRoute(state)).toEqual({ kind: 'cal', copy: 2 });
  });

  it('copies a task page with the page it came from, and numbers further copies', () => {
    const task = openTaskRoute(addRoute(initialTabs(), { kind: 'project', id: 'p1' }), 't1');
    const once = duplicateTab(task), twice = duplicateTab(once, 'task:t1');
    expect(activeRoute(once)).toEqual({ kind: 'task', id: 't1', from: { kind: 'project', id: 'p1' }, copy: 2 });
    expect(twice.tabs.map(routeKey)).toEqual(['tasks', 'task:t1', 'task:t1~3', 'task:t1~2']);
    expect(twice.active).toBe('task:t1~3');
    expect(duplicateTab(task, 'missing')).toBe(task);
  });

  it('opens a link in a tab of its own right after the active tab, numbering it when the page is open', () => {
    const first = newTab(selectTab(allTabs(), 'cal'), { kind: 'agents' });
    expect(first.tabs.map(routeKey)).toEqual(['tasks', 'cal', 'agents', 'project:p1', 'documents', 'document:d1']);
    expect(first.active).toBe('agents');
    const second = newTab(first, { kind: 'agents' });
    expect(second.tabs.map(routeKey)).toEqual(['tasks', 'cal', 'agents', 'agents~2', 'project:p1', 'documents', 'document:d1']);
    expect(newTab(selectTab(second, 'tasks'), { kind: 'agents' }).tabs.map(routeKey).slice(0, 3)).toEqual(['tasks', 'agents~3', 'cal']);
  });

  it('opens Agents in the current tab even when another tab already shows Agents', () => {
    const state = addRoute(addRoute(initialTabs(), { kind: 'agents' }), { kind: 'cal' });
    expect(openRoute(state, { kind: 'agents' })).toEqual({ tabs: [{ kind: 'tasks' }, { kind: 'agents' }, { kind: 'agents', copy: 2 }], active: 'agents~2' });
    const copy = duplicateTab(selectTab(state, 'agents'));
    expect(openRoute(copy, { kind: 'agents' })).toBe(copy);
    expect(openRoute(selectTab(copy, 'tasks'), { kind: 'agents' })).toEqual({ tabs: [{ kind: 'agents', copy: 3 }, { kind: 'agents' }, { kind: 'agents', copy: 2 }, { kind: 'cal' }], active: 'agents~3' });
    expect(openRoute(initialTabs(), { kind: 'agents' })).toEqual({ tabs: [{ kind: 'agents' }], active: 'agents' });
  });

  it('stays on the copy when navigating to the page it already shows', () => {
    const state = duplicateTab(addRoute(initialTabs(), { kind: 'cal' }));
    expect(openRoute(state, { kind: 'cal' })).toBe(state);
    expect(openRoute(state, { kind: 'inbox' })).toEqual({ tabs: [{ kind: 'tasks' }, { kind: 'cal' }, { kind: 'inbox' }], active: 'inbox' });
    expect(openRoute(selectTab(state, 'tasks'), { kind: 'cal' }).active).toBe('cal');
  });

  it('goes back from a task to the copy it was opened in', () => {
    const copy = duplicateTab(initialTabs());
    const state = openTaskRoute(copy, 't1');
    expect(state.tabs.map(routeKey)).toEqual(['tasks', 'task:t1']);
    expect(backRoute(state)).toEqual(copy);
  });

  it('restores duplicates across relaunch and drops invalid copy numbers', () => {
    const state = duplicateTab(duplicateTab(addRoute(initialTabs(), { kind: 'document', id: 'd1' })), 'tasks');
    expect(restoreTabs(serializeTabs(state))).toEqual(state);
    expect(parseRoute({ kind: 'cal', copy: 1 })).toEqual({ kind: 'cal' });
    expect(parseRoute({ kind: 'cal', copy: '2' })).toEqual({ kind: 'cal' });
    expect(parseRoute({ kind: 'cal', copy: 2.5 })).toEqual({ kind: 'cal' });
  });

  it('duplicates through the store, persisting and moving history to the copy', () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const store = createTabsStore(storage);
    store.open({ kind: 'cal' });
    store.duplicate();
    expect(store.getState()).toEqual({ tabs: [{ kind: 'cal' }, { kind: 'cal', copy: 2 }], active: 'cal~2' });
    expect(createTabsStore(storage).getState()).toEqual(store.getState());
    store.previous();
    expect(store.getState().active).toBe('cal');
    store.next();
    expect(store.getState().active).toBe('cal~2');
  });
});

describe('per-tab views', () => {
  const memory = () => {
    const values = new Map<string, string>();
    return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  };

  it('keeps a calendar date in memory for this run and never writes it to disk', () => {
    const storage = memory(), store = createTabsStore(storage);
    store.open({ kind: 'cal' });
    store.setView({ calView: 'week', anchor: { at: 1_796_623_200_000, on: '2026-11-25' } });
    store.add({ kind: 'tasks' });
    store.select('cal');
    expect(store.takeView()).toEqual({ calView: 'week', anchor: { at: 1_796_623_200_000, on: '2026-11-25' } });
    expect(JSON.parse(storage.values.get(TAB_VIEWS_STORAGE_KEY)!)).toEqual({ version: 1, views: { cal: { calView: 'week' }, tasks: { calView: 'week' } } });
    expect(createTabsStore(storage).getView('cal')).toEqual({ calView: 'week' });
  });

  it('forgets a calendar date an older Kepler stored, at launch', () => {
    const storage = memory();
    storage.setItem(TABS_STORAGE_KEY, serializeTabs({ tabs: [{ kind: 'cal' }, { kind: 'chat', id: 'c1' }], active: 'cal' }));
    storage.setItem(TAB_VIEWS_STORAGE_KEY, JSON.stringify({ version: 1, views: { cal: { calView: 'week', anchor: 1_796_623_200_000 }, 'chat:c1': { calView: 'week', anchor: 1_796_623_200_000 } } }));
    const store = createTabsStore(storage);
    expect(store.takeView()).toEqual({ calView: 'week' });
    expect(JSON.parse(storage.values.get(TAB_VIEWS_STORAGE_KEY)!)).toEqual({ version: 1, views: { cal: { calView: 'week' }, 'chat:c1': { calView: 'week' } } });
  });
  const week = { calView: 'week', anchor: null, filters: { tags: [] } };
  const day = { calView: 'day', anchor: 1_761_000_000_000, filters: { tags: ['brand'] } };
  const onDisk = ({ anchor: _, ...view }: Record<string, unknown>) => view;

  it('starts a duplicate from a copy of the view, then changes one tab without touching the other', () => {
    const store = createTabsStore(memory());
    store.open({ kind: 'cal' });
    store.setView(week);
    store.duplicate();
    expect(store.getView('cal~2')).toEqual(week);
    expect(store.takeView()).toBeUndefined();
    store.setView(day);
    expect(store.getView('cal~2')).toEqual(day);
    expect(store.getView('cal')).toEqual(week);
    store.select('cal');
    expect(store.takeView()).toEqual(week);
    store.setView({ ...week, calView: 'month' });
    expect(store.getView('cal~2')).toEqual(day);
    store.select('cal~2');
    expect(store.takeView()).toEqual(day);
  });

  it('turns the current tab into Agents and leaves another Agents tab on its own chat', () => {
    const storage = memory(), store = createTabsStore(storage);
    store.open({ kind: 'agents' });
    store.setView({ agentChat: 'capy:kepler' });
    store.add({ kind: 'cal' });
    store.open({ kind: 'agents' });
    expect(store.getState()).toEqual({ tabs: [{ kind: 'agents' }, { kind: 'agents', copy: 2 }], active: 'agents~2' });
    expect(store.takeView()).toBeUndefined();
    store.setView({ agentChat: `${CANVAS}:board:chat` });
    store.open({ kind: 'agents' });
    expect(store.getState().active).toBe('agents~2');
    expect(store.getViews()).toEqual({ agents: { agentChat: 'capy:kepler' }, 'agents~2': { agentChat: `${CANVAS}:board:chat` } });
    const relaunched = createTabsStore(storage);
    expect(relaunched.getState()).toEqual(store.getState());
    expect(relaunched.getViews()).toEqual(store.getViews());
    expect(relaunched.takeView()).toEqual({ agentChat: `${CANVAS}:board:chat` });
    relaunched.select('agents');
    expect(relaunched.takeView()).toEqual({ agentChat: 'capy:kepler' });
  });

  it('tells the strip when a tab picks another chat, so each Agents tab can show what it is open on', () => {
    const store = createTabsStore(memory()), listener = vi.fn();
    store.open({ kind: 'agents' });
    store.setView({ agentChat: 'capy:cap1' });
    store.duplicate();
    store.subscribe(listener);
    store.setView({ agentChat: `${CANVAS}:board:chat` });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getViews()).toEqual({ agents: { agentChat: 'capy:cap1' }, 'agents~2': { agentChat: `${CANVAS}:board:chat` } });
    store.setView({ agentChat: `${CANVAS}:board:chat` });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('hands over the view only when switching to another open tab', () => {
    const store = createTabsStore(memory());
    store.setView(week);
    store.add({ kind: 'inbox' });
    expect(store.takeView()).toBeUndefined();
    expect(store.getView('inbox')).toEqual(week);
    store.setView(day);
    store.open({ kind: 'documents' });
    expect(store.takeView()).toBeUndefined();
    expect(store.getView('documents')).toEqual(day);
    store.previous();
    expect(store.takeView()).toBeUndefined();
    expect(store.getView('inbox')).toEqual(day);
    store.select('tasks');
    expect(store.takeView()).toEqual(week);
    expect(store.takeView()).toBeUndefined();
  });

  it('keeps each tab view across relaunch and hands the active one over at launch', () => {
    const storage = memory();
    const store = createTabsStore(storage);
    store.open({ kind: 'cal' });
    store.setView(week);
    store.duplicate();
    store.setView(day);
    store.select('cal');
    const relaunched = createTabsStore(storage);
    expect(relaunched.getView('cal')).toEqual(onDisk(week));
    expect(relaunched.getView('cal~2')).toEqual(onDisk(day));
    expect(relaunched.takeView()).toEqual(onDisk(week));
  });

  it('migrates the shared view into the active tab once, and other open tabs start from a copy of it', () => {
    const storage = memory();
    storage.setItem('kepler.tabs', serializeTabs(addRoute(addRoute(initialTabs(), { kind: 'cal' }), { kind: 'inbox' })));
    const store = createTabsStore(storage);
    expect(store.takeView()).toBeUndefined();
    expect(store.getView()).toBeUndefined();
    store.setView(week);
    expect(JSON.parse(storage.values.get(TAB_VIEWS_STORAGE_KEY)!)).toEqual({ version: 1, views: { inbox: onDisk(week) } });
    store.select('cal');
    expect(store.takeView()).toEqual(week);
    store.setView(day);
    expect(store.getView('inbox')).toEqual(week);
    expect(createTabsStore(storage).getView('inbox')).toEqual(onDisk(week));
  });

  it('drops the views of closed tabs', () => {
    const state = addRoute(initialTabs(), { kind: 'cal' }), next = closeTab(state, 'tasks');
    expect(carryViews(state, next, { tasks: week, cal: day })).toEqual({ cal: day });
  });

  it('ignores malformed stored views and views of tabs that are gone', () => {
    const state = addRoute(initialTabs(), { kind: 'cal' });
    expect(restoreViews(serializeViews({ cal: day, gone: week, tasks: [] as unknown as Record<string, unknown> }), state)).toEqual({ cal: onDisk(day) });
    for (const raw of [null, 'broken', '{}', '{"version":2,"views":{}}', '{"version":1,"views":null}']) expect(restoreViews(raw, state)).toEqual({});
  });
});

describe('the Settings tab', () => {
  const settings: TabRoute = { kind: 'settings' };

  it('opens as a tab of its own right after the active tab, and focuses that tab when opened again', () => {
    const state = newTab(selectTab(allTabs(), 'cal'), settings);
    expect(state.tabs.map(routeKey)).toEqual(['tasks', 'cal', 'settings', 'project:p1', 'documents', 'document:d1']);
    expect(activeRoute(state)).toEqual(settings);
    const again = newTab(selectTab(state, 'documents'), settings);
    expect(again.tabs).toEqual(state.tabs);
    expect(again.active).toBe('settings');
    expect(newTab(state, settings)).toBe(state);
  });

  it('is never copied, by duplicating it or by opening it from another tab', () => {
    const state = newTab(initialTabs(), settings);
    expect(duplicateTab(state)).toBe(state);
    expect(addRoute(selectTab(state, 'tasks'), settings)).toEqual(state);
    expect(openRoute(selectTab(state, 'tasks'), settings)).toEqual(state);
    expect(state.tabs.filter((tab) => tab.kind === 'settings')).toHaveLength(1);
  });

  it('selects and closes like any other tab, landing on its neighbour', () => {
    const state = newTab(selectTab(allTabs(), 'cal'), settings);
    expect(selectTab(selectTab(state, 'tasks'), 'settings').active).toBe('settings');
    const closed = closeTab(state);
    expect(closed.tabs.map(routeKey)).toEqual(['tasks', 'cal', 'project:p1', 'documents', 'document:d1']);
    expect(closed.active).toBe('project:p1');
    expect(closeTab(selectTab(state, 'tasks'), 'settings').active).toBe('tasks');
  });

  it('comes back across relaunch, one tab and never a numbered copy', () => {
    const state = newTab(initialTabs(), settings);
    expect(restoreTabs(serializeTabs(state))).toEqual(state);
    expect(parseRoute({ kind: 'settings', copy: 2 })).toEqual(settings);
    expect(restoreTabs(JSON.stringify({ version: 1, tabs: [{ kind: 'settings' }, { kind: 'settings', copy: 2 }, { kind: 'tasks' }], active: 'settings~2' }))).toEqual({ tabs: [settings, { kind: 'tasks' }], active: 'settings' });
  });

  it('closes with command W, and Back brings it back as one tab like any closed page', () => {
    const store = createTabsStore();
    store.newTab(settings);
    expect(store.getState().active).toBe('settings');
    store.close();
    expect(store.getState().tabs.map(routeKey)).toEqual(['tasks']);
    store.previous();
    expect(activeRoute(store.getState())).toEqual(settings);
    expect(store.getState().tabs.filter((tab) => tab.kind === 'settings')).toHaveLength(1);
  });
});

describe('tab shortcuts', () => {
  const event = { key: '', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false, isComposing: false };

  it.each(['t', 'T'])('duplicates the current tab with command %s', (key) => {
    expect(tabShortcut({ ...event, key })).toEqual({ kind: 'duplicate' });
  });

  it('uses command brackets for page history', () => {
    expect(tabShortcut({ ...event, key: '[' })).toEqual({ kind: 'back' });
    expect(tabShortcut({ ...event, key: ']' })).toEqual({ kind: 'forward' });
  });

  it('closes the active tab with command W and supports control on other platforms', () => {
    expect(tabShortcut({ ...event, key: 'w' })).toEqual({ kind: 'close' });
    expect(tabShortcut({ ...event, key: 'w', metaKey: false, ctrlKey: true })).toEqual({ kind: 'close' });
  });

  it.each(['1', '2', '3', '4', '5', '6', '7', '8', '9'])('selects tabs with command %s, reserving 9 for the last tab', (key) => {
    expect(tabShortcut({ ...event, key })).toEqual({ kind: 'select', index: key === '9' ? -1 : Number(key) - 1 });
  });

  it.each([{ metaKey: false }, { altKey: true }, { shiftKey: true }, { repeat: true }, { defaultPrevented: true }, { isComposing: true }, { key: '0' }])('ignores protected or unrelated events %j', (patch) => {
    expect(tabShortcut({ ...event, key: 't', ...patch })).toBeNull();
  });
});
