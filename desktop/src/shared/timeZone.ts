// Your time zone. Each app reports its device's zone, and Settings can pin one instead. Convex works in it for calendar
// sync, event writes, task sessions on Google and Kepler Agent, where no device is there to say what "today" is. The apps
// keep drawing times on their own device's clock. The Mac app, the phone app and Convex share this file.
import { TIME_ZONES } from './timeZones';

/** The prefs rows: the zone you pinned ('' or unset follows your device) and the one your device last reported. */
export const ZONE_PREFS = { pinned: 'timeZone', device: 'deviceTimeZone' } as const;

/** Whether this runtime knows the zone. */
export function validZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Whether a value may be stored for a zone pref; an empty pinned zone means automatic. */
export const ZONE_VALID: Record<string, (value: string) => boolean> = {
  [ZONE_PREFS.pinned]: (value) => value === '' || validZone(value),
  [ZONE_PREFS.device]: validZone,
};

/** The zone this device is in, or UTC when the runtime can't say. */
export function deviceZone(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz && validZone(tz) ? tz : 'UTC';
}

/** The zone Kepler works in: the pinned one, else the one a device last reported, else the fallback. */
export const chosenZone = (prefs: Record<string, string | undefined> | undefined, fallback = 'UTC'): string => prefs?.[ZONE_PREFS.pinned] || prefs?.[ZONE_PREFS.device] || fallback;

/** Minutes a zone is ahead of UTC at an instant, or null where the runtime can't tell. */
export function zoneMinutes(tz: string, at = Date.now()): number | null {
  try {
    const p: Record<string, number> = {};
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    for (const x of f.formatToParts(at)) if (x.type !== 'literal') p[x.type] = Number(x.value);
    const wall = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!);
    const mins = Math.round((wall - Math.floor(at / 60_000) * 60_000) / 60_000);
    return Number.isFinite(mins) ? mins : null;
  } catch {
    return null;
  }
}

/** "GMT-5", "GMT+5:30" or "GMT", or '' where the runtime can't tell. */
export function zoneOffset(tz: string, at = Date.now()): string {
  const mins = zoneMinutes(tz, at);
  if (mins === null) return '';
  if (!mins) return 'GMT';
  const abs = Math.abs(mins);
  return 'GMT' + (mins < 0 ? '-' : '+') + Math.floor(abs / 60) + (abs % 60 ? ':' + String(abs % 60).padStart(2, '0') : '');
}

/** The city a zone is named for: "New York" for America/New_York, "Buenos Aires" for America/Argentina/Buenos_Aires. */
export const zoneCity = (tz: string): string => tz.split('/').pop()!.replaceAll('_', ' ');

/** "New York, GMT-5". */
export function zoneLabel(tz: string, at = Date.now()): string {
  const offset = zoneOffset(tz, at);
  return offset ? zoneCity(tz) + ', ' + offset : zoneCity(tz);
}

export interface ZoneOption {
  id: string;
  city: string;
  /** The first part of the name, such as America or Europe; empty for UTC. */
  region: string;
  offset: string;
  minutes: number;
}

/** Every zone, west to east and then by city, matching the query against its city, its name and its offset. */
export function zoneOptions(query = '', at = Date.now()): ZoneOption[] {
  const q = query.trim().toLowerCase().replaceAll('_', ' ');
  const all = TIME_ZONES.map((id) => ({ id, city: zoneCity(id), region: id.includes('/') ? id.split('/')[0]! : '', offset: zoneOffset(id, at), minutes: zoneMinutes(id, at) ?? 0 }));
  const hits = q ? all.filter((z) => z.city.toLowerCase().includes(q) || z.id.toLowerCase().replaceAll('_', ' ').includes(q) || z.offset.toLowerCase() === q) : all;
  return hits.sort((a, b) => a.minutes - b.minutes || a.city.localeCompare(b.city));
}
