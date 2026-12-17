// The Kepler accounts on one device. A Kepler account is a Convex deployment and its owner (convex/auth.ts), so each
// entry is a deployment URL with how this device signs in to it. The Mac and the phone keep the list in their own
// storage and the secrets in their Keychains; this file holds the rules both follow.

export interface Account {
  id: string;
  /** The deployment's .convex.cloud URL, normalized by `deploymentUrl`. */
  url: string;
  email: string | null;
  /** The profile on that deployment (account.me), cached for the switcher. */
  name: string;
  title: string;
  lastUsedAt: number;
}

export interface Accounts {
  active: string | null;
  list: Account[];
}

export const NO_ACCOUNTS: Accounts = { active: null, list: [] };

/** One spelling per deployment: no trailing slash, lowercase scheme and host. */
export function deploymentUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (/^[a-z0-9]+(-[a-z0-9]+)+$/i.test(trimmed)) return `https://${trimmed.toLowerCase()}.convex.cloud`;
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return trimmed;
  }
}

/**
 * Why Kepler won't sign in to or set up a deployment at this URL, or null when it will: `notUrl` for anything but an
 * http(s) URL, `http` for http:// to another computer. Codes, tokens and a backend's admin key cross the network only
 * over https; http:// is only for a backend on this computer (localhost, 127.x.x.x or [::1]).
 */
export function deploymentUrlProblem(url: string): 'notUrl' | 'http' | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'notUrl';
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol !== 'http:') return 'notUrl';
  return u.hostname === 'localhost' || u.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(u.hostname) ? null : 'http';
}

/** The deployment's name, like bright-otter-214, or the host of a self-hosted one. */
export function deploymentName(url: string): string {
  try {
    return new URL(url).host.replace(/\.convex\.cloud$/, '');
  } catch {
    return url;
  }
}

/**
 * An email address, trimmed and lowercased, or null for anything else. Every Kepler account signs in with a code, so its owner has no
 * email until they add one (Settings → Profile); a URL or a deployment's name is never an email, wherever it was kept.
 */
export function emailAddress(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length <= 254 && /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:.]+$/.test(s) ? s.toLowerCase() : null;
}

/**
 * What the switcher calls an account: its profile title, else its email, else its deployment. The profile name alone
 * can't tell accounts apart, since one person usually has the same name in each.
 */
export const accountLabel = (a: Pick<Account, 'title' | 'email' | 'url'>): string => a.title.trim() || a.email || deploymentName(a.url);

export const activeAccount = (s: Accounts): Account | null => s.list.find((a) => a.id === s.active) ?? null;

/**
 * Adds an account, or updates the one already on that deployment (adding a deployment twice signs it in again), and
 * makes it active. Answers the new list and the account's id.
 */
export function upsertAccount(s: Accounts, input: Omit<Account, 'id' | 'lastUsedAt'>, now: number, newId: () => string): { accounts: Accounts; id: string } {
  const url = deploymentUrl(input.url);
  const had = s.list.find((a) => a.url === url);
  const id = had?.id ?? newId();
  const next: Account = { ...input, url, id, lastUsedAt: now };
  const list = had ? s.list.map((a) => (a.id === id ? next : a)) : [...s.list, next];
  return { accounts: { active: id, list }, id };
}

export function activate(s: Accounts, id: string, now: number): Accounts {
  if (!s.list.some((a) => a.id === id)) return s;
  return { active: id, list: s.list.map((a) => (a.id === id ? { ...a, lastUsedAt: now } : a)) };
}

/** Patches the cached profile of one account, leaving the rest alone. */
export function updateAccount(s: Accounts, id: string, patch: Partial<Pick<Account, 'email' | 'name' | 'title'>>): Accounts {
  return { ...s, list: s.list.map((a) => (a.id === id ? { ...a, ...patch } : a)) };
}

/** Removes an account. Signing out of the active one moves to the most recently used of the rest, or to none. */
export function removeAccount(s: Accounts, id: string): Accounts {
  const list = s.list.filter((a) => a.id !== id);
  if (s.active !== id) return { active: s.active, list };
  const next = [...list].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
  return { active: next?.id ?? null, list };
}

/** Reads a stored list, dropping anything malformed, so a damaged file never takes the device's sign-ins with it. */
export function parseAccounts(raw: unknown): Accounts {
  if (!raw || typeof raw !== 'object') return NO_ACCOUNTS;
  const r = raw as { active?: unknown; list?: unknown };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const list = (Array.isArray(r.list) ? r.list : [])
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string' && typeof (a as { url?: unknown }).url === 'string')
    .map((a): Account => ({ id: str(a.id), url: deploymentUrl(str(a.url)), email: emailAddress(a.email), name: str(a.name), title: str(a.title), lastUsedAt: typeof a.lastUsedAt === 'number' ? a.lastUsedAt : 0 }));
  const active = typeof r.active === 'string' && list.some((a) => a.id === r.active) ? r.active : list[0]?.id ?? null;
  return { active, list };
}
