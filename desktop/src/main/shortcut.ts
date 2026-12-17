import { globalShortcut } from 'electron';
import { t } from '../shared/i18n';

let current: string | null = null;

const MAC_KEYS: Record<string, string> = { Control: '⌃', Ctrl: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Command: '⌘', Cmd: '⌘', CommandOrControl: '⌘', CmdOrCtrl: '⌘' };
const PC_KEYS: Record<string, string> = { Control: 'Ctrl', CommandOrControl: 'Ctrl', CmdOrCtrl: 'Ctrl', Option: 'Alt', Super: 'Win', Meta: 'Win', Command: 'Win', Cmd: 'Win' };

/** An accelerator as the platform writes it: ⌃⌥Space on a Mac, Ctrl+Alt+Space elsewhere. */
export function prettyShortcut(acc: string, platform: NodeJS.Platform): string {
  const keys = acc.split('+');
  if (platform === 'darwin') return keys.map((k) => MAC_KEYS[k] ?? k).join('');
  return keys.map((k) => (platform === 'linux' && (k === 'Super' || k === 'Meta') ? 'Super' : PC_KEYS[k] ?? k)).join('+');
}

/** A Wayland session, where an app can only grab a global shortcut through the desktop's GlobalShortcuts portal. */
export const onWayland = (env: NodeJS.ProcessEnv = process.env): boolean => process.platform === 'linux' && (env.XDG_SESSION_TYPE === 'wayland' || !!env.WAYLAND_DISPLAY);

function taken(acc: string): string {
  const keys = prettyShortcut(acc, process.platform);
  if (process.platform === 'darwin') return t('shell.shortcut.takenMac', { keys });
  if (onWayland()) return t('shell.shortcut.takenWayland', { keys });
  return t(process.platform === 'win32' ? 'shell.shortcut.takenWindows' : 'shell.shortcut.takenLinux', { keys });
}

/** Registers the global quick add shortcut. Returns an error message, or null on success. */
export function registerShortcut(acc: string, handler: () => void): string | null {
  if (current) globalShortcut.unregister(current);
  current = null;
  let ok = false;
  try {
    ok = globalShortcut.register(acc, handler);
  } catch {
    return `“${acc}” isn't a shortcut Kepler understands. Pick another one.`;
  }
  if (!ok) return taken(acc);
  current = acc;
  return null;
}
