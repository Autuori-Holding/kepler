// What Kepler notifies you about, one setting for every device (Convex prefs): each source you turned off. Convex leaves
// those out of phone pushes (push.ts) and the Mac out of its notifications (src/main/notify.ts). New sign-ins always
// notify. Each device also has its own switch and Pause, which stay on the device.
import { CANVAS } from './canvasAgent';

/** The prefs row: the sources turned off, comma separated; unset or empty notifies about everything. */
export const NOTIFY_PREF = 'notifyOff';

/** Inbox providers that notify, task sessions, which only the Mac shows, and plain chats' replies (Agents › Chats). */
export const NOTIFY_SOURCES = ['slack', 'asana', CANVAS, 'sessions', 'chats'] as const;
export type NotifySource = (typeof NOTIFY_SOURCES)[number];

const known = (s: string): s is NotifySource => (NOTIFY_SOURCES as readonly string[]).includes(s);

/** Whether a value may be stored: known sources, each once, comma separated. */
export function validNotifyOff(value: string): boolean {
  if (!value) return true;
  const list = value.split(',');
  return list.every(known) && new Set(list).size === list.length;
}

/** The sources turned off, from the stored value. */
export const notifyOff = (prefs: Record<string, string | undefined> | undefined): Set<NotifySource> => new Set((prefs?.[NOTIFY_PREF] ?? '').split(',').filter(known));

/** The value to store with one source turned on or off, in a fixed order so two devices write the same string. */
export const withSource = (off: ReadonlySet<NotifySource>, source: NotifySource, on: boolean): string => NOTIFY_SOURCES.filter((s) => (s === source ? !on : off.has(s))).join(',');

/** Whether an Inbox item from this provider notifies. */
export const notifiesAbout = (off: ReadonlySet<string>, provider: string): boolean => !off.has(provider);
