// window.kepler in Electron; a stand-in when the renderer runs in a plain browser (pnpm dev:web).
import { DEFAULT_SHORTCUT, DEFAULT_THEME, type ConfigState, type NavEvent, type OS, type KeplerBridge } from '../../shared/bridge';
import { isTheme } from '../../shared/theme';
import { mediaTypeOf } from '../../shared/uploads';
import { acceleratorKeys, pcChord, pcText } from './keyHints';
import { t, type Key } from '../../shared/i18n';

const CONFIG_KEY = 'kepler.config';
const navListeners = new Set<(e: NavEvent) => void>();

function webConfig(): ConfigState {
  const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) || '{}') as Partial<ConfigState>;
  return {
    convexUrl: saved.convexUrl ?? (import.meta.env.VITE_CONVEX_URL as string | undefined) ?? '',
    shortcut: DEFAULT_SHORTCUT,
    launchAtLogin: false,
    notifications: false,
    inboxNotifications: false,
    pausedUntil: 0,
    theme: isTheme(saved.theme) ? saved.theme : DEFAULT_THEME,
    // First run signs in, which needs the desktop app; the browser connects only to an open local deployment.
    welcome: 'done',
    shortcutError: null,
    account: null,
    sessionUnreadable: false,
    secretsInFile: false,
    accounts: { active: null, list: [] },
    switchedAt: 0,
    updateReady: false,
  };
}

const webPuts = new Map<string, XMLHttpRequest>();
const web: KeplerBridge = {
  isMac: false,
  os: 'web',
  wayland: false,
  getConfig: async () => webConfig(),
  saveConfig: async (patch) => {
    const c = { ...webConfig(), ...patch };
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ convexUrl: c.convexUrl, theme: c.theme }));
    return c;
  },
  onConfig: () => () => undefined,
  onNav: (cb) => {
    navListeners.add(cb);
    return () => {
      navListeners.delete(cb);
    };
  },
  openMain: (nav) => {
    if (nav) for (const l of navListeners) l(nav);
  },
  openQuickAdd: () => undefined,
  hideWindow: () => undefined,
  onHidden: () => () => undefined,
  resizeWindow: () => undefined,
  fitFlight: () => undefined,
  shareUndo: () => undefined,
  onMedia: () => () => undefined,
  onWake: () => () => undefined,
  revealFile: () => undefined,
  copyMedia: () => undefined,
  downloadMedia: () => undefined,
  putFile: (url, type, data, id, onProgress) =>
    new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open('PUT', url);
      x.setRequestHeader('Content-Type', type);
      if (onProgress) x.upload.onprogress = (e) => onProgress(e.loaded, e.total);
      x.onload = () => resolve({ ok: x.status >= 200 && x.status < 300, status: x.status });
      x.onerror = x.onabort = () => resolve({ ok: false, status: 0 });
      if (id) webPuts.set(id, x);
      x.onloadend = () => id && webPuts.delete(id);
      x.send(data);
    }),
  cancelPut: (id) => webPuts.get(id)?.abort(),
  switchAccount: async () => undefined,
  addAccount: async () => t('shell.web.addAccount'),
  signOutAccount: async () => undefined,
  openFile: async (name, from) => {
    const url = typeof from === 'string' ? from : URL.createObjectURL(new Blob([from], { type: mediaTypeOf({ name }) }));
    return window.open(url, '_blank', 'noopener') ? null : t('shell.web.blocked');
  },
  readPdf: (url) => fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null), () => null),
  downloadFile: async (name, from) => {
    try {
      const blob = typeof from === 'string' ? await (await fetch(from)).blob() : new Blob([from], { type: mediaTypeOf({ name }) });
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      return { path: '', name };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  authToken: async () => null,
  signIn: async () => t('shell.web.signIn'),
  finishSignIn: async () => '',
  cancelSignIn: async () => undefined,
  checkServer: async () => ({ ok: false, error: t('shell.web.connect') }),
  setUpDeployment: async () => t('shell.web.connect'),
  onSetupStep: () => () => undefined,
  signOut: async () => undefined,
  startPairing: async () => ({ error: t('shell.web.signIn') }),
  readMarkdownFile: async () => ({ ok: false, error: t('shell.web.open') }),
  writeMarkdownFile: async () => ({ ok: false, error: t('shell.web.save') }),
  watchMarkdownFile: () => () => undefined,
  revealMarkdownFile: () => undefined,
  restartToUpdate: () => undefined,
};

const electron = typeof window === 'undefined' ? undefined : window.kepler;
export const bridge: KeplerBridge = electron ?? web;
export const inElectron = !!electron;

/** Windows and Linux, where Ctrl does what ⌘ does on the Mac and shortcuts read Ctrl+K. The browser keeps the Mac's. */
export const pcKeys = bridge.os === 'windows' || bridge.os === 'linux';

/** The button that shows a file where it lives: Finder on the Mac, File Explorer on Windows, its folder on Linux. */
export const revealLabel = (verb: 'Show' | 'Reveal'): string =>
  t(bridge.os === 'windows' ? (verb === 'Show' ? 'shell.show.explorer' : 'shell.reveal.explorer') : bridge.os === 'linux' ? 'shell.show.folder' : verb === 'Show' ? 'shell.show.finder' : 'shell.reveal.finder');

/** A message that names the computer Kepler runs on: its Mac wording, its PC wording on Windows, its computer wording on Linux. The browser keeps the Mac's. */
export const onThis = (mac: Key, pc: Key, computer: Key, os: OS = bridge.os): Key => (os === 'windows' ? pc : os === 'linux' ? computer : mac);

/** What Settings › Devices calls the computer Kepler runs on: This Mac, This PC or This computer. */
export const thisDevice = (os: OS = bridge.os): string => t(onThis('settings.devices.thisMac', 'settings.devices.thisPc', 'settings.devices.thisComputer', os));

/** "Control+Space" → ["⌃", "Space"] on a Mac, ["Ctrl", "Space"] on Windows and Linux, for kbd hints. */
export const shortcutKeys = (acc: string): string[] => acceleratorKeys(acc, pcKeys);

/** A shortcut as one string: ⌃Space on a Mac, Ctrl+Space on Windows and Linux. */
export const shortcutText = (acc: string): string => shortcutKeys(acc).join(pcKeys ? '+' : '');

/** A key cap or chord written the Mac way ('⌘', '⇧D'), as this computer writes it. */
export const keyCap = (k: string): string => (pcKeys ? pcChord(k) : k);

/** A line with shortcut hints written the Mac way ('Search  ⌘K'), as this computer writes them. */
export const keyText = (t: string): string => (pcKeys ? pcText(t) : t);

/** The primary modifier is down: ⌘ on a Mac, Ctrl on Windows and Linux. */
export const primaryDown = (e: { metaKey: boolean; ctrlKey: boolean }): boolean => (pcKeys ? e.ctrlKey : e.metaKey);

/**
 * The chord that switches to account `n`: ⌃1–⌃9 on a Mac, beside the tabs' ⌘1–⌘9. On Windows and Linux Ctrl+1–9
 * already picks tabs, so accounts take Alt+1–9.
 */
export const accountChord = (n: number): string => (pcKeys ? `Alt+${n}` : `⌃${n}`);
export const accountKeyDown = (e: { ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }): boolean =>
  !e.metaKey && !e.shiftKey && (pcKeys ? e.altKey && !e.ctrlKey : e.ctrlKey && !e.altKey);
