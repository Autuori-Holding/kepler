// What Kepler's windows may do: stay on Kepler's own page, hand links to the browser, talk to the main process only from
// that page's top frame, and use only the permissions the app needs. A link or file dropped on a window, a redirect,
// or a page that gets in some other way never reaches the bridge or a permission.
import { app, ipcMain, session, shell, type IpcMainEvent, type IpcMainInvokeEvent, type WebFrameMain } from 'electron';
import { APP_PAGE } from './appProtocol';

/**
 * DevTools exist in development only. In a packaged build the console would reach the bridge, which acts as your
 * signed-in Kepler with no Keychain prompt, so no menu item, shortcut or `openDevTools()` may open them.
 */
export const devToolsAllowed = !app.isPackaged;

/**
 * Chromium switches that attach a debugger (CDP over a port or a pipe, V8 flags, DevTools on every page) or run Kepler's
 * processes under another program. A packaged build refuses to start with any of them, since each one reaches the
 * bridge as DevTools would. Node's --inspect flags are refused by the EnableNodeCliInspectArguments fuse as well.
 */
export const DEBUG_SWITCHES = [
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-debugging-io-pipes',
  'remote-allow-origins',
  'auto-open-devtools-for-tabs',
  'js-flags',
  'inspect',
  'inspect-brk',
  'inspect-port',
  'inspect-publish-uid',
  'renderer-cmd-prefix',
  'utility-cmd-prefix',
  'gpu-launcher',
  'wait-for-debugger',
  'wait-for-debugger-children',
  'wait-for-debugger-on-navigation',
];

/**
 * In a packaged build, strips every debugger switch this launch carries and answers which there were, so the caller
 * can exit before anything reads them. Development keeps them all and answers none.
 */
export function refuseDebugSwitches(commandLine: Pick<Electron.CommandLine, 'hasSwitch' | 'removeSwitch'>): string[] {
  if (devToolsAllowed) return [];
  const found = DEBUG_SWITCHES.filter((s) => commandLine.hasSwitch(s));
  for (const s of found) commandLine.removeSwitch(s);
  return found;
}

/** The dev server's URL when Kepler runs in development with one, else undefined. */
export const devServer = (): string | undefined => (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) || undefined;

/** Kepler's own page: the dev server in development, else index.html on app://kepler (appProtocol.ts). */
export const appHome = (): string => devServer() ?? APP_PAGE;

/** Whether `url` is Kepler's own page (any route in its hash): app://kepler/index.html, or in development the dev server's origin. */
export function isAppUrl(url: string | undefined, home = appHome()): boolean {
  try {
    const u = new URL(url ?? ''), h = new URL(home);
    if (h.protocol !== 'app:') return u.origin === h.origin;
    return u.protocol === 'app:' && u.host === h.host && u.pathname === h.pathname;
  } catch {
    return false;
  }
}

/** The top frame of a Kepler page, the only sender the main process listens to. */
export const isAppFrame = (frame: Pick<WebFrameMain, 'parent' | 'url'> | null | undefined, home = appHome()): boolean => !!frame && !frame.parent && isAppUrl(frame.url, home);

const EXTERNAL = new Set(['http:', 'https:', 'mailto:']);

/** Opens a web or mail link in the Mac's default app; anything else (file:, a custom scheme, javascript:) is dropped. */
export function openExternal(url: string): boolean {
  try {
    const u = new URL(url);
    if (!EXTERNAL.has(u.protocol)) return false;
    void shell.openExternal(u.href);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a chat attachment's signed upload URL may point: the agent’s (upload_create signs a Cloud Storage PUT) and
 * Capy's (POST /files signs a PUT to its file bucket).
 */
const UPLOAD_HOSTS = new Set(['storage.googleapis.com', 'capy-file-bucket.s3.us-west-2.amazonaws.com']);

/** Whether upload:put may send the renderer's bytes to `url`: https on the default port, to an upload host, with no userinfo. */
export function uploadAllowed(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && UPLOAD_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

const sentByApp = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => {
  try {
    return isAppFrame(e.senderFrame);
  } catch {
    return false;
  }
};

/** ipcMain.handle that answers only Kepler's own top frame; anything else gets a rejection. */
export function ipcHandle<A extends unknown[], R>(channel: string, fn: (e: IpcMainInvokeEvent, ...args: A) => R): void {
  ipcMain.handle(channel, (e, ...args) => {
    if (!sentByApp(e)) throw new Error(`${channel} is only available to kepler`);
    return fn(e, ...(args as A));
  });
}

/** ipcMain.on that hears only Kepler's own top frame. */
export function ipcOn<A extends unknown[]>(channel: string, fn: (e: IpcMainEvent, ...args: A) => void): void {
  ipcMain.on(channel, (e, ...args) => {
    if (sentByApp(e)) fn(e, ...(args as A));
  });
}

/** The microphone (voice), copying to the clipboard and fullscreen video; nothing else is ever granted. */
const GRANTED = new Set(['media', 'clipboard-sanitized-write', 'fullscreen']);

/** Installs the guards on every window Kepler makes, and the permission handlers on its session. Call before any window. */
export function guardWindows(isWorkspacePreview: (contents: Electron.WebContents) => boolean = () => false): void {
  app.on('web-contents-created', (_e, wc) => {
    if (isWorkspacePreview(wc)) return;
    if (!devToolsAllowed) wc.on('devtools-opened', () => wc.closeDevTools());
    wc.on('will-navigate', (e) => {
      if (!isAppUrl(e.url)) e.preventDefault();
    });
    wc.on('will-redirect', (e) => {
      if (!isAppUrl(e.url)) e.preventDefault();
    });
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.setWindowOpenHandler(({ url }) => {
      openExternal(url);
      return { action: 'deny' };
    });
  });
  guardSession(session.defaultSession);
}

const guarded = new WeakSet<Electron.Session>();

/** The permission handlers on one Electron session: the default one, and each account's own (accounts.ts). */
export function guardSession(ses: Electron.Session): void {
  if (guarded.has(ses)) return;
  guarded.add(ses);
  ses.setPermissionRequestHandler((_wc, permission, done, details) => {
    const audioOnly = permission !== 'media' || ('mediaTypes' in details && !!details.mediaTypes?.length && details.mediaTypes.every((t) => t === 'audio'));
    done(GRANTED.has(permission) && audioOnly && details.isMainFrame && isAppUrl(details.requestingUrl));
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => GRANTED.has(permission) && details.mediaType !== 'video' && details.isMainFrame && isAppUrl(details.requestingUrl ?? origin));
}
