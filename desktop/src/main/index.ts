import { registerVerifiedAppImageUpdate } from './verifiedAppImageUpdate';
import { registerWorkspaceEditor } from './workspaceEditor';
import { registerCommandCenterApi } from './commandCenterApi';
import { registerVoiceTranscribe } from './voiceTranscribe';
import { isWorkspacePreview, registerWorkspaceBrowser } from './workspaceBrowser';
import { app, BaseWindow, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, session, shell, Tray, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { api } from '../../convex/_generated/api';
import { deviceSeed, DEVICE_KEYS, type SwitchSeed } from '../shared/devicePrefs';
import { accountsState, activePartition, addAccount, allPartitions, connectTo, finishAddAccount, loadAccounts, noteProfile, signOutAccount, switchAccount, syncActive, type NewAccount } from './accounts';
import { deploymentUrl } from '../shared/accounts';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { showAcknowledgements } from './acknowledgements';
import { fileOpener, isMarkdownFile, OpenedFiles, readMarkdown, saveMarkdown, watchMarkdown } from './markdownFiles';
import type { ConfigState, FlightRoom, NavEvent, SignInResult, YojiConfig } from '../shared/bridge';
import { trayState, type TrayIcon } from '../shared/menubar';
import { chatKey } from '../shared/agents';
import { canvasChatRef } from '../shared/canvasLink';
import type { Model } from '../shared/model';
import { isFirstRun, loadSettings, prepareSealing, saveSettings, secretsInFile, settings } from './config';
import { adoptRuntimeCredential } from './controlPlaneCredential';
import { formatTag, resolveLanguage, setLanguage, t, type LanguagePref } from '../shared/i18n';

/** Menus and notifications in the Language setting's language, or for System in the Mac's own. */
function applyLanguage(pref: LanguagePref = 'system'): void {
  const tags = app.getPreferredSystemLanguages();
  const lang = resolveLanguage(pref, tags);
  setLanguage(lang, formatTag(lang, tags));
}
import { connectData, currentModel, dataClient } from './data';
import { account, authToken, cancelSignIn, checkServer, finishSignIn, forgetSession, loadSession, onSessionChange, sessionUnreadable, signIn, signOut } from './session';
import { setUpDeployment } from './deploySetup';
import { pairDevice } from './pairing';
import { handledSet } from '../shared/attention';
import type { Counts, InboxItem } from '../shared/integrations';
import { dismissHandled, notifyInbox, notifyPlain, notifySignIns, scheduleNotifications } from './notify';
import type { PlainPanelChat } from '../shared/agentsPanel';
import { notifyOff as readNotifyOff, type NotifySource } from '../shared/notifySources';
import { hideWindow } from './fullscreen';
import { holdPages, pagesReach, registerAppScheme, serveApp } from './appProtocol';
import { copyFileStorage } from './fileStorage';
import { devServer, devToolsAllowed, guardWindows, ipcHandle, ipcOn, isAppFrame, refuseDebugSwitches, uploadAllowed } from './guard';
import { setAutostart } from './autostart';
import { registerShortcut } from './shortcut';
import { badgeImage, pieIcon, quietImage, tintedGlyph } from './trayIcon';
import { restartToUpdate, watchBuild, watchesBuild } from './bundle';
import { startUpdates, updatesOn } from './updates';
import { appIcon, broadcast, closeWindows, fitFlight, fitWindow, hideDrop, hideQuick, isMain, isQuick, openWindows, paintWindows, readStorage, reloadPages, setPartition, setTaskbarBadge, showMain, showQuick, toggleDrop, warmWindows } from './windows';

/** The app id (scripts/buildConfig.cjs), set by electron.vite.config.ts. */
declare const __YOJI_APP_ID__: string;
/** This build's id (electron.vite.config.ts), also installed beside app.asar as Resources/build-id (bundle.ts). */
declare const __YOJI_BUILD__: string;

// A packaged yoji never starts with a debugger switch (guard.ts), on any OS. Chromium reads them only after this script
// runs, so they're stripped first and the process leaves before the DevTools server or any window would start.
const debugSwitches = refuseDebugSwitches(app.commandLine);
if (debugSwitches.length) {
  console.error(`Kepler: refusing to start with ${debugSwitches.map((s) => `--${s}`).join(', ')}; packaged builds don't allow debuggers.`);
  app.exit(1);
}

// A second launch (a vdo:// link, a Markdown file, `yoji --quick-add`) hands its arguments to the running yoji
// (second-instance below) and leaves at once. app.quit() would let it start up first, connect, schedule its own
// notifications and open its own windows before it quit.
app.setPath('userData', join(app.getPath('appData'), 'KEPLER'));
app.setName('Kepler');
if (!app.requestSingleInstanceLock()) app.exit(0);

// A loopback control plane mints its credential in the runtime directory at login; the copy in
// control-plane.env would be the one from the day it was written, and every call would answer 403.
adoptRuntimeCredential();

const mac = process.platform === 'darwin', windows = process.platform === 'win32', linux = process.platform === 'linux';
// Windows files notifications and the taskbar button under this id; the installer's Start menu shortcut carries the same one.
if (windows) app.setAppUserModelId(__YOJI_APP_ID__);
// On Wayland an app can only have a global shortcut through the desktop's GlobalShortcuts portal (KDE Plasma 6, GNOME 48).
if (linux) app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');
// Chromium starts its GPU side through a Vulkan surface factory that does not exist under the ozone Wayland
// platform, and logs a fatal '[vulkan] Failed to create surface' the first time a window paints. Rendering goes
// through GL there, which works everywhere on Wayland, so the Vulkan backend stays off.
if (linux) app.commandLine.appendSwitch('disable-vulkan');

let tray: Tray | null = null;
let shortcutError: string | null = null;

let switchedAt = 0;
/** A different build is installed under this running one (bundle.ts). */
let updateReady = false;
const state = (): ConfigState => ({ ...settings(), shortcutError, account: account(), sessionUnreadable: sessionUnreadable(), secretsInFile: secretsInFile(), accounts: accountsState(), switchedAt, updateReady });
const openSession = (id: string) => showMain({ type: 'openSession', id });

/* ---------- menu bar item ---------- */

const glyphPath = () => join(__dirname, '../../resources/trayGlyph@2x.png');
/**
 * Windows and Linux don't tint template images, so the glyph is drawn in the tray's own ink: white on a dark taskbar or
 * panel, near-black on a light one. GNOME's top bar is dark in both themes.
 */
const trayInk = () => (nativeTheme.shouldUseDarkColorsForSystemIntegratedUI || nativeTheme.shouldUseDarkColors || /gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? '') ? '#ffffff' : '#1d1d1b');
const glyph = () => {
  if (!mac) return tintedGlyph(join(__dirname, '../../resources/trayGlyph.png'), trayInk());
  const image = nativeImage.createFromPath(join(__dirname, '../../resources/trayGlyph.png'));
  image.setTemplateImage(true);
  return image;
};
let lastIcon = '';
let quiet: Promise<Electron.NativeImage> | null = null;
/** The quiet image renders in an offscreen page, so until the first snapshot it waits for the hidden windows' turn (warmWindows). */
let trayWarm = false;

let trayMenu: Menu | null = null;
let trayMenuText = '';

/**
 * Off the Mac a tray icon has no title beside it, so what's on now (or next) goes in its tooltip, and in the context
 * menu that Windows opens on a right-click and Linux on a click.
 */
function refreshTrayPc(title: string, icon: TrayIcon): void {
  if (!tray) return;
  const text = title === t('shell.tray.nothing') ? t('shell.tray.free') : title;
  const key = JSON.stringify(icon.kind === 'pie' ? { ...icon, fraction: Math.round(icon.fraction * 48) } : { ...icon, ink: trayInk() });
  if (key !== lastIcon) {
    lastIcon = key;
    tray.setImage(icon.kind === 'pie' ? pieIcon(icon.color, icon.fraction) : glyph());
  }
  tray.setToolTip(`Kepler · ${text}`);
  if (text === trayMenuText) return;
  trayMenuText = text;
  trayMenu = Menu.buildFromTemplate([
    { label: text, enabled: false },
    { type: 'separator' },
    { label: t('shell.tray.open'), click: () => showMain() },
    { label: t('settings.quickAdd'), accelerator: settings().shortcut, registerAccelerator: false, click: () => showQuick() },
    { label: t('shell.menu.settings'), click: () => showMain({ type: 'settings' }) },
    { type: 'separator' },
    { label: t('shell.tray.quit'), click: () => app.quit() },
  ]);
  // A Linux tray (StatusNotifierItem) shows this menu itself; Windows pops it up on a right-click.
  if (linux) tray.setContextMenu(trayMenu);
}

function refreshTray(): void {
  if (!tray) return;
  const { title, icon } = trayState(currentModel());
  if (!mac) return refreshTrayPc(title, icon);
  if (title === t('shell.tray.nothing')) {
    if (lastIcon === 'quiet' || (!quiet && !trayWarm && !currentModel())) return;
    lastIcon = 'quiet';
    quiet ??= quietImage(glyphPath(), t('shell.tray.free'));
    void quiet.then((img) => {
      if (lastIcon !== 'quiet' || !tray) return;
      tray.setImage(img);
      tray.setTitle('');
    }, () => {
      quiet = null;
      tray?.setTitle(` ${t('shell.tray.free')}`);
    });
    tray.setToolTip('Kepler');
    return;
  }
  const key = JSON.stringify(icon.kind === 'pie' ? { ...icon, fraction: Math.round(icon.fraction * 48) } : icon);
  if (key !== lastIcon) {
    lastIcon = key;
    tray.setImage(iconFor(icon));
  }
  tray.setTitle(` ${title}`, { fontType: 'monospacedDigit' });
  tray.setToolTip('Kepler');
}

const iconFor = (icon: TrayIcon) => {
  const image = icon.kind === 'pie' ? pieIcon('#000000', icon.fraction) : glyph();
  image.setTemplateImage(true);
  return image;
};

/**
 * Settings › Notifications: this Mac's switch (either of the two stored ones, from before they became one), and the
 * sources turned off for every device (src/shared/notifySources.ts).
 */
const notificationsOn = () => settings().notifications || settings().inboxNotifications;
let notifyOff: Set<NotifySource> = new Set();
const sessionsOn = () => notificationsOn() && !notifyOff.has('sessions');

function onData(m: Model | null): void {
  refreshTray();
  scheduleNotifications(m, sessionsOn(), openSession);
}

/* ---------- attention: dock badge and handled notifications ---------- */

let inbox: InboxItem[] | null = null;
let counts: Counts | null = null;

/** The dock shows what the phone app's icon does (Inbox unread plus Agents), and handled notifications come down. */
function onAttention(): void {
  app.setBadgeCount(counts?.badge ?? 0);
  if (windows) void showTaskbarBadge(counts?.badge ?? 0);
  if (counts && inbox) dismissHandled(handledSet(counts.handled, inbox));
}

/** Windows has no badge count, so the main window's taskbar button gets an overlay: a red disc with the number. */
let badgeText = '';
async function showTaskbarBadge(n: number): Promise<void> {
  const text = n <= 0 ? '' : n > 9 ? '9+' : String(n);
  if (text === badgeText) return;
  badgeText = text;
  if (!text) return setTaskbarBadge(null);
  const image = await badgeImage(text).catch(() => null);
  if (badgeText === text && image) setTaskbarBadge({ image, text: `${n} waiting in Kepler` });
}

function onInbox(items: InboxItem[] | null): void {
  inbox = items;
  notifyInbox(items, notificationsOn(), (note) => showMain(note.chat ? { type: 'openChat', chat: note.chat } : { type: 'openInbox', id: note.id }), notifyOff);
  onAttention();
}

/** A plain chat's reply that finished or failed while you were away notifies like an agent chat's, and opens it in Agents. */
function onPlain(chats: PlainPanelChat[] | null): void {
  notifyPlain(chats, notificationsOn(), (chat) => showMain({ type: 'openChat', chat }), notifyOff);
}

function onCounts(next: Counts | null): void {
  counts = next;
  onAttention();
}

let unwatchMe: (() => void) | null = null;
let unwatchSignIns: (() => void) | null = null;
let unwatchPrefs: (() => void) | null = null;

/** A new sign-in's notification opens Settings › Devices, and counts as seen there like the window's card. */
function reviewSignIn(at: number): void {
  showMain({ type: 'settings', section: 'devices' });
  void dataClient()?.mutation(api.account.seenSignIns, { upTo: at }).catch(() => undefined);
}

function connect(): void {
  const s = settings();
  // A page loaded before this deployment can't reach it (csp.ts), as when first run signs in.
  if (pagesReach(s.convexUrl)) reloadPages();
  connectData(s.convexUrl, account() ? ({ forceRefreshToken }) => authToken(forceRefreshToken) : null, onData, onInbox, onCounts, onPlain);
  unwatchMe?.();
  unwatchMe = dataClient()?.onUpdate(api.account.me, {}, (me) => {
    noteProfile(me);
    broadcast('config:changed', state());
  }, () => undefined) ?? null;
  unwatchSignIns?.();
  unwatchSignIns = account() ? (dataClient()?.onUpdate(api.account.signIns, {}, (list) => notifySignIns(list, (n) => reviewSignIn(n.at)), () => undefined) ?? null) : null;
  unwatchPrefs?.();
  unwatchPrefs = dataClient()?.onUpdate(api.prefs.get, {}, (prefs) => {
    notifyOff = readNotifyOff(prefs);
    scheduleNotifications(currentModel(), sessionsOn(), openSession);
  }, () => undefined) ?? null;
}

/* ---------- accounts ---------- */

/** What carries over from the account being left into the next one's storage (shared/devicePrefs.ts). */
let seed: Record<string, string | null> = {};

/**
 * Moves this Mac to another account when `change` says it did: reads what carries over from the account being left,
 * closes every window, runs `cleanup` (with no page left open on the old storage), and opens the windows again on
 * whichever account is active now.
 */
async function moveAccount(change: () => Promise<boolean> | boolean, cleanup?: () => Promise<void>): Promise<void> {
  const from = await readStorage(DEVICE_KEYS);
  if (!(await change())) return;
  seed = deviceSeed((k) => from[k] ?? null);
  closeWindows();
  await cleanup?.();
  switchedAt = Date.now();
  connect();
  openWindows(activePartition());
}

const storageOf = (partition: string) => (partition ? session.fromPartition(partition) : session.defaultSession);

/* ---------- settings ---------- */

function applyLoginItem(on: boolean): void {
  // Only a packaged app should register itself; in development this would be Electron.app.
  if (!app.isPackaged) return;
  // Electron's login items cover macOS and Windows; Linux desktops read an XDG autostart entry instead.
  if (linux) setAutostart(on);
  else app.setLoginItemSettings({ openAtLogin: on });
}

async function setConfig(input: Partial<YojiConfig>): Promise<ConfigState> {
  const before = settings(), patch = { ...input };
  // Another deployment is another account: it opens on its own storage, so nothing local carries into it.
  if (patch.convexUrl && before.convexUrl && accountsState().active && deploymentUrl(patch.convexUrl) !== deploymentUrl(before.convexUrl)) {
    const { convexUrl, ...rest } = patch;
    if (Object.keys(rest).length) await setConfig(rest);
    await moveAccount(() => (connectTo(convexUrl), true));
    return state();
  }
  if (patch.shortcut && (patch.shortcut !== before.shortcut || shortcutError)) {
    const err = registerShortcut(patch.shortcut, showQuick);
    if (err) {
      // Keep the previous shortcut working and leave it saved.
      if (patch.shortcut !== before.shortcut) registerShortcut(before.shortcut, showQuick);
      delete patch.shortcut;
    }
    shortcutError = err;
  }
  saveSettings(patch);
  const after = settings();
  if (after.language !== before.language) {
    applyLanguage(after.language);
    buildMenu();
    lastIcon = '';
    quiet = null;
    trayMenuText = '';
    refreshTray();
  }
  if (after.shortcut !== before.shortcut && !mac) {
    trayMenuText = '';
    refreshTray();
  }
  if (after.convexUrl !== before.convexUrl) forgetSession(false);
  if (after.convexUrl !== before.convexUrl) syncActive();
  if (after.theme !== before.theme) {
    nativeTheme.themeSource = after.theme;
    paintWindows();
  }
  if (patch.launchAtLogin !== undefined && patch.launchAtLogin !== before.launchAtLogin) applyLoginItem(after.launchAtLogin);
  if (after.convexUrl !== before.convexUrl) connect();
  else if (after.notifications !== before.notifications || after.inboxNotifications !== before.inboxNotifications) scheduleNotifications(currentModel(), sessionsOn(), openSession);
  const next = state();
  broadcast('config:changed', next);
  return next;
}

/* ---------- app menu ---------- */

function editAction(action: 'undo' | 'redo') {
  return (_item: unknown, base: BaseWindow | undefined) => {
    const w = base instanceof BrowserWindow ? base : BrowserWindow.getFocusedWindow();
    if (!w) return;
    // The main window decides: text undo in a field, yoji's undo everywhere else.
    if (isMain(w)) w.webContents.send('nav', { type: action } satisfies NavEvent);
    else if (action === 'undo') w.webContents.undo();
    else w.webContents.redo();
  };
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Kepler',
      // Services and hiding apps are macOS's; Windows and Linux get About, Settings and Quit.
      submenu: [
        { role: 'about', label: t('shell.menu.about') },
        { label: t('shell.menu.acknowledgements'), click: () => showAcknowledgements() },
        // After Not now on the window's update card, the way back to the update (bundle.ts).
        ...(updateReady ? ([{ label: t('shell.menu.restartToUpdate'), click: restartToUpdate }] satisfies MenuItemConstructorOptions[]) : []),
        { type: 'separator' },
        { label: t('shell.menu.settings'), accelerator: 'CommandOrControl+,', click: () => showMain({ type: 'settings' }) },
        { type: 'separator' },
        ...(mac ? ([{ role: 'services', label: t('shell.menu.services') }, { type: 'separator' }, { role: 'hide', label: t('shell.menu.hide') }, { role: 'hideOthers', label: t('shell.menu.hideOthers') }, { role: 'unhide', label: t('shell.menu.showAll') }, { type: 'separator' }] satisfies MenuItemConstructorOptions[]) : []),
        { role: 'quit', label: t('shell.tray.quit') },
      ],
    },
    {
      label: t('shell.menu.edit'),
      submenu: [
        { label: t('shell.menu.undo'), accelerator: 'CommandOrControl+Z', click: editAction('undo') },
        { label: t('shell.menu.redo'), accelerator: 'Shift+CommandOrControl+Z', click: editAction('redo') },
        { type: 'separator' },
        { role: 'cut', label: t('shell.menu.cut') },
        { role: 'copy', label: t('shell.menu.copy') },
        { label: t('shell.menu.copyMarkdown'), accelerator: 'Alt+Shift+CommandOrControl+C', click: (_item, base) => { if (base instanceof BrowserWindow && isMain(base)) base.webContents.send('nav', { type: 'copyMarkdown' } satisfies NavEvent); } },
        { role: 'paste', label: t('shell.menu.paste') },
        { role: 'selectAll', label: t('shell.menu.selectAll') },
      ],
    },
    { label: t('shell.menu.view'), submenu: [{ role: 'reload', label: t('shell.menu.reload') }, ...(devToolsAllowed ? ([{ role: 'toggleDevTools' }] satisfies MenuItemConstructorOptions[]) : []), { type: 'separator' }, { role: 'togglefullscreen', label: t('shell.menu.fullScreen') }] },
    { role: 'windowMenu', label: t('shell.menu.window') },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- IPC ---------- */

// Every channel answers only yoji's own top frame (guard.ts), so config:get and auth:token never reach another page.

ipcHandle('config:get', () => state());
ipcHandle('config:set', (_e, patch: Partial<YojiConfig>) => setConfig(patch));
// The refresh token stays here; a window only ever gets the short-lived access token.
ipcHandle('auth:token', (e, force: boolean) => (e.sender.session === storageOf(activePartition()) ? authToken(force === true) : Promise.resolve(null)));
/** What finishes the sign-in waiting for the owner's yes: Setup's, or Add account's, which also moves to the account. */
let finishing: (() => Promise<string | null>) | null = null;
ipcHandle('auth:signIn', async (_e, input: { code: string; url?: string; name?: string }) => {
  const r = await signIn({ code: String(input?.code ?? ''), ...(input?.url ? { url: String(input.url) } : {}), ...(input?.name ? { name: String(input.name) } : {}) });
  finishing = r && typeof r === 'object' ? finishSignIn : null;
  return r;
});
ipcHandle('auth:finish', () => {
  const finish = finishing ?? finishSignIn;
  finishing = null;
  return finish();
});
ipcHandle('auth:cancel', () => cancelSignIn());
ipcHandle('auth:checkServer', (_e, url: string) => checkServer(String(url ?? '')));
ipcHandle('setup:deploy', (e, input: { url: string; key: string }) =>
  setUpDeployment({ url: String(input?.url ?? ''), key: String(input?.key ?? '') }, (step) => {
    if (!e.sender.isDestroyed()) e.sender.send('setup:step', step);
  }),
);
ipcHandle('auth:signOut', () => signOut());
// Pairing starts here, never in a window: the person says yes first, and the code comes back without the refresh token.
ipcHandle('pairing:start', (e) => (e.sender.session === storageOf(activePartition()) ? pairDevice(BrowserWindow.fromWebContents(e.sender)) : Promise.resolve(null)));
ipcHandle('accounts:switch', (_e, id: string) => moveAccount(() => typeof id === 'string' && switchAccount(id)));
ipcHandle('accounts:add', async (_e, input: NewAccount) => {
  if (!input || typeof input.url !== 'string') return t('shell.signIn.urlFirst');
  const clean: NewAccount = { url: input.url, code: String(input.code ?? '') };
  let r = null as SignInResult;
  await moveAccount(async () => (r = await addAccount(clean)) === null);
  finishing = r && typeof r === 'object' ? async () => {
    let why: string | null = '';
    await moveAccount(async () => (why = await finishAddAccount()) === null);
    return why;
  } : null;
  return r;
});
ipcHandle('accounts:signOut', async (_e, id: string) => {
  if (id !== accountsState().active) {
    const r = await signOutAccount(id);
    if (r) await storageOf(r.partition).clearStorageData().catch(() => undefined);
    broadcast('config:changed', state());
    return;
  }
  let partition = '';
  await moveAccount(async () => {
    const r = await signOutAccount(id);
    partition = r?.partition ?? '';
    return !!r;
  }, () => storageOf(partition).clearStorageData().catch(() => undefined));
});
// Sync, so the preload can seed a new account's storage before the page reads it; anything but yoji's own page gets nothing.
ipcMain.on('accounts:seed', (e) => {
  let mine = false;
  try {
    mine = isAppFrame(e.senderFrame);
  } catch {}
  e.returnValue = (mine ? { at: switchedAt, values: seed } : { at: 0, values: {} }) satisfies SwitchSeed;
});
/** New chat attachments go straight to the agent's signed upload URL from here, where no CORS applies. */
/** Uploads in flight by the renderer's id, so a removed chip can stop its PUT. */
const puts = new Map<string, () => void>();
const PUT_CHUNK = 1 << 20;
ipcHandle('upload:put', (e, { url, type, data, id }: { url: string; type: string; data: ArrayBuffer; id?: string }) =>
  new Promise<{ ok: boolean; status: number }>((resolve) => {
    if (!uploadAllowed(url)) return resolve({ ok: false, status: 0 });
    const target = new URL(url);
    const body = Buffer.from(data);
    const done = (status: number) => {
      if (id) puts.delete(id);
      resolve({ ok: status >= 200 && status < 300, status });
    };
    const req = httpsRequest(target, { method: 'PUT', headers: { 'Content-Type': type, 'Content-Length': body.length } }, (res) => {
      res.resume();
      res.on('end', () => done(res.statusCode ?? 0));
      res.on('error', () => done(0));
    });
    req.on('error', () => done(0));
    if (id) puts.set(id, () => req.destroy());
    let sent = 0;
    const pump = () => {
      while (sent < body.length) {
        const end = Math.min(sent + PUT_CHUNK, body.length);
        const more = req.write(body.subarray(sent, end));
        sent = end;
        if (id && !e.sender.isDestroyed()) e.sender.send('upload:progress', { id, sent, total: body.length });
        if (!more) return void req.once('drain', pump);
      }
      req.end();
    };
    pump();
  }),
);
ipcOn('upload:cancel', (_e, id: string) => puts.get(id)?.());
ipcOn('app:restart', () => {
  if (updateReady) restartToUpdate();
});
ipcOn('win:open-main', (e, nav: NavEvent | null) => {
  if (!isMain(BrowserWindow.fromWebContents(e.sender))) hideDrop();
  showMain(nav);
});
ipcOn('quick:open', () => {
  hideDrop();
  showQuick();
});
ipcOn('win:hide', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (isQuick(w)) hideQuick(true);
  else if (w) hideWindow(w);
});
ipcOn('undo:share', (_e, entries: unknown[]) => {
  if (Array.isArray(entries) && entries.length) showMain({ type: 'pushUndo', entries }, { show: false });
});
ipcOn('win:resize', (e, h: number) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && typeof h === 'number' && Number.isFinite(h)) fitWindow(w, h);
});

ipcOn('win:flight', (e, room: FlightRoom | null) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && isMain(w) && (room === null || (Number.isFinite(room?.min) && Number.isFinite(room?.want)))) fitFlight(w, room);
});

/* ---------- Markdown files ---------- */

// Only files opened from Finder can be read, watched or saved; the list survives a restart, so a document tab still has its file.
let opened: OpenedFiles | null = null;
const openedFiles = () => (opened ??= new OpenedFiles(join(app.getPath('userData'), 'opened-files.json')));
const files = fileOpener((nav) => showMain(nav), (path) => openedFiles().add(path));
const refused = { ok: false as const, error: mac ? 'Kepler only opens Markdown files you open from Finder.' : 'Kepler only opens Markdown files you open with it.' };
ipcHandle('mdfile:read', (_e, path: unknown) => (openedFiles().has(path) ? readMarkdown(path) : refused));
ipcHandle('mdfile:write', (_e, input: { path?: unknown; text?: unknown; base?: unknown }) =>
  openedFiles().has(input?.path) && typeof input.text === 'string' ? saveMarkdown(input.path, input.text, Number(input.base) || 0) : refused);
const watches = new Map<string, () => void>();
ipcOn('mdfile:watch', (e, path: unknown) => {
  const sender: WebContents = e.sender, key = `${sender.id}:${String(path)}`;
  if (!openedFiles().has(path) || watches.has(key)) return;
  watches.set(key, watchMarkdown(path, (file) => { if (!sender.isDestroyed()) sender.send('mdfile:changed', { path, ...file }); }));
  sender.once('destroyed', () => { watches.get(key)?.(); watches.delete(key); });
});
ipcOn('mdfile:unwatch', (e, path: unknown) => {
  const key = `${e.sender.id}:${String(path)}`;
  watches.get(key)?.();
  watches.delete(key);
});
ipcOn('mdfile:reveal', (_e, path: unknown) => { if (openedFiles().has(path)) shell.showItemInFolder(path); });
// macOS sends a file opened from Finder here, also during a cold launch, before `ready`; it waits for the main window.
app.on('open-file', (e, path) => {
  e.preventDefault();
  files.open(path);
});

/** vdo://<agent>?board=…&chat=… from outside the app opens that agent chat in a new tab. Answers whether it was one. */
function openLink(url: string): boolean {
  const ref = canvasChatRef(url.replace(/^kepler:/i, 'vdo:'));
  if (ref) void app.whenReady().then(() => showMain({ type: 'openChat', chat: chatKey(ref) }));
  return !!ref;
}

/**
 * What Windows and Linux hand yoji on its command line, where macOS sends open-file and open-url events instead: the
 * Markdown files you opened with yoji, a vdo:// link, and `--quick-add` (what a Wayland desktop's own keyboard
 * shortcut runs, since apps there can't grab one themselves). Answers whether any of them did something.
 */
function openArgs(args: string[], cwd?: string): boolean {
  let handled = false;
  for (const arg of args) {
    if (/^(?:kepler|vdo):/i.test(arg)) handled = openLink(arg) || handled;
    else if (arg === '--quick-add') handled = (void app.whenReady().then(showQuick), true);
    else if (isMarkdownFile(arg)) handled = files.open(arg, cwd) || handled;
  }
  return handled;
}
// The first launch's own arguments (`electron . notes.md` in development) open the same way, once the app is ready.
const launchArgs = process.argv.slice(app.isPackaged ? 1 : 2);

/* ---------- lifecycle ---------- */

app.on('second-instance', (_e, argv, cwd) => {
  if (!openArgs(argv.slice(1), cwd)) showMain();
});
app.on('activate', () => showMain());

// macOS sends vdo:// links here, also on a cold launch; Windows and Linux start yoji with the link (openArgs).
if (app.isPackaged) app.setAsDefaultProtocolClient('vdo');
app.on('open-url', (e, url) => {
  e.preventDefault();
  openLink(url);
});

// yoji's page is served from app:// (appProtocol.ts), a scheme that has to be registered before `ready`.
registerAppScheme();

// Window backgrounds follow the theme, so a window never flashes the other one while it loads.
nativeTheme.on('updated', paintWindows);

void app.whenReady().then(async () => {
  // sealing() (safeStorage availability, read here instead of the deprecated isEncryptionAvailable) is needed by
  // loadSession, loadAccounts and every state(), so it is resolved before anything else starts.
  await prepareSealing();
  guardWindows(isWorkspacePreview);
  registerWorkspaceBrowser(isMain);
  registerCommandCenterApi(isMain);
  registerVoiceTranscribe(isMain);
  registerWorkspaceEditor(isMain);
  registerVerifiedAppImageUpdate(isMain);
  serveApp(session.defaultSession);
  loadSettings();
  applyLanguage(settings().language);
  loadSession();
  loadAccounts();
  setPartition(activePartition());
  // The first launch on app:// copies what the file:// page stored before yoji's page loads (fileStorage.ts).
  if (!devServer()) holdPages(copyFileStorage(allPartitions()));
  onSessionChange(() => {
    syncActive();
    connect();
    broadcast('config:changed', state());
  });
  nativeTheme.themeSource = settings().theme;
  if (isFirstRun()) {
    saveSettings({ launchAtLogin: false });
    applyLoginItem(false);
  }
  app.setAboutPanelOptions({ applicationName: 'Kepler', applicationVersion: app.getVersion(), version: '', iconPath: appIcon() });
  buildMenu();
  tray = new Tray(glyph());
  // Linux trays differ in what a click does and can't say where the icon is, so there a click opens yoji and the
  // context menu (refreshTrayPc) holds the rest. Windows opens the dropdown above the taskbar and the menu on a right-click.
  tray.on('click', () => tray && (linux ? showMain() : toggleDrop(tray.getBounds())));
  if (windows) tray.on('right-click', () => trayMenu && tray?.popUpContextMenu(trayMenu));
  if (!mac) nativeTheme.on('updated', refreshTray);
  refreshTray();
  shortcutError = registerShortcut(settings().shortcut, showQuick);
  connect();
  // Quick add from `yoji --quick-add` opens on its own, without the main window.
  if (!launchArgs.includes('--quick-add')) showMain();
  files.ready();
  openArgs(launchArgs);
  warmWindows(() => {
    trayWarm = true;
    refreshTray();
  });
  startUpdates();
  if (watchesBuild(app.isPackaged, __YOJI_BUILD__, updatesOn(app.isPackaged, process.resourcesPath))) {
    const build = watchBuild(__YOJI_BUILD__, process.resourcesPath, (ready) => {
      updateReady = ready;
      buildMenu();
      broadcast('config:changed', state());
    });
    app.on('browser-window-focus', build.check);
  }
  setInterval(refreshTray, 30e3);
  setInterval(() => scheduleNotifications(currentModel(), sessionsOn(), openSession), 30 * 60e3);
  powerMonitor.on('resume', () => {
    broadcast('power:wake', null);
    refreshTray();
    scheduleNotifications(currentModel(), sessionsOn(), openSession);
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
