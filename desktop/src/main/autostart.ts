// Launch at login on Linux, where Electron's setLoginItemSettings does nothing: an XDG autostart entry in
// ~/.config/autostart, which GNOME, KDE, Xfce, Cinnamon and the rest run when you sign in.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILE = 'kepler.desktop';

/** The command an autostart entry runs: the AppImage itself when Kepler runs from one (its mount path changes each launch), else the binary. */
export const autostartCommand = (env: NodeJS.ProcessEnv, execPath: string): string => env.APPIMAGE || execPath;

/** Quotes an Exec argument the way the Desktop Entry spec reads it. */
const quoteExec = (arg: string) => (/^[\w./+-]+$/.test(arg) ? arg : `"${arg.replace(/(["\`$\\])/g, '\\$1')}"`).replace(/%/g, '%%');

/** The autostart entry's text. */
export function autostartEntry(command: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Kepler',
    'Comment=AI Engineering Command Center',
    `Exec=${quoteExec(command)}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/** The XDG autostart folder: $XDG_CONFIG_HOME/autostart, or ~/.config/autostart. */
export const autostartDir = (env: NodeJS.ProcessEnv = process.env): string => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart');

/** Writes or removes Kepler's autostart entry. */
export function setAutostart(on: boolean, env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): void {
  const dir = autostartDir(env), file = join(dir, FILE);
  try {
    if (!on) return rmSync(file, { force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, autostartEntry(autostartCommand(env, execPath)));
  } catch (e) {
    console.error('Kepler: launch at login', e);
  }
}
