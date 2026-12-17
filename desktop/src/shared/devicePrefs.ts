// What the Mac's windows keep in localStorage that belongs to the Mac rather than to one account. Each account's windows
// have their own storage (accounts.ts), so switching carries these over from the account being left: how the list
// and calendar look and how wide the sidebar is stay the same in every account. Anything that names an account's
// tasks, projects or tabs (filters, folded groups, the project tab, split panes) stays with its account.

/** Keys carried over whole. */
const WHOLE = ['kepler.split.beta', 'kepler.document-markdown', 'kepler.documents-view', 'kepler.calendarChip'];

/** The display prefs (store.ts PREFS_KEY) carried over field by field; the rest of that object stays the account's. */
const DISPLAY_KEY = 'kepler.display';
const DISPLAY = ['layout', 'group', 'order', 'hidden', 'showEmpty', 'showSubtasks', 'display', 'density', 'weekStart', 'timeFormat', 'sideHidden', 'sideW', 'flight', 'agentListW'];

export const DEVICE_KEYS = [...WHOLE, DISPLAY_KEY];

type Read = (key: string) => string | null;
type Write = { getItem: Read; setItem(key: string, value: string): void; removeItem(key: string): void };

const object = (raw: string | null): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(raw ?? '') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** What to carry from the window being left: each device key's value, or null where it has none. */
export function deviceSeed(read: Read): Record<string, string | null> {
  const seed: Record<string, string | null> = Object.fromEntries(WHOLE.map((k) => [k, read(k)]));
  const display = object(read(DISPLAY_KEY));
  seed[DISPLAY_KEY] = display ? JSON.stringify(Object.fromEntries(DISPLAY.filter((k) => k in display).map((k) => [k, display[k]]))) : null;
  return seed;
}

/** A switch's seed and when the switch happened, as main hands it to a new window's preload. */
export interface SwitchSeed {
  at: number;
  values: Record<string, string | null>;
}

const SEEDED_KEY = 'kepler.seededAt';

/** Applies a switch's seed once per switch, so a window opened later on the same account keeps what changed since. */
export function applySwitchSeed({ at, values }: SwitchSeed, storage: Write): void {
  if (!at || storage.getItem(SEEDED_KEY) === String(at)) return;
  applySeed(values, storage);
  storage.setItem(SEEDED_KEY, String(at));
}

/** Applies a seed to the next account's storage before its page reads it. An empty seed changes nothing. */
export function applySeed(seed: Record<string, string | null>, storage: Write): void {
  for (const k of WHOLE) {
    if (!(k in seed)) continue;
    const v = seed[k];
    if (v === null) storage.removeItem(k);
    else storage.setItem(k, v);
  }
  const carried = object(seed[DISPLAY_KEY] ?? null);
  if (!carried) return;
  const own = object(storage.getItem(DISPLAY_KEY)) ?? {};
  const kept = Object.fromEntries(Object.entries(own).filter(([k]) => !DISPLAY.includes(k)));
  storage.setItem(DISPLAY_KEY, JSON.stringify({ ...kept, ...carried }));
}
