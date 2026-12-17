import { bearer, challengeParams, compact, expiresAt, form, ProviderError, redirectUri, request, requireCredentials, type Connected, type Tokens } from './shared';
import { addDays, dayKey, startOfDay } from './time';

const API = 'https://www.googleapis.com/calendar/v3';
const CALENDAR = 'https://www.googleapis.com/auth/calendar.readonly';
const EVENTS = 'https://www.googleapis.com/auth/calendar.events';
const SCOPE = `openid email ${CALENDAR} ${EVENTS}`;
export const NO_CALENDAR_ACCESS = 'Calendar access wasn\'t allowed. Connect again and tick "See and download any calendar".';

export function authorizeUrl(state: string, clientId: string, challenge?: string): string {
  const q = new URLSearchParams({
    ...challengeParams(challenge),
    client_id: clientId,
    redirect_uri: redirectUri('google'),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

/** Revokes Kepler's grant at Google: the refresh token when there is one, which ends its access tokens with it. */
export async function revoke(t: Tokens): Promise<void> {
  await request('Google', 'https://oauth2.googleapis.com/revoke', form({ token: t.refreshToken || t.accessToken }));
}

/** Whether a granted scope string lets Kepler change events (the full calendar scope also does). */
export const canEditEvents = (scope: string | undefined): boolean =>
  !!scope && scope.split(' ').some((s) => s === EVENTS || s === 'https://www.googleapis.com/auth/calendar');

/** Owners and writers can change a calendar's events; readers and free/busy viewers cannot. */
export const writable = (accessRole: string | undefined): boolean => accessRole === 'owner' || accessRole === 'writer';

export async function exchange(code: string, verifier?: string): Promise<Connected> {
  const { clientId, clientSecret } = requireCredentials('google');
  const t = await request('Google', 'https://oauth2.googleapis.com/token', form({
    code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri('google'), grant_type: 'authorization_code', ...(verifier ? { code_verifier: verifier } : {}),
  }));
  if (typeof t.scope === 'string' && !t.scope.split(' ').includes(CALENDAR)) throw new Error(NO_CALENDAR_ACCESS);
  const me = await request('Google', 'https://openidconnect.googleapis.com/v1/userinfo', bearer(t.access_token));
  return compact({
    accountId: String(me.sub),
    label: me.email ?? String(me.sub),
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: expiresAt(t.expires_in),
    scope: t.scope,
    meta: { email: me.email },
  });
}

export async function refresh(refreshToken: string): Promise<Tokens> {
  const { clientId, clientSecret } = requireCredentials('google');
  const t = await request('Google', 'https://oauth2.googleapis.com/token', form({
    refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token',
  }));
  return compact({
    accessToken: t.access_token,
    refreshToken: t.refresh_token ?? refreshToken,
    expiresAt: expiresAt(t.expires_in),
    scope: t.scope,
  });
}

export interface GoogleCalendar {
  calendarId: string;
  name: string;
  color: string;
  primary: boolean;
  accessRole?: string;
  timeZone?: string;
  selected: boolean;
}

async function pages<T>(token: string, url: string, params: Record<string, string>): Promise<T[]> {
  const out: T[] = [];
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams(pageToken ? { ...params, pageToken } : params);
    const r = await request('Google Calendar', `${url}?${q}`, bearer(token));
    out.push(...(r.items ?? []));
    pageToken = r.nextPageToken;
  } while (pageToken);
  return out;
}

export async function listCalendars(token: string): Promise<GoogleCalendar[]> {
  const items = await pages<any>(token, `${API}/users/me/calendarList`, { maxResults: '250' });
  return items.map((c) => compact({
    calendarId: String(c.id),
    name: c.summaryOverride ?? c.summary ?? String(c.id),
    color: c.backgroundColor ?? '#8a8f98',
    primary: c.primary === true,
    accessRole: c.accessRole,
    timeZone: c.timeZone,
    selected: c.selected === true,
  }));
}

export interface EventInput {
  eventId: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  day: string;
  endDay: string;
  location?: string;
  url?: string;
  meetUrl?: string;
  status?: string;
}

export type Rsvp = 'yes' | 'no' | 'maybe' | 'waiting';
export interface EventGuest { name?: string; email?: string; rsvp: Rsvp; organizer?: boolean; self?: boolean; optional?: boolean }
export interface EventDetails { description?: string; organizer?: { name?: string; email?: string }; guests?: EventGuest[]; guestCount?: number; timeZone?: string }

/** Guests kept per event; the card shows five, and the rest count toward "+N". */
export const EVENT_GUESTS = 50;
/** Notes longer than this are cut; the card clamps them far shorter. */
export const EVENT_NOTES = 2000;

const RSVP: Record<string, Rsvp> = { accepted: 'yes', declined: 'no', tentative: 'maybe' };

/**
 * The guests, organizer, notes and time zone a Google event already carries in the list the sync reads, for the
 * hover card. Rooms and other resources aren't guests. The organizer is kept only when it isn't you, and the time zone
 * only when it differs from `tz`, the calendar's. Undefined when there's nothing to show.
 */
export function toDetails(e: any, tz: string): EventDetails | undefined {
  const people: any[] = (e?.attendees ?? []).filter((a: any) => a && !a.resource);
  const guests = people.slice(0, EVENT_GUESTS).map((a): EventGuest => compact({
    name: typeof a.displayName === 'string' && a.displayName.trim() ? a.displayName.trim() : undefined,
    email: a.email || undefined,
    rsvp: RSVP[a.responseStatus] ?? 'waiting',
    organizer: a.organizer === true || undefined,
    self: a.self === true || undefined,
    optional: a.optional === true || undefined,
  }));
  const o = e?.organizer;
  const zoneOf = e?.start?.dateTime ? e.start.timeZone : undefined;
  const notes = typeof e?.description === 'string' ? plainText(e.description) : '';
  const d: EventDetails = compact({
    description: notes ? (notes.length > EVENT_NOTES ? `${notes.slice(0, EVENT_NOTES - 1).trimEnd()}…` : notes) : undefined,
    organizer: o && !o.self && (o.displayName || o.email) ? compact({ name: o.displayName || undefined, email: o.email || undefined }) : undefined,
    guests: guests.length ? guests : undefined,
    guestCount: people.length > guests.length ? people.length : undefined,
    timeZone: typeof zoneOf === 'string' && zoneOf !== tz ? zoneOf : undefined,
  });
  return Object.keys(d).length ? d : undefined;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s: string) => s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, c: string) => {
  if (c[0] !== '#') return ENTITIES[c.toLowerCase()] ?? m;
  const n = c[1] === 'x' || c[1] === 'X' ? parseInt(c.slice(2), 16) : Number(c.slice(1));
  return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
const TAG = /<\/?[a-z][^>]*>/gi;

/**
 * An event description as plain text. Google keeps notes as light HTML (line breaks, paragraphs, lists, links) or as
 * plain text; links keep their address when the text doesn't show it, and a list sits right under the line before it.
 */
export function plainText(html: string): string {
  return decode(
    html
      .replace(/\r\n?/g, '\n')
      .replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
        const text = inner.replace(TAG, '').trim();
        if (!text) return href;
        return /^https?:/i.test(href) && !/^https?:/i.test(text) && !text.includes(href) ? `${text} (${href})` : text;
      })
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n• ')
      .replace(/<\/(p|div|h[1-6]|tr|ul|ol)>/gi, '\n')
      .replace(TAG, ''),
  )
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{2,}(?=• )/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The private extended property marking events Kepler made to show a task session; syncs skip them. */
export const SESSION_PROPERTY = 'keplerSession';

/**
 * Normalizes one Google event. All-day events keep their calendar dates (Google's end date is
 * exclusive, so endDay is the day before it); timed events get day keys in `tz`.
 * Cancelled events, working-location markers and Kepler's own task-session events are dropped.
 */
export function toEvent(e: any, tz: string): EventInput | null {
  if (!e?.id || e.status === 'cancelled' || e.eventType === 'workingLocation' || e.extendedProperties?.private?.[SESSION_PROPERTY]) return null;
  const allDay = Boolean(e.start?.date);
  let start: number, end: number, day: string, endDay: string;
  if (allDay) {
    day = e.start.date;
    const exclusive = e.end?.date && e.end.date > day ? e.end.date : addDays(day, 1);
    endDay = addDays(exclusive, -1);
    start = startOfDay(day, tz);
    end = startOfDay(exclusive, tz);
  } else {
    start = Date.parse(e.start?.dateTime);
    end = Date.parse(e.end?.dateTime ?? e.start?.dateTime);
    if (Number.isNaN(start)) return null;
    if (Number.isNaN(end) || end < start) end = start;
    day = dayKey(start, tz);
    endDay = dayKey(Math.max(start, end - 1), tz);
  }
  const video = e.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === 'video')?.uri ?? meetingLink(`${e.location ?? ''} ${e.description ?? ''}`);
  const declined = e.attendees?.some((a: any) => a.self && a.responseStatus === 'declined');
  return compact({
    eventId: String(e.id),
    title: (e.summary ?? '').trim() || '(No title)',
    start, end, allDay, day, endDay,
    location: e.location || undefined,
    url: e.htmlLink || undefined,
    meetUrl: e.hangoutLink ?? video ?? undefined,
    status: declined ? 'declined' : e.status,
  });
}

const MEETING = /https:\/\/(?:[\w-]+\.)?(?:zoom\.us\/(?:j|my|w)\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join\/|teams\.live\.com\/meet\/|whereby\.com\/|around\.co\/|app\.cal\.com\/video\/)[^\s"'<>)]+/i;

/** A video link written into the location or description, for meetings without Google conferencing data. */
export const meetingLink = (text: string): string | undefined => text.replace(/&amp;/g, '&').match(MEETING)?.[0];

export async function listEvents(token: string, calendarId: string, timeMin: number, timeMax: number, tz: string): Promise<(EventInput & { details?: EventDetails })[]> {
  const items = await pages<any>(token, `${API}/calendars/${encodeURIComponent(calendarId)}/events`, {
    timeMin: new Date(timeMin).toISOString(),
    timeMax: new Date(timeMax).toISOString(),
    singleEvents: 'true',
    maxResults: '2500',
  });
  return items.flatMap((e) => {
    const ev = toEvent(e, tz);
    if (!ev) return [];
    const details = toDetails(e, tz);
    return [details ? { ...ev, details } : ev];
  });
}

const eventsUrl = (calendarId: string, eventId?: string) =>
  `${API}/calendars/${encodeURIComponent(calendarId)}/events${eventId === undefined ? '' : `/${encodeURIComponent(eventId)}`}`;

const json = (token: string, method: string, body?: unknown): RequestInit => ({
  method,
  headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** Google's start/end for an event: dates for all-day events (end exclusive), instants in `tz` otherwise. */
export function eventTimes(e: Pick<EventInput, 'allDay' | 'start' | 'end' | 'day' | 'endDay'>, tz: string): { start: object; end: object } {
  if (e.allDay) return { start: { date: e.day }, end: { date: addDays(e.endDay, 1) } };
  return { start: { dateTime: new Date(e.start).toISOString(), timeZone: tz }, end: { dateTime: new Date(e.end).toISOString(), timeZone: tz } };
}

/** Changes one event, or one instance of a recurring event (instance ids come from singleEvents=true). */
export const patchEvent = (token: string, calendarId: string, eventId: string, body: object): Promise<any> =>
  request('Google Calendar', eventsUrl(calendarId, eventId), json(token, 'PATCH', body));

export const insertEvent = (token: string, calendarId: string, body: object): Promise<any> =>
  request('Google Calendar', eventsUrl(calendarId), json(token, 'POST', body));

/** An event that is already gone counts as deleted. */
export async function deleteEvent(token: string, calendarId: string, eventId: string): Promise<void> {
  try {
    await request('Google Calendar', eventsUrl(calendarId, eventId), json(token, 'DELETE'));
  } catch (e) {
    if (!(e instanceof ProviderError && (e.status === 404 || e.status === 410))) throw e;
  }
}
