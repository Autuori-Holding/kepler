/** `copy` tells apart tabs that show the same page; the first such tab has none, duplicates count up from 2. */
export type PageRoute =
  | { kind: 'tasks' | 'cal' | 'documents' | 'inbox' | 'agents' | 'settings'; copy?: number }
  | { kind: 'project' | 'document' | 'chat'; id: string; copy?: number };

/** A task page remembers the page it was opened from, so Escape can go back to it. */
export type TabRoute = PageRoute | { kind: 'task'; id: string; from?: PageRoute; copy?: number };

export interface TabsState {
  tabs: TabRoute[];
  active: string;
}

export const TABS_STORAGE_KEY = 'kepler.tabs';
export const TAB_VIEWS_STORAGE_KEY = 'kepler.tabViews';

/** A tab's own view settings (filters, calendar view and date, scroll); the app decides what goes in. */
export type TabView = Record<string, unknown>;
export type TabViews = Record<string, TabView>;

/** What a tab keeps only while Kepler runs and never writes to disk: the calendar's date, so every launch opens on today. */
const SESSION_ONLY = ['anchor'];

const lasting = (view: TabView): TabView => (view && typeof view === 'object' && !Array.isArray(view) ? Object.fromEntries(Object.entries(view).filter(([key]) => !SESSION_ONLY.includes(key))) : view);

/** The page a route shows, ignoring which copy of it a tab is. */
export const pageKey = (route: TabRoute): string => 'id' in route ? `${route.kind}:${route.id}` : route.kind;

/** A tab's identity: its page, plus the copy number for a duplicate. */
export const routeKey = (route: TabRoute): string => route.copy ? `${pageKey(route)}~${route.copy}` : pageKey(route);

export const initialTabs = (): TabsState => ({ tabs: [{ kind: 'tasks' }], active: 'tasks' });

export function activeRoute(state: TabsState): TabRoute {
  return state.tabs.find((route) => routeKey(route) === state.active) ?? state.tabs[0] ?? { kind: 'tasks' };
}

/** The + menu: a new tab, or the existing one if that route is already open. */
export function addRoute(state: TabsState, route: TabRoute): TabsState {
  const active = routeKey(route);
  if (state.active === active) return state;
  return { tabs: state.tabs.some((tab) => routeKey(tab) === active) ? state.tabs : [...state.tabs, route], active };
}

/**
 * Everywhere else: navigate inside the current tab, or switch to the tab that already shows the route.
 * Agents is the exception: each Agents tab holds its own chat, so going to Agents turns the current tab into one
 * (numbered when another Agents tab is open) and never takes over another tab.
 */
export function openRoute(state: TabsState, route: TabRoute): TabsState {
  const active = routeKey(route), at = state.tabs.findIndex((tab) => routeKey(tab) === state.active);
  if (route.kind === 'agents' && at >= 0) {
    if (state.tabs[at].kind === 'agents') return state;
    const free = state.tabs.some((tab) => routeKey(tab) === active) ? nextCopy(state, route) : route;
    return { tabs: state.tabs.map((tab, i) => (i === at ? free : tab)), active: routeKey(free) };
  }
  if (state.active === active || (!route.copy && at >= 0 && pageKey(state.tabs[at]) === pageKey(route))) return state;
  const existing = state.tabs.find((tab) => routeKey(tab) === active) ?? state.tabs.find((tab) => pageKey(tab) === pageKey(route));
  if (existing) return { ...state, active: routeKey(existing) };
  if (at < 0) return addRoute(state, route);
  return { tabs: state.tabs.map((tab, i) => (i === at ? route : tab)), active };
}

/** The route numbered as the first copy no open tab has. */
function nextCopy(state: TabsState, route: TabRoute): TabRoute {
  const keys = new Set(state.tabs.map(routeKey));
  let copy = 2;
  while (keys.has(routeKey({ ...route, copy }))) copy++;
  return { ...route, copy };
}

const insertAfter = (state: TabsState, at: number, route: TabRoute): TabsState =>
  ({ tabs: [...state.tabs.slice(0, at + 1), route, ...state.tabs.slice(at + 1)], active: routeKey(route) });

/** The + button and ⌘T: a copy of a tab, right after it, that becomes the active tab. Settings is never copied. */
export function duplicateTab(state: TabsState, key: string = state.active): TabsState {
  const at = state.tabs.findIndex((tab) => routeKey(tab) === key);
  if (at < 0 || state.tabs[at].kind === 'settings') return state;
  return insertAfter(state, at, nextCopy(state, state.tabs[at]));
}

/** A link that opens in a new tab (an agent chat): always a tab of its own, right after the active one. Settings has one tab at most, so it focuses the open one. */
export function newTab(state: TabsState, route: TabRoute): TabsState {
  const open = state.tabs.some((tab) => routeKey(tab) === routeKey(route));
  if (open && route.kind === 'settings') return selectTab(state, routeKey(route));
  return insertAfter(state, state.tabs.findIndex((tab) => routeKey(tab) === state.active), open ? nextCopy(state, route) : route);
}

/** Dragging a tab: moves it to `index` in the strip, keeping the active tab. */
export function moveTab(state: TabsState, key: string, index: number): TabsState {
  const from = state.tabs.findIndex((tab) => routeKey(tab) === key), to = Math.max(0, Math.min(state.tabs.length - 1, Math.round(index)));
  if (from < 0 || from === to) return state;
  const tabs = state.tabs.filter((_, i) => i !== from);
  tabs.splice(to, 0, state.tabs[from]);
  return { ...state, tabs };
}

/**
 * Where a dragged tab lands: `raw` is the pointer's travel, clamped to the strip. The tab takes a neighbour's slot once
 * its leading edge passes that neighbour's midpoint, so the first and last slots are reachable whatever the widths.
 */
export function dragSlot(lefts: number[], widths: number[], from: number, raw: number): { dx: number; to: number } {
  const last = lefts.length - 1;
  const dx = Math.max(lefts[0] - lefts[from], Math.min(lefts[last] + widths[last] - lefts[from] - widths[from], raw));
  const start = lefts[from] + dx, end = start + widths[from];
  let to = from;
  for (let i = 0; i < from; i++) if (start < lefts[i] + widths[i] / 2) to--;
  for (let i = from + 1; i <= last; i++) if (end > lefts[i] + widths[i] / 2) to++;
  return { dx, to };
}

/** Opens a task page in the current tab; moving between task pages keeps the original page to go back to. */
export function openTaskRoute(state: TabsState, id: string): TabsState {
  const current = activeRoute(state), from = current.kind === 'task' ? current.from : current;
  return openRoute(state, from ? { kind: 'task', id, from } : { kind: 'task', id });
}

/** Leaves a task page for the page it was opened from, in the same tab. */
export function backRoute(state: TabsState): TabsState {
  const current = activeRoute(state);
  if (current.kind !== 'task') return state;
  const to = current.from ?? { kind: 'tasks' }, key = routeKey(to);
  if (!state.tabs.some((tab) => routeKey(tab) === key)) return { tabs: state.tabs.map((tab) => (routeKey(tab) === state.active ? to : tab)), active: key };
  return { tabs: state.tabs.filter((tab) => routeKey(tab) !== state.active), active: key };
}

export function selectTab(state: TabsState, key: string): TabsState {
  return state.active === key || !state.tabs.some((route) => routeKey(route) === key) ? state : { ...state, active: key };
}

export function closeTab(state: TabsState, key: string = state.active): TabsState {
  const index = state.tabs.findIndex((route) => routeKey(route) === key);
  if (index < 0) return state;
  const tabs = state.tabs.filter((_, i) => i !== index);
  if (!tabs.length) return initialTabs();
  return { tabs, active: key === state.active ? routeKey(tabs[Math.min(index, tabs.length - 1)]) : state.active };
}

const withCopy = <T extends TabRoute>(route: T, value: object): T =>
  'copy' in value && typeof value.copy === 'number' && Number.isInteger(value.copy) && value.copy >= 2 ? { ...route, copy: value.copy } : route;

function parsePage(value: unknown): PageRoute | null {
  if (!value || typeof value !== 'object' || !('kind' in value)) return null;
  const { kind } = value;
  if (kind === 'tasks' || kind === 'cal' || kind === 'documents' || kind === 'inbox' || kind === 'agents') return withCopy({ kind }, value);
  if (kind === 'settings') return { kind };
  if ((kind === 'project' || kind === 'document' || kind === 'chat') && 'id' in value && typeof value.id === 'string' && value.id.trim()) return withCopy({ kind, id: value.id }, value);
  return null;
}

export function parseRoute(value: unknown): TabRoute | null {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'task') return parsePage(value);
  if (!('id' in value) || typeof value.id !== 'string' || !value.id.trim()) return null;
  const from = 'from' in value ? parsePage(value.from) : null;
  return withCopy(from ? { kind: 'task', id: value.id, from } : { kind: 'task', id: value.id }, value);
}

export function restoreTabs(raw: string | null): TabsState {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('tabs' in value) || !Array.isArray(value.tabs)) return initialTabs();
    const tabs: TabRoute[] = [], keys = new Set<string>();
    for (const item of value.tabs) {
      const route = parseRoute(item);
      if (!route || keys.has(routeKey(route))) continue;
      keys.add(routeKey(route));
      tabs.push(route);
    }
    if (!tabs.length) return initialTabs();
    const active = 'active' in value && typeof value.active === 'string' && keys.has(value.active) ? value.active : routeKey(tabs[0]);
    return { tabs, active };
  } catch {
    return initialTabs();
  }
}

export function serializeTabs(state: TabsState): string {
  return JSON.stringify({ version: 1, ...state });
}

/** Back and forward return to the exact tab a page was in when it is still open. */
const revisit = (state: TabsState, route: TabRoute): TabsState =>
  state.tabs.some((tab) => routeKey(tab) === routeKey(route)) ? selectTab(state, routeKey(route)) : openRoute(state, route);

/** Keeps each tab's view with it: a tab that is new after a change (a duplicate, or a page opened in place) starts from the active tab's view, and closed tabs drop theirs. */
export function carryViews(prev: TabsState, next: TabsState, views: TabViews): TabViews {
  const carried: TabViews = {}, from = views[prev.active];
  for (const tab of next.tabs) {
    const key = routeKey(tab), view = views[key] ?? from;
    if (view) carried[key] = view;
  }
  return carried;
}

export function restoreViews(raw: string | null, state: TabsState): TabViews {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('views' in value) || !value.views || typeof value.views !== 'object') return {};
    const stored = value.views as Record<string, unknown>, views: TabViews = {};
    for (const tab of state.tabs) {
      const key = routeKey(tab), view = stored[key];
      if (view && typeof view === 'object' && !Array.isArray(view)) views[key] = lasting(view as TabView);
    }
    return views;
  } catch {
    return {};
  }
}

export const serializeViews = (views: TabViews): string => JSON.stringify({ version: 1, views: Object.fromEntries(Object.entries(views).map(([key, view]) => [key, lasting(view)])) });

export function createTabsStore(storage?: Pick<Storage, 'getItem' | 'setItem'>) {
  let state = initialTabs(), views: TabViews = {};
  try {
    state = restoreTabs(storage?.getItem(TABS_STORAGE_KEY) ?? null);
    views = restoreViews(storage?.getItem(TAB_VIEWS_STORAGE_KEY) ?? null, state);
  } catch {}
  let pendingView: TabView | undefined = views[state.active];
  const saveViews = () => {
    try {
      storage?.setItem(TAB_VIEWS_STORAGE_KEY, serializeViews(views));
    } catch {}
  };
  if (Object.keys(views).length) saveViews();
  let history = [activeRoute(state)], cursor = 0;
  let historyState = { canBack: false, canForward: false };
  const listeners = new Set<() => void>();
  const update = (next: TabsState, track = true): void => {
    if (state === next) return;
    if (track && routeKey(activeRoute(state)) !== routeKey(activeRoute(next))) {
      history = [...history.slice(0, cursor + 1), activeRoute(next)].slice(-50);
      cursor = history.length - 1;
    }
    historyState = { canBack: cursor > 0, canForward: cursor < history.length - 1 };
    const switched = next.active !== state.active && state.tabs.some((tab) => routeKey(tab) === next.active);
    views = carryViews(state, next, views);
    pendingView = switched ? views[next.active] : undefined;
    state = next;
    saveViews();
    try {
      storage?.setItem(TABS_STORAGE_KEY, serializeTabs(state));
    } catch {}
    for (const listener of listeners) listener();
  };
  return {
    getState: () => state,
    getHistory: () => historyState,
    /** The view a tab keeps; undefined until the app records one for it. */
    getView: (key: string = state.active): TabView | undefined => views[key],
    /** Every open tab's view, for what the strip shows on each tab (an Agents tab's chat). */
    getViews: (): TabViews => views,
    /** Records the active tab's current view. */
    setView: (view: TabView) => {
      if (JSON.stringify(views[state.active]) === JSON.stringify(view)) return;
      views = { ...views, [state.active]: view };
      saveViews();
      for (const listener of listeners) listener();
    },
    /** After switching to another open tab (or at launch), the view to show there, once. */
    takeView: (): TabView | undefined => {
      const view = pendingView;
      pendingView = undefined;
      return view;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    open: (route: TabRoute) => update(openRoute(state, route)),
    add: (route: TabRoute) => update(addRoute(state, route)),
    select: (key: string) => update(selectTab(state, key)),
    close: (key?: string) => update(closeTab(state, key)),
    openTask: (id: string) => update(openTaskRoute(state, id)),
    duplicate: (key?: string) => update(duplicateTab(state, key)),
    newTab: (route: TabRoute) => update(newTab(state, route)),
    move: (key: string, index: number) => update(moveTab(state, key, index)),
    back: () => {
      const next = backRoute(state);
      if (cursor > 0 && routeKey(history[cursor - 1]) === routeKey(activeRoute(next))) {
        cursor--;
        update(next, false);
      } else update(next);
    },
    previous: () => {
      if (cursor > 0) update(revisit(state, history[--cursor]), false);
    },
    next: () => {
      if (cursor < history.length - 1) update(revisit(state, history[++cursor]), false);
    },
  };
}

/** The tab ⌘1–8 picks by its place in the strip, with ⌘9 (index -1) always the last tab. */
export const tabAt = (state: TabsState, index: number): TabRoute | undefined => state.tabs[index === -1 ? state.tabs.length - 1 : index];

export type TabShortcut = { kind: 'duplicate' | 'close' | 'back' | 'forward' } | { kind: 'select'; index: number };

export function tabShortcut(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat' | 'defaultPrevented' | 'isComposing'>): TabShortcut | null {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) return null;
  const key = event.key.toLowerCase();
  if (key === 't') return { kind: 'duplicate' };
  if (key === 'w') return { kind: 'close' };
  if (key === '[') return { kind: 'back' };
  if (key === ']') return { kind: 'forward' };
  if (/^[1-9]$/.test(key)) return { kind: 'select', index: key === '9' ? -1 : Number(key) - 1 };
  return null;
}
