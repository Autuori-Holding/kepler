// The three windows: the main window, the menu bar dropdown and the global quick add.
import { app, BrowserWindow, nativeTheme, screen, session, type BrowserWindowConstructorOptions, type NativeImage, type Rectangle } from 'electron';
import { join, sep } from 'node:path';
import type { FlightRoom, NavEvent } from '../shared/bridge';
import { WINDOW_BG } from '../shared/theme';
import { saveBounds, savedBounds } from './config';
import { hideWindow, showWindow } from './fullscreen';
import { APP_PAGE, serveApp } from './appProtocol';
import { devServer, devToolsAllowed, guardSession, isAppUrl } from './guard';
import { mediaActions } from './media';
import { textMenu } from './textMenu';
import { trayHost } from './trayHost';

const mac = process.platform === 'darwin', windows = process.platform === 'win32';

let quitting = false;
app.on('before-quit', () => {
  quitting = true;
});
// Kepler lives in the menu bar, so having no window open isn't a reason to quit. Without this, Electron quits the moment
// a switch to another account closes every window, before `openWindows` opens them again.
app.on('window-all-closed', () => undefined);

const preload = join(__dirname, '../preload/index.js');
const base = { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, navigateOnDragDrop: false, devTools: devToolsAllowed };

/** The Electron session the windows open in: the active account's (accounts.ts), '' for the default one. */
let partition = '';
function web(): typeof base & { partition?: string } {
  if (!partition) return base;
  const ses = session.fromPartition(partition);
  guardSession(ses);
  serveApp(ses);
  return { ...base, partition };
}

/**
 * Closes every window, for a switch to another account: whatever the old account's pages held (subscriptions,
 * optimistic edits, undo, caches) goes with them. `openWindows` opens them again in the next account's session.
 */
export function closeWindows(): void {
  clearTimeout(warmTimer);
  for (const w of [main, drop, quick]) if (w && !w.isDestroyed()) w.destroy();
  main = drop = quick = null;
  flightGrew = null;
  pendingNav = [];
}

/** Opens the windows again in `next`'s session after `closeWindows`. */
export function openWindows(next: string): void {
  partition = next;
  showMain();
  warmWindows();
}

/** How long after the main window loads the hidden windows start loading, so they don't compete with its first paint. */
const WARM_MS = 2000;
let warmTimer: NodeJS.Timeout | undefined;
let afterWarm: (() => void) | null = null;

/**
 * Loads the dropdown and quick add in the background once the main window has loaded and settled, so they open
 * instantly without slowing Kepler's start. Linux has no dropdown to warm: its tray icon opens the main window.
 * `then` runs at the same point, for other work that can wait for it.
 */
export function warmWindows(then?: () => void): void {
  clearTimeout(warmTimer);
  if (then) afterWarm = then;
  const warm = () => {
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => {
      if (process.platform !== 'linux') dropWindow();
      quickWindow();
      afterWarm?.();
      afterWarm = null;
    }, WARM_MS);
  };
  if (main && !main.isDestroyed() && main.webContents.isLoading()) main.webContents.once('did-stop-loading', warm);
  else warm();
}

/** Runs `open` once `w` has loaded, for a window opened before it finished loading. */
function whenLoaded(w: BrowserWindow, open: () => void): void {
  if (w.webContents.isLoading()) w.webContents.once('did-stop-loading', () => !w.isDestroyed() && open());
  else open();
}

/** The session the first windows open in, set once at launch before any window. */
export const setPartition = (next: string): void => {
  partition = next;
};

/** The main window's storage, read for the keys that carry over to the next account (shared/devicePrefs.ts). */
export async function readStorage(keys: string[]): Promise<Record<string, string | null>> {
  if (!main || main.isDestroyed()) return {};
  try {
    return JSON.parse(await main.webContents.executeJavaScript(`JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map((k) => [k, localStorage.getItem(k)])))`)) as Record<string, string | null>;
  } catch {
    return {};
  }
}

function load(w: BrowserWindow, view: string): void {
  const dev = devServer();
  // `view` in the query too: a page on the app protocol can run its scripts before it applies the fragment.
  void w.loadURL(dev ? `${dev}/?view=${view}#/${view}` : `${APP_PAGE}?view=${view}#/${view}`);
}

/**
 * Windows hide instead of closing, so Kepler keeps running in the menu bar or the tray. A Linux desktop with no tray host
 * (GNOME without the AppIndicator extension) would leave nothing to bring the main window back, so there it minimizes.
 */
function keepAlive(w: BrowserWindow): void {
  w.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (trayless && w === main) w.minimize();
    else hideWindow(w);
  });
}

/** No tray icon shows on this Linux desktop (trayHost.ts), so the main window minimizes rather than hides. */
let trayless = false;
const checkTray = () => void trayHost().then((host) => (trayless = host === false));

const onScreen = (b: Rectangle) =>
  screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 80);

/* ---------- main window ---------- */

const windowBg = () => WINDOW_BG[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

/** Repaints the main window's background (and on Windows its caption buttons) after the appearance changes. The dropdown's vibrancy follows macOS on its own. */
export function paintWindows(): void {
  if (!main || main.isDestroyed()) return;
  main.setBackgroundColor(windowBg());
  if (windows) main.setTitleBarOverlay(captionButtons());
}

let main: BrowserWindow | null = null;

/**
 * Where macOS draws the traffic lights: centred on the 42pt chrome row the sidebar's top and the tab bar share, so they
 * stay put while the sidebar hides and the tab bar makes room for them (Tabs.css).
 */
const WINDOW_BUTTONS = { x: 18, y: 15 };

/** The chrome row's height (styles.css .side-top and Tabs.css .tabs-strip): Windows draws its caption buttons over it, at its right end. */
const CHROME_H = 42;
const captionButtons = () => ({ color: windowBg(), symbolColor: nativeTheme.shouldUseDarkColors ? '#f4f4f5' : '#2b2b29', height: CHROME_H });

/**
 * The main window's frame. macOS draws the traffic lights into Kepler's chrome row; Windows draws minimize, maximize and
 * close there, in the theme's colours, and the row drags the window as on the Mac (styles.css .chrome). Linux keeps its
 * desktop's own title bar, which every window manager draws and drags in its own way, and shows the menu bar on Alt.
 */
const frame = (): BrowserWindowConstructorOptions =>
  mac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: WINDOW_BUTTONS } : windows ? { titleBarStyle: 'hidden', titleBarOverlay: captionButtons() } : { autoHideMenuBar: true, icon: appIcon() };

/** Kepler's icon for Linux window lists and the About dialog; Windows and macOS take it from the app bundle. Packaged, it's unpacked
 * beside app.asar (electron-builder.cjs asarUnpack). */
export const appIcon = (): string => join(__dirname, process.platform === 'linux' ? '../../resources/vdo.png' : '../../resources/icon.png').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);

let pendingNav: NavEvent[] = [];

/** The main window's smallest size while In flight is closed. */
const MAIN_MIN = { width: 760, height: 640 };

/**
 * The size a window opens at the first time. Small enough to sit beside an editor on a laptop screen,
 * wide enough for the composer and the thread next to it.
 */
const MAIN_OPEN = { width: 1440, height: 900 };

/**
 * A saved window that is smaller than this opens at this size instead: a thread, its plan and the
 * run beside it do not fit in a phone-sized window, and a stale bounds file should not shrink the app.
 */
const MAIN_OPEN_MIN = { width: 1180, height: 760 };

/** A saved window opened at `MAIN_OPEN_MIN`, kept inside its screen's work area. */
export function atLeast(b: Rectangle, area: Rectangle, min: { width: number; height: number }): Rectangle {
  const width = Math.min(Math.max(Math.round(b.width), min.width), area.width);
  const height = Math.min(Math.max(Math.round(b.height), min.height), area.height);
  const x = Math.max(area.x, Math.min(Math.round(b.x), area.x + area.width - width));
  const y = Math.max(area.y, Math.min(Math.round(b.y), area.y + area.height - height));
  return { x, y, width, height };
}

/**
 * Where a window at `b` goes to be `width` wide on a screen whose work area is `area`: it grows rightwards, or leftwards
 * once its right edge would leave the screen, and never past the screen's width. Null when it's already that wide.
 */
export function widened(b: Rectangle, area: Rectangle, width: number): Rectangle | null {
  const w = Math.min(Math.round(width), area.width);
  if (w <= b.width) return null;
  return { ...b, width: w, x: Math.max(area.x, Math.min(b.x, area.x + area.width - w)) };
}

/** The main window's bounds before In flight grew it, and after, so closing In flight can give the width back. */
let flightGrew: { before: Rectangle; after: Rectangle } | null = null;

/**
 * Fits the main window to the docked In flight panel (FlightRoom): grows it to `want` unless it's fullscreen or
 * maximized, and keeps it from getting narrower than `min`, both within its screen. Null (In flight closed) puts the
 * minimum back and gives back the width In flight took, unless the window was moved or resized since.
 */
export function fitFlight(w: BrowserWindow, room: FlightRoom | null): void {
  if (!room) {
    const grew = flightGrew;
    flightGrew = null;
    w.setMinimumSize(MAIN_MIN.width, MAIN_MIN.height);
    const now = w.getBounds();
    if (grew && now.x === grew.after.x && now.width === grew.after.width) w.setBounds({ ...now, x: grew.before.x, width: grew.before.width }, true);
    return;
  }
  const b = w.getBounds(), area = screen.getDisplayMatching(b).workArea;
  const next = w.isFullScreen() || w.isMaximized() ? null : widened(b, area, room.want);
  if (next) {
    flightGrew = { before: flightGrew?.before ?? b, after: next };
    w.setBounds(next, true);
  }
  w.setMinimumSize(Math.min(Math.max(MAIN_MIN.width, Math.round(room.min)), area.width), MAIN_MIN.height);
}

export function mainWindow(): BrowserWindow {
  if (main && !main.isDestroyed()) return main;
  const saved = savedBounds();
  const b = saved && onScreen(saved) ? atLeast(saved, screen.getDisplayMatching(saved).workArea, MAIN_OPEN_MIN) : undefined;
  const w = new BrowserWindow({
    width: b?.width ?? MAIN_OPEN.width,
    height: b?.height ?? MAIN_OPEN.height,
    x: b?.x,
    y: b?.y,
    minWidth: MAIN_MIN.width,
    minHeight: MAIN_MIN.height,
    show: false,
    title: 'Kepler',
    ...frame(),
    backgroundColor: windowBg(),
    webPreferences: web(),
  });
  main = w;
  keepAlive(w);
  // Asked again whenever the window comes forward: the GNOME extension can load after Kepler starts at login.
  if (process.platform === 'linux') {
    checkTray();
    w.on('focus', checkTray);
  }
  if (badge) w.setOverlayIcon(badge.image, badge.text);
  let t: NodeJS.Timeout | undefined;
  const remember = () => {
    clearTimeout(t);
    t = setTimeout(() => !w.isDestroyed() && !w.isFullScreen() && saveBounds(w.getNormalBounds()), 400);
  };
  w.on('resize', remember);
  w.on('move', remember);
  mediaActions(w);
  textMenu(w);
  w.webContents.on('did-finish-load', () => {
    for (const n of pendingNav) w.webContents.send('nav', n);
    pendingNav = [];
  });
  load(w, 'main');
  return w;
}

export function showMain(nav?: NavEvent | null, opts: { show?: boolean } = {}): void {
  const w = mainWindow();
  if (nav) {
    if (w.webContents.isLoading()) pendingNav.push(nav);
    else w.webContents.send('nav', nav);
  }
  if (opts.show === false) return;
  if (w.isMinimized()) w.restore();
  if (w.webContents.isLoading()) w.once('ready-to-show', () => showWindow(w));
  else showWindow(w);
  w.focus();
}

/* ---------- menu bar dropdown ---------- */

const DROP_W = 332;
let drop: BrowserWindow | null = null;

export function dropWindow(): BrowserWindow {
  if (drop && !drop.isDestroyed()) return drop;
  const w = new BrowserWindow({
    width: DROP_W,
    height: 260,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: true,
    hasShadow: true,
    roundedCorners: true,
    vibrancy: 'menu',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    // On Windows the tray dropdown stays out of Alt+Tab and the taskbar's window list.
    ...(windows ? { type: 'toolbar' as const } : {}),
    webPreferences: web(),
  });
  drop = w;
  keepAlive(w);
  w.on('blur', () => w.hide());
  load(w, 'tray');
  return w;
}

/**
 * Where the dropdown goes for a tray icon at `anchor` on a screen whose work area is `area`. Under a menu bar item
 * (the Mac, or a taskbar at the top) it opens below, right-aligned to it as in the mockup; over a taskbar at the bottom
 * it opens above; beside a taskbar on the left or right it opens next to it. It stays on screen in every case.
 */
export function dropPosition(anchor: Rectangle, area: Rectangle, height: number): { x: number; y: number; above: boolean } {
  const right = area.x + area.width, bottom = area.y + area.height;
  const inX = (x: number) => Math.max(area.x + 8, Math.min(right - DROP_W - 8, x));
  const inY = (y: number) => Math.max(area.y + 8, Math.min(bottom - height - 8, y));
  if (anchor.x >= right) return { x: anchor.x - DROP_W - 4, y: inY(anchor.y + anchor.height - height), above: false };
  if (anchor.x + anchor.width <= area.x) return { x: anchor.x + anchor.width + 4, y: inY(anchor.y + anchor.height - height), above: false };
  const x = inX(anchor.x + anchor.width - DROP_W);
  if (anchor.y + anchor.height / 2 < area.y + area.height / 2) return { x, y: anchor.y + anchor.height + 4, above: false };
  return { x, y: Math.max(area.y + 8, anchor.y - height - 4), above: true };
}

/** The dropdown's bottom edge while it sits above a bottom taskbar, so it grows upwards as its content changes. */
let dropBottom: number | null = null;

/** Opens the dropdown at the tray icon. Without the icon's bounds (an empty rectangle), it opens at the pointer. */
export function toggleDrop(anchor: Rectangle): void {
  const w = dropWindow();
  if (w.isVisible()) return w.hide();
  const at = anchor.width && anchor.height ? anchor : { ...screen.getCursorScreenPoint(), width: 1, height: 1 };
  const area = screen.getDisplayNearestPoint({ x: at.x, y: at.y }).workArea;
  const [, h] = w.getSize();
  const { x, y, above } = dropPosition(at, area, h);
  dropBottom = above ? y + h : null;
  w.setPosition(Math.round(x), Math.round(y));
  whenLoaded(w, () => {
    w.show();
    w.focus();
  });
}

export const hideDrop = (): void => {
  if (drop && !drop.isDestroyed()) drop.hide();
};

/* ---------- global quick add ---------- */

const QUICK_W = 690, MARGIN_X = 40, MARGIN_TOP = 24, MARGIN_BOTTOM = 64;
let quick: BrowserWindow | null = null;
let cameFromKepler = false;

export function quickWindow(): BrowserWindow {
  if (quick && !quick.isDestroyed()) return quick;
  const w = new BrowserWindow({
    width: QUICK_W + MARGIN_X * 2,
    height: 300,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: web(),
  });
  quick = w;
  keepAlive(w);
  w.setAlwaysOnTop(true, 'floating');
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  w.on('blur', () => hideQuick(false));
  load(w, 'quick');
  return w;
}

/** Shows quick add in the upper third of the display the pointer is on. */
export function showQuick(): void {
  const w = quickWindow();
  if (w.isVisible()) return hideQuick(true);
  cameFromKepler = BrowserWindow.getAllWindows().some((x) => x !== w && x.isFocused());
  hideDrop();
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const [, h] = w.getSize();
  w.setBounds({
    x: Math.round(area.x + (area.width - QUICK_W) / 2 - MARGIN_X),
    y: Math.round(area.y + area.height * 0.2 - MARGIN_TOP),
    width: QUICK_W + MARGIN_X * 2,
    height: h,
  });
  whenLoaded(w, () => {
    w.show();
    w.focus();
  });
}

/** Hides quick add. After Esc or creating a task, focus goes back to the app you were in. */
export function hideQuick(returnFocus: boolean): void {
  if (!quick || quick.isDestroyed() || !quick.isVisible()) return;
  quick.hide();
  quick.webContents.send('win:hidden');
  if (returnFocus && !cameFromKepler && process.platform === 'darwin') app.hide();
}

/** Fits the dropdown or quick add window to its content. */
export function fitWindow(w: BrowserWindow, contentHeight: number): void {
  const h = Math.max(40, Math.round(contentHeight));
  if (w === drop && dropBottom !== null && w.isVisible()) w.setBounds({ x: w.getBounds().x, y: Math.round(dropBottom - h), width: DROP_W, height: h });
  else if (w === drop) w.setSize(DROP_W, h);
  else if (w === quick) w.setSize(QUICK_W + MARGIN_X * 2, h + MARGIN_TOP + MARGIN_BOTTOM);
}

/** The Windows taskbar's badge: an overlay on the main window's button (app.setBadgeCount does nothing there). */
let badge: { image: NativeImage; text: string } | null = null;
export function setTaskbarBadge(next: { image: NativeImage; text: string } | null): void {
  badge = next;
  if (main && !main.isDestroyed()) main.setOverlayIcon(next?.image ?? null, next?.text ?? '');
}

export const isQuick = (w: BrowserWindow | null): boolean => !!w && w === quick;
export const isMain = (w: BrowserWindow | null | undefined): boolean => !!w && w === main;

/** Reloads every window on Kepler's own page from app://, so each gets the policy for the deployment it is on now (appProtocol.ts). */
export function reloadPages(): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && w.webContents.getURL().startsWith(APP_PAGE)) w.webContents.reload();
}

/** Sends to every window still on Kepler's own page, never to a page that got in some other way (guard.ts). */
export function broadcast(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && isAppUrl(w.webContents.getURL())) w.webContents.send(channel, payload);
}
