// Settings live in userData/settings.json. A computer that seals secrets (sealing() below) seals them with
// safeStorage: on a Developer ID Mac build (scripts/sign.cjs leaves a keychain marker in its Resources) its key is in
// the login Keychain, on Windows it is DPAPI, and on Linux the desktop's keyring. session.ts and accounts.ts keep
// refresh tokens that way. Other builds keep them in files readable only by your user account (0600): without a team
// ID the Keychain asks for permission again after every Mac rebuild, and a Linux desktop with no keyring has nothing
// better.
//
// Before yoji accounts, a computer kept a shared access key here: accessKeyEnc and accessKeyPlain in settings.json,
// and userData/access-key. Nothing accepts it any more, so loading the settings deletes all three.
import { app, safeStorage, type Rectangle } from 'electron';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_THEME, type Theme, type Welcome, type YojiConfig } from '../shared/bridge';
import { isTheme } from '../shared/theme';
import { languagePref } from '../shared/i18n';
import { defaultShortcut } from '../shared/quickShortcut';

interface Stored {
  convexUrl: string;
  shortcut: string;
  launchAtLogin: boolean;
  notifications: boolean;
  inboxNotifications: boolean;
  pausedUntil?: number;
  theme: Theme;
  welcome?: Welcome;
  language?: string;
  bounds?: Rectangle;
}

const DEFAULTS: Stored = { convexUrl: '', shortcut: defaultShortcut(process.platform !== 'darwin'), launchAtLogin: true, notifications: true, inboxNotifications: true, theme: DEFAULT_THEME };

let stored: Stored = { ...DEFAULTS };
let firstRun = false;
const file = () => join(app.getPath('userData'), 'settings.json');

const KEYRINGS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

/**
 * Whether secrets are sealed with safeStorage on this computer, else kept in 0600 files: on a Mac, a Developer ID build
 * that can use the Keychain; on Windows, always (DPAPI, tied to the Windows account, no prompt); on Linux, only with a
 * real keyring (libsecret or KWallet). Linux's basic_text backend encrypts with a key built into Electron, which
 * protects nothing, so there the files stay. Settings says so wherever secrets stay in files (secretsInFile).
 *
 * safeStorage.isEncryptionAvailable is deprecated since Electron 45: the answer comes from
 * isAsyncEncryptionAvailable, resolved once by prepareSealing() during startup, and kept here so every caller of
 * sealing() stays synchronous. False until then, which is why prepareSealing() runs first in main/index.ts.
 */
let sealCache: boolean | null = null;

/** Resolves sealing()'s answer with the async availability check, once per launch. */
export async function prepareSealing(): Promise<boolean> {
  let available = false;
  try {
    available = await safeStorage.isAsyncEncryptionAvailable();
  } catch {
    available = false;
  }
  let sealable: boolean;
  if (process.platform === 'darwin') sealable = app.isPackaged && existsSync(join(process.resourcesPath, 'keychain')) && available;
  else if (!available) sealable = false;
  else sealable = process.platform !== 'linux' || KEYRINGS.has(safeStorage.getSelectedStorageBackend());
  sealCache = sealable;
  return sealable;
}

export function sealing(): boolean {
  return sealCache ?? false;
}

/**
 * Whether a secret sealed now can still be read after a crash. On Windows, Chromium keeps the DPAPI-wrapped key that
 * safeStorage seals with in userData/Local State, and writes that file some seconds after the profile's first seal: a
 * yoji killed before then comes back with a new key and can't read what it sealed. So until Local State holds the key,
 * session.ts and accounts.ts keep their plain files beside the sealed copies, and a later launch removes them.
 */
export function sealKept(): boolean {
  if (process.platform !== 'win32') return true;
  try {
    return !!(JSON.parse(readFileSync(join(app.getPath('userData'), 'Local State'), 'utf8')) as { os_crypt?: { encrypted_key?: string } }).os_crypt?.encrypted_key;
  } catch {
    return false;
  }
}

/**
 * Secrets sit unencrypted in files only your account can read: a packaged Mac build without a Developer ID (ad-hoc, as
 * pnpm build:mac signs it), or a Windows or Linux computer with no keyring.
 */
export const secretsInFile = (): boolean => !sealing() && (process.platform !== 'darwin' || app.isPackaged);

export function unseal(enc: string): string {
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return '';
  }
}

export function seal(value: string): string | undefined {
  try {
    const enc = safeStorage.encryptString(value).toString('base64');
    return unseal(enc) === value ? enc : undefined;
  } catch {
    return undefined;
  }
}

export function loadSettings(): void {
  try {
    stored = { ...DEFAULTS, ...(JSON.parse(readFileSync(file(), 'utf8')) as Partial<Stored>) };
  } catch {
    stored = { ...DEFAULTS };
    firstRun = true;
  }
  dropLegacyKey();
  dropLocalAgents();
}

/** Deletes the shared access key a computer kept before yoji accounts. A disk that refuses is tried again next launch. */
function dropLegacyKey(): void {
  const legacy = stored as Stored & { accessKeyEnc?: unknown; accessKeyPlain?: unknown };
  try {
    rmSync(join(app.getPath('userData'), 'access-key'), { force: true });
    if (!('accessKeyEnc' in legacy) && !('accessKeyPlain' in legacy)) return;
    delete legacy.accessKeyEnc;
    delete legacy.accessKeyPlain;
    write();
  } catch {}
}

/** Deletes the Claude Code and Codex settings a Mac kept while yoji ran them (localAgents, connectedAgents, agentFolders). */
function dropLocalAgents(): void {
  const legacy = stored as Stored & { localAgents?: unknown; connectedAgents?: unknown; agentFolders?: unknown };
  if (!('localAgents' in legacy) && !('connectedAgents' in legacy) && !('agentFolders' in legacy)) return;
  delete legacy.localAgents;
  delete legacy.connectedAgents;
  delete legacy.agentFolders;
  try {
    write();
  } catch {}
}

export const isFirstRun = (): boolean => firstRun;

function write(): void {
  mkdirSync(dirname(file()), { recursive: true });
  writeFileSync(file(), JSON.stringify(stored, null, 2));
}

export function settings(): YojiConfig {
  return {
    convexUrl: stored.convexUrl,
    shortcut: stored.shortcut,
    launchAtLogin: stored.launchAtLogin,
    notifications: stored.notifications,
    inboxNotifications: stored.inboxNotifications ?? true,
    pausedUntil: stored.pausedUntil && stored.pausedUntil > Date.now() ? stored.pausedUntil : 0,
    theme: isTheme(stored.theme) ? stored.theme : DEFAULT_THEME,
    ...(stored.welcome === 'flow' || stored.welcome === 'checklist' || stored.welcome === 'done' ? { welcome: stored.welcome } : {}),
    language: languagePref(stored.language),
  };
}

export function saveSettings(patch: Partial<YojiConfig>): void {
  stored = { ...stored, ...patch };
  write();
}

export const savedBounds = (): Rectangle | undefined => stored.bounds;
export function saveBounds(b: Rectangle): void {
  stored.bounds = b;
  write();
}
