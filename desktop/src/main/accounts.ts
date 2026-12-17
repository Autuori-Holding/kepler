// The Kepler accounts on this Mac (src/shared/accounts.ts has the rules both apps follow).
//
// The active account lives where a single-account Mac always kept it: the Convex URL in settings.json (config.ts) and
// the sign-in in session.json (session.ts), so everything that reads them keeps working and an older Kepler opened on
// this Mac still finds the account it was last on. Every other account is parked in userData/accounts.json, its refresh
// token sealed with safeStorage when this computer seals secrets (config.ts sealing: the login Keychain on a Developer
// ID Mac build, DPAPI on Windows, a keyring on Linux), or in userData/accounts/<id>.secret, readable only by your user
// account, elsewhere. A computer that seals moves any secret files it finds into accounts.json on launch. Switching
// parks the active account and unparks the next one. A parked account from before Kepler accounts may still hold the
// shared access key; loading the list deletes it.
//
// Each account's windows use their own Electron session (`partition`), so localStorage and IndexedDB (tabs, drafts,
// attachment copies) never cross accounts. The account this Mac had before accounts existed keeps the default
// session, so nothing it stored moves.
import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { activate, activeAccount, deploymentUrl, deploymentUrlProblem, emailAddress, NO_ACCOUNTS, parseAccounts, removeAccount, updateAccount, upsertAccount, type Accounts } from '../shared/accounts';
import type { SignInResult } from '../shared/bridge';
import { saveSettings, seal, sealKept, sealing, settings, unseal } from './config';
import { t } from '../shared/i18n';
import { adoptSession, commitSignIn, currentSession, endSession, forgetSession, obtainApproved, obtainSignIn, signOut, type Obtained } from './session';

interface Parked {
  refresh: string;
  email: string | null;
}

interface Stored extends Accounts {
  /** Each account's Electron session partition; '' is the default session. */
  partitions: Record<string, string>;
  /** Base64 safeStorage ciphertext of each parked account's Parked, when this computer seals secrets. */
  parked: Record<string, string>;
}

let stored: Stored = { ...NO_ACCOUNTS, partitions: {}, parked: {} };

const file = () => join(app.getPath('userData'), 'accounts.json');
const secretFile = (id: string) => join(app.getPath('userData'), 'accounts', `${id}.secret`);

function write(): void {
  mkdirSync(dirname(file()), { recursive: true });
  writeFileSync(file(), JSON.stringify(stored, null, 2));
}

/**
 * Reads the list. A Mac from before accounts (a Convex URL and no list yet) gets its one account made from what it has,
 * on the default session, without asking anything.
 */
export function loadAccounts(): void {
  let raw: Partial<Stored> | null = null;
  try {
    raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Stored>;
  } catch {}
  const list = parseAccounts(raw);
  const strings = (v: unknown) => (v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, s]) => typeof s === 'string')) as Record<string, string> : {});
  stored = { ...list, partitions: strings(raw?.partitions), parked: strings(raw?.parked) };
  dropLegacyKeys();
  sealParkedFiles();
  syncActive();
}

/**
 * Seals the parked accounts' secret files once this computer can: after this update on Windows, or once Linux has a
 * keyring. A file stays until its sealed copy would survive a crash (config.ts sealKept) and this launch reads it back.
 */
function sealParkedFiles(): void {
  if (!sealing()) return;
  let moved = false;
  for (const { id } of stored.list) {
    let json = '';
    try {
      json = readFileSync(secretFile(id), 'utf8');
    } catch {
      continue;
    }
    const enc = stored.parked[id];
    if (enc && unseal(enc) === json) {
      if (sealKept()) rmSync(secretFile(id), { force: true });
      continue;
    }
    const sealed = seal(json);
    if (!sealed) continue;
    stored.parked = { ...stored.parked, [id]: sealed };
    if (sealKept()) rmSync(secretFile(id), { force: true });
    moved = true;
  }
  if (moved) write();
}

/**
 * Deletes the shared access key from parked accounts that still hold one. A parked account that had only the key keeps
 * its row, and switching to it opens the sign-in screen.
 */
function dropLegacyKeys(): void {
  let dropped = false;
  for (const id of new Set([...Object.keys(stored.parked), ...stored.list.map((a) => a.id)])) {
    let raw: (Partial<Parked> & { key?: unknown }) | null = null;
    try {
      const enc = stored.parked[id];
      raw = JSON.parse(enc ? unseal(enc) : readFileSync(secretFile(id), 'utf8')) as Partial<Parked> & { key?: unknown };
    } catch {}
    if (!raw || !('key' in raw)) continue;
    if (raw.refresh) writeParked(id, { refresh: raw.refresh, email: raw.email ?? null });
    else dropParked(id);
    dropped = true;
  }
  if (dropped) write();
}

/** The list for the windows: no secrets. */
export const accountsState = (): Accounts => ({ active: stored.active, list: stored.list });

/** Every account's Electron session partition. */
export const allPartitions = (): string[] => Object.values(stored.partitions);

/** The Electron session the active account's windows use: '' for the default one. */
export const activePartition = (): string => (stored.active ? stored.partitions[stored.active] ?? '' : '');

/**
 * Brings the active account's entry in line with the active slot after anything changed it: Setup connecting a new
 * Mac, a sign-in or sign-out, or the Convex URL edited in Settings. A slot with no account yet becomes one, on the
 * session the windows already use.
 */
export function syncActive(): void {
  const url = settings().convexUrl ? deploymentUrl(settings().convexUrl) : '';
  const slot = { email: emailAddress(currentSession()?.email) };
  const now = activeAccount(stored);
  if (!url) return;
  if (now) {
    stored = { ...stored, list: stored.list.map((a) => (a.id === now.id ? { ...a, ...slot, url } : a)) };
  } else {
    const partition = activePartition();
    const { accounts, id } = upsertAccount(stored, { url, ...slot, name: '', title: '' }, Date.now(), randomUUID);
    stored = { ...stored, ...accounts, partitions: { ...stored.partitions, [id]: partition } };
  }
  write();
}

/** Keeps the switcher's row current from account.me. */
export function noteProfile(me: { email: string | null; name: string; title: string }): void {
  if (!stored.active) return;
  const now = activeAccount(stored);
  const email = emailAddress(me.email);
  if (now && now.name === me.name && now.title === me.title && (now.email === email || !email)) return;
  stored = { ...stored, ...updateAccount(stored, stored.active, { name: me.name, title: me.title, ...(email ? { email } : {}) }) };
  write();
}

function park(id: string): void {
  const s = currentSession();
  writeParked(id, { refresh: s?.refresh ?? '', email: s?.email || null });
}

function writeParked(id: string, parked: Parked): void {
  const json = JSON.stringify(parked);
  const enc = sealing() ? seal(json) : undefined;
  if (enc) stored.parked = { ...stored.parked, [id]: enc };
  else {
    const { [id]: _, ...rest } = stored.parked;
    stored.parked = rest;
  }
  if (enc && sealKept()) rmSync(secretFile(id), { force: true });
  else {
    mkdirSync(dirname(secretFile(id)), { recursive: true });
    writeFileSync(secretFile(id), json, { mode: 0o600 });
    chmodSync(secretFile(id), 0o600);
  }
}

/** A parked account's secrets, or empty ones when the Keychain won't give them back (it then asks to sign in again). */
function parkedOf(id: string): Parked {
  const empty: Parked = { refresh: '', email: null };
  try {
    const enc = stored.parked[id];
    const json = (enc && unseal(enc)) || readFileSync(secretFile(id), 'utf8');
    return { ...empty, ...(JSON.parse(json) as Partial<Parked>) };
  } catch {
    return empty;
  }
}

function dropParked(id: string): void {
  const { [id]: _, ...rest } = stored.parked;
  stored.parked = rest;
  rmSync(secretFile(id), { force: true });
}

/** Puts a parked account in the active slot. */
function unpark(id: string): void {
  const target = stored.list.find((a) => a.id === id);
  if (!target) return;
  const p = parkedOf(id);
  forgetSession(false);
  saveSettings({ convexUrl: target.url });
  if (p.refresh) adoptSession(target.url, p.email ?? '', p.refresh);
  dropParked(id);
}

/** Makes another account the active one. The caller reconnects and rebuilds the windows. */
export function switchAccount(id: string): boolean {
  if (id === stored.active || !stored.list.some((a) => a.id === id)) return false;
  if (stored.active) park(stored.active);
  unpark(id);
  stored = { ...stored, ...activate(stored, id, Date.now()) };
  write();
  return true;
}

export type NewAccount = { url: string; code: string };

/**
 * Adds an account, or signs one already on this Mac in again, and makes it active. Nothing changes until the
 * deployment accepted the code. Answers why it couldn't, null, or a wait for the owner's yes (`finishAddAccount`); the
 * caller reconnects and rebuilds.
 */
export async function addAccount(input: NewAccount): Promise<SignInResult> {
  const url = deploymentUrl(input.url);
  const problem = deploymentUrlProblem(url);
  if (problem) return t(problem === 'http' ? 'shell.signIn.httpsOnly' : 'shell.signIn.fullUrl');
  const got = await obtainSignIn({ url, code: input.code });
  return typeof got === 'string' || 'wait' in got ? got : added(got);
}

/** Adds the account `addAccount` left waiting once the owner says yes. Answers null, why not, or '' after Cancel. */
export async function finishAddAccount(): Promise<string | null> {
  const got = await obtainApproved();
  return typeof got === 'string' ? got : added(got);
}

async function added(got: Obtained): Promise<null> {
  enter(got.url);
  await commitSignIn(got, false);
  syncActive();
  return null;
}

/**
 * Points this Mac at another deployment from Settings → Devices. That deployment is another account, so it gets its
 * own entry and storage (reusing the one already on it), and the account being left stays in the list.
 */
export function connectTo(url: string): void {
  enter(deploymentUrl(url));
  syncActive();
}

/** Parks the active account and points the slot at `url`, reusing the account already on that deployment if there is one. */
function enter(url: string): void {
  const had = stored.list.find((a) => a.url === url);
  if (had && had.id === stored.active) return;
  if (stored.active) park(stored.active);
  if (had) {
    unpark(had.id);
    stored = { ...stored, ...activate(stored, had.id, Date.now()) };
    return;
  }
  const id = randomUUID();
  forgetSession(false);
  saveSettings({ convexUrl: url });
  stored = { active: id, list: [...stored.list, { id, url, email: null, name: '', title: '', lastUsedAt: Date.now() }], partitions: { ...stored.partitions, [id]: `persist:acct-${id}` }, parked: stored.parked };
}

/**
 * Signs this Mac out of one account: its session ends on its deployment, its sign-in leaves this Mac, and so
 * does everything its windows stored. Signing out of the active account moves to the most recently used other one, or
 * to Setup when it was the last. Answers the partition whose storage the caller clears, and whether the active account
 * changed.
 */
export async function signOutAccount(id: string): Promise<{ partition: string; switched: boolean } | null> {
  const target = stored.list.find((a) => a.id === id);
  if (!target) return null;
  const partition = stored.partitions[id] ?? '';
  const wasActive = id === stored.active;
  if (wasActive) {
    await signOut();
  } else {
    const p = parkedOf(id);
    if (p.refresh) await endSession(target.url, p.refresh);
    dropParked(id);
  }
  const { [id]: _, ...partitions } = stored.partitions;
  stored = { ...stored, ...removeAccount(stored, id), partitions };
  if (wasActive) {
    if (stored.active) unpark(stored.active);
    else saveSettings({ convexUrl: '' });
  }
  write();
  return { partition, switched: wasActive };
}
