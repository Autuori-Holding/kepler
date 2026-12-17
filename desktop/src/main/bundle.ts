// A rollout can replace the installed Kepler (on a Mac, /Applications/kepler.app) while this one keeps running on the
// app.asar it opened at launch, so it runs the old code until it's reopened. Each build carries an id twice: compiled
// into this code, and beside app.asar as Resources/build-id. That file is outside the asar, so reading it shows what is
// installed now, not what this process opened. When the two differ, the main window offers Restart to update.
// A build that updates itself (updates.ts) leaves this to the updater, and a development run never offers it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';

export const BUILD_ID_FILE = 'build-id';

const EVERY = 5 * 60 * 1000;
/** How long a restart waits for the windows to close before leaving anyway. */
const QUIT_WAIT = 5000;

const isId = (id: string): boolean => /^[\w-]{8,64}$/.test(id);
const readText = (path: string): string => readFileSync(path, 'utf8');

/** The installed build's id, or null while there's none to read: mid-swap, or a build from before build ids. */
export function installedBuild(resources: string, read: (path: string) => string = readText): string | null {
  try {
    const id = read(join(resources, BUILD_ID_FILE)).trim();
    return isId(id) ? id : null;
  } catch {
    return null;
  }
}

/** Whether a different build is installed. Nothing to read keeps what was known, so a swap in progress changes nothing. */
export const updateReady = (was: boolean, running: string, installed: string | null): boolean => (installed === null ? was : installed !== running);

/** Whether to look at all: only a packaged build with an id, and only when no updater owns updates. */
export const watchesBuild = (packaged: boolean, running: string, selfUpdating: boolean): boolean => packaged && isId(running) && !selfUpdating;

/**
 * Reads the installed build now and every 5 minutes, and again on each `check` (a window gaining focus). Calls
 * `onChange` each time the answer flips.
 */
export function watchBuild(running: string, resources: string, onChange: (ready: boolean) => void, read: (path: string) => string = readText): { check: () => void; stop: () => void } {
  let ready = false;
  const check = (): void => {
    const next = updateReady(ready, running, installedBuild(resources, read));
    if (next === ready) return;
    ready = next;
    onChange(ready);
  };
  check();
  const timer = setInterval(check, EVERY);
  return { check, stop: () => clearInterval(timer) };
}

/**
 * Reopens Kepler on the installed build. Quitting, rather than leaving at once, lets every window write what it still
 * holds (drafts on pagehide, documents on beforeunload) and Chromium save localStorage; the exit is the backstop for a
 * quit that something holds up.
 */
export function restartToUpdate(): void {
  for (const s of new Set([session.defaultSession, ...BrowserWindow.getAllWindows().map((w) => w.webContents.session)])) s.flushStorageData();
  app.relaunch();
  app.quit();
  setTimeout(() => app.exit(0), QUIT_WAIT);
}
