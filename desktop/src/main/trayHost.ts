// Whether a Linux desktop shows tray icons. Electron's Tray registers a StatusNotifierItem, which only appears when a
// StatusNotifierWatcher runs (KDE, Xfce, Cinnamon, Ubuntu's GNOME with its AppIndicator extension). Stock GNOME has
// none, and nothing tells the app its icon is invisible, so Kepler asks the session bus.
import { execFile } from 'node:child_process';

const WATCHER = 'org.kde.StatusNotifierWatcher';

const run = (cmd: string, args: string[]) =>
  new Promise<string | null>((resolve) => execFile(cmd, args, { timeout: 2000 }, (err, out) => resolve(err ? null : String(out))));

/** Reads a NameHasOwner reply from gdbus ("(true,)") or dbus-send ("boolean true"). Null when it isn't one. */
export function ownerReply(out: string | null): boolean | null {
  if (out === null) return null;
  if (/\btrue\b/.test(out)) return true;
  if (/\bfalse\b/.test(out)) return false;
  return null;
}

/**
 * Without a watcher, Chromium falls back to an old-style X11 tray icon, which X11 panels (Xfce, MATE, LXDE) still show.
 * GNOME shows neither, and a Wayland session has no X11 tray, so those have no tray at all.
 */
export const xembedTray = (env: NodeJS.ProcessEnv): boolean => env.XDG_SESSION_TYPE !== 'wayland' && !env.WAYLAND_DISPLAY && !/gnome/i.test(env.XDG_CURRENT_DESKTOP ?? '');

/**
 * True when tray icons show, false when they can't (a GNOME or Wayland session with no StatusNotifierWatcher), null
 * when it can't tell (neither gdbus nor dbus-send ran). Always true off Linux. Asked again each time: the GNOME
 * extension can load after Kepler starts at login.
 */
export async function trayHost(env: NodeJS.ProcessEnv = process.env): Promise<boolean | null> {
  if (process.platform !== 'linux') return true;
  const watcher = ownerReply(await run('gdbus', ['call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner', WATCHER]))
    ?? ownerReply(await run('dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus.NameHasOwner', `string:${WATCHER}`]));
  return watcher === false ? xembedTray(env) : watcher;
}
