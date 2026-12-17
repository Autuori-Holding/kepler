import { ConvexError, v, type Infer } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalAction, internalMutation, internalQuery, type MutationCtx } from './_generated/server';
import { accessToken } from './integrations';
import { eventFields } from './integrationsSchema';
import { userAction, userMutation, userQuery } from './lib';
import { google } from './providers';
import { ProviderError } from './providers/shared';
import { userZone } from './prefs';
import { addDays, dayKey, startOfDay } from './providers/time';

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** Events from enabled calendars that touch any day in [from, to], with their calendar's look. */
export const range = userQuery({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }) => {
    if (!DAY_KEY.test(from) || !DAY_KEY.test(to)) throw new ConvexError('Days are YYYY-MM-DD');
    const [calendars, connections] = await Promise.all([ctx.db.query('calendars').collect(), ctx.db.query('connections').collect()]);
    const cals = new Map<string, Doc<'calendars'>>();
    for (const c of calendars) if (c.enabled) cals.set(`${c.connectionId}|${c.calendarId}`, c);
    if (!cals.size) return [];
    const labels = new Map<Id<'connections'>, string>(connections.map((c) => [c._id, c.label]));
    const editors = new Set(connections.filter((c) => c.provider === 'google' && google.canEditEvents(c.scope)).map((c) => c._id));
    const events = await ctx.db.query('events').withIndex('by_day', (q) => q.lte('day', to)).filter((q) => q.gte(q.field('endDay'), from)).collect();
    return events.flatMap((e) => {
      const cal = cals.get(`${e.connectionId}|${e.calendarId}`);
      if (!cal || e.deleted) return [];
      return [{
        _id: e._id,
        title: e.title,
        start: e.start,
        end: e.end,
        allDay: e.allDay,
        day: e.day,
        endDay: e.endDay,
        location: e.location,
        url: e.url,
        meetUrl: e.meetUrl,
        status: e.status,
        color: cal.color,
        account: labels.get(e.connectionId) ?? '',
        calendarName: cal.name,
        calendar: cal._id,
        editable: editors.has(e.connectionId) && google.writable(cal.accessRole) && !e.eventId.startsWith(PENDING),
      }];
    }).sort((a, b) => a.start - b.start);
  },
});

/** One event's guests, organizer, notes and time zone for the calendar's hover card, or null when it has none. */
export const details = userQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const eid = ctx.db.normalizeId('events', id), event = eid && await ctx.db.get(eid);
    if (!event || event.deleted) return null;
    const row = await ctx.db.query('eventDetails').withIndex('by_event', (q) => q.eq('connectionId', event.connectionId).eq('calendarId', event.calendarId).eq('eventId', event.eventId)).unique();
    if (!row) return null;
    const { _id, _creationTime, connectionId, calendarId, eventId, ...details } = row;
    return details;
  },
});

/* ---------- editing Google events ---------- */

/** How long a Kepler edit keeps syncs that asked Google earlier from overwriting the row. */
const HOLD = 60_000;
/** Deletes reach Google after this long, so the toast's Undo can still bring the event back. */
const UNDO_WINDOW = 8_000;

const { connectionId: _c, calendarId: _k, ...eventInput } = eventFields;
const before = v.object({ title: v.string(), start: v.number(), end: v.number(), allDay: v.boolean(), day: v.string(), endDay: v.string() });
type Fields = Infer<typeof before>;
const fieldsOf = (e: Fields): Fields => ({ title: e.title, start: e.start, end: e.end, allDay: e.allDay, day: e.day, endDay: e.endDay });

/** The connection and calendar behind an event, if Kepler may change it. */
async function writableCalendar(ctx: MutationCtx, connectionId: Id<'connections'>, calendarId: string) {
  const conn = await ctx.db.get(connectionId);
  const cal = (await ctx.db.query('calendars').withIndex('by_connection', (q) => q.eq('connectionId', connectionId)).collect()).find((c) => c.calendarId === calendarId);
  if (!conn || !cal) throw new ConvexError('This calendar is no longer connected');
  if (!google.canEditEvents(conn.scope)) throw new ConvexError(`Reconnect ${conn.label} in Settings to edit its events`);
  if (!google.writable(cal.accessRole)) throw new ConvexError(`${cal.name} is read-only`);
  return { conn, cal, tz: await userZone(ctx, conn.meta?.timeZone) };
}

async function editableEvent(ctx: MutationCtx, id: string) {
  const eid = ctx.db.normalizeId('events', id), event = eid && await ctx.db.get(eid);
  if (!event || event.deleted) throw new ConvexError('This event no longer exists');
  if (event.eventId.startsWith(PENDING)) throw new ConvexError('This event is still being saved');
  return { event, ...(await writableCalendar(ctx, event.connectionId, event.calendarId)) };
}

const PENDING = 'pending:';
const cleanTitle = (title: string) => title.replace(/\s+/g, ' ').trim();

/** Timed events keep instants; all-day events keep their calendar dates in the account's zone. */
function timed(start: number, end: number, tz: string) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ConvexError('An event has to end after it starts');
  return { start, end, day: dayKey(start, tz), endDay: dayKey(Math.max(start, end - 1), tz) };
}

function allDayFrom(day: string, endDay: string, tz: string) {
  if (!DAY_KEY.test(day) || !DAY_KEY.test(endDay) || endDay < day) throw new ConvexError('Days are YYYY-MM-DD');
  return { day, endDay, start: startOfDay(day, tz), end: startOfDay(addDays(endDay, 1), tz) };
}

function writeError(e: unknown): string {
  if (e instanceof ConvexError) return String(e.data);
  const message = e instanceof Error ? e.message : String(e);
  if (/insufficient authentication scopes/i.test(message)) return 'Reconnect Google in Settings to edit events';
  if (e instanceof ProviderError && (e.status === 404 || e.status === 410)) return 'This event no longer exists in Google Calendar';
  if (e instanceof ProviderError && e.status === 403) return `Google Calendar didn’t allow this change${message.includes(':') ? ` · ${message.split(': ').slice(1).join(': ')}` : ''}`;
  return message;
}

/** Applies an edit to the row right away and returns what the action needs to send it to Google. */
export const beginUpdate = internalMutation({
  args: { id: v.string(), title: v.optional(v.string()), start: v.optional(v.number()), end: v.optional(v.number()), day: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { event, conn, tz } = await editableEvent(ctx, a.id);
    const next: Partial<Fields> = {};
    const body: Record<string, unknown> = {};
    if (a.title !== undefined) {
      const title = cleanTitle(a.title);
      next.title = title || '(No title)';
      body.summary = title;
    }
    if (a.day !== undefined) {
      if (!event.allDay) throw new ConvexError('Move timed events by start and end');
      const span = Math.round((Date.parse(event.endDay) - Date.parse(event.day)) / 86_400_000);
      Object.assign(next, allDayFrom(a.day, addDays(a.day, span), tz));
    } else if (a.start !== undefined || a.end !== undefined) {
      if (event.allDay) throw new ConvexError('All-day events move by day');
      Object.assign(next, timed(a.start ?? event.start, a.end ?? event.end, tz));
    }
    if (next.start !== undefined) Object.assign(body, google.eventTimes({ ...fieldsOf(event), ...next }, tz));
    if (!Object.keys(body).length) throw new ConvexError('Nothing to change');
    const heldUntil = Date.now() + HOLD;
    await ctx.db.patch(event._id, { ...next, heldUntil });
    return { id: event._id, heldUntil, before: fieldsOf(event), conn, calendarId: event.calendarId, eventId: event.eventId, tz, body };
  },
});

/** Writes Google's copy of an event Kepler just changed, unless a newer edit has taken over the row. */
export const settle = internalMutation({
  args: { id: v.id('events'), heldUntil: v.number(), event: v.object(eventInput) },
  handler: async (ctx, { id, heldUntil, event }): Promise<null> => {
    const row = await ctx.db.get(id);
    if (!row || row.heldUntil !== heldUntil) return null;
    const twin = await ctx.db.query('events').withIndex('by_event', (q) => q.eq('connectionId', row.connectionId).eq('eventId', event.eventId)).collect();
    for (const t of twin) if (t._id !== id) await ctx.db.delete(t._id);
    await ctx.db.replace(id, { connectionId: row.connectionId, calendarId: row.calendarId, ...event, heldUntil: Date.now() + HOLD });
    return null;
  },
});

/** Puts a row back after Google refused an edit; a newer edit in flight keeps its own state. */
export const revert = internalMutation({
  args: { id: v.id('events'), heldUntil: v.number(), before: v.optional(before) },
  handler: async (ctx, { id, heldUntil, before: prior }): Promise<null> => {
    const row = await ctx.db.get(id);
    if (!row || row.heldUntil !== heldUntil) return null;
    if (!prior) await ctx.db.delete(id);
    else await ctx.db.patch(id, { ...prior, heldUntil: undefined });
    return null;
  },
});

/** Move, resize or rename one event (one instance of a recurring event). */
export const update = userAction({
  args: { id: v.string(), title: v.optional(v.string()), start: v.optional(v.number()), end: v.optional(v.number()), day: v.optional(v.string()) },
  handler: async (ctx, args): Promise<null> => {
    const p = await ctx.runMutation(internal.events.beginUpdate, args);
    try {
      const token = await accessToken(ctx, p.conn);
      const saved = google.toEvent(await google.patchEvent(token, p.calendarId, p.eventId, p.body), p.tz);
      if (saved) await ctx.runMutation(internal.events.settle, { id: p.id, heldUntil: p.heldUntil, event: saved });
    } catch (e) {
      await ctx.runMutation(internal.events.revert, { id: p.id, heldUntil: p.heldUntil, before: p.before });
      throw new ConvexError(writeError(e));
    }
    return null;
  },
});

/** Events made in Kepler alert when they start, in place of the calendar's default reminders. */
const AT_START = { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] };

export const beginCreate = internalMutation({
  args: { calendar: v.string(), title: v.string(), start: v.number(), end: v.number(), allDay: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const kid = ctx.db.normalizeId('calendars', a.calendar), cal = kid && await ctx.db.get(kid);
    if (!cal) throw new ConvexError('This calendar is no longer connected');
    if (!cal.enabled) throw new ConvexError(`${cal.name} is hidden in Settings`);
    const { conn, tz } = await writableCalendar(ctx, cal.connectionId, cal.calendarId);
    const title = cleanTitle(a.title);
    const when = a.allDay ? allDayFrom(dayKey(a.start, tz), dayKey(Math.max(a.start, a.end - 1), tz), tz) : timed(a.start, a.end, tz);
    const fields = { title: title || '(No title)', allDay: a.allDay === true, ...when };
    const heldUntil = Date.now() + HOLD;
    const id = await ctx.db.insert('events', { connectionId: cal.connectionId, calendarId: cal.calendarId, eventId: `${PENDING}${crypto.randomUUID()}`, ...fields, heldUntil });
    return { id, heldUntil, conn, calendarId: cal.calendarId, tz, body: { summary: title, ...google.eventTimes(fields, tz), ...(fields.allDay ? {} : { reminders: AT_START }) } };
  },
});

/** Creates an event on one of your Google calendars. Returns the new row's id. */
export const create = userAction({
  args: { calendar: v.string(), title: v.string(), start: v.number(), end: v.number(), allDay: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ id: Id<'events'> }> => {
    const p = await ctx.runMutation(internal.events.beginCreate, args);
    try {
      const token = await accessToken(ctx, p.conn);
      const saved = google.toEvent(await google.insertEvent(token, p.calendarId, p.body), p.tz);
      if (saved) await ctx.runMutation(internal.events.settle, { id: p.id, heldUntil: p.heldUntil, event: saved });
    } catch (e) {
      await ctx.runMutation(internal.events.revert, { id: p.id, heldUntil: p.heldUntil });
      throw new ConvexError(writeError(e));
    }
    return { id: p.id };
  },
});

/** Hides the event now and deletes it from Google once the undo window has passed. */
export const remove = userMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const { event } = await editableEvent(ctx, id);
    const deleteJob = await ctx.scheduler.runAfter(UNDO_WINDOW, internal.events.pushDelete, { id: event._id });
    await ctx.db.patch(event._id, { deleted: true, deleteJob, heldUntil: Date.now() + UNDO_WINDOW + HOLD });
    return null;
  },
});

/** Undo for remove: works until the delete has gone to Google. */
export const restore = userMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const eid = ctx.db.normalizeId('events', id), event = eid && await ctx.db.get(eid);
    if (!event?.deleted) return null;
    const job = event.deleteJob && await ctx.db.system.get(event.deleteJob);
    if (job?.state.kind !== 'pending') throw new ConvexError('Already deleted from Google Calendar');
    await ctx.scheduler.cancel(job._id);
    await ctx.db.patch(event._id, { deleted: undefined, deleteJob: undefined, heldUntil: Date.now() + HOLD });
    return null;
  },
});

export const deleting = internalQuery({
  args: { id: v.id('events') },
  handler: async (ctx, { id }) => {
    const event = await ctx.db.get(id);
    if (!event?.deleted) return null;
    const conn = await ctx.db.get(event.connectionId);
    return conn && { event, conn };
  },
});

/**
 * The row stays as a hidden tombstone after Google deletes the event, so a sync that asked Google
 * before the delete can't bring it back; the next sync after the hold drops it.
 */
export const finishDelete = internalMutation({
  args: { id: v.id('events'), ok: v.boolean() },
  handler: async (ctx, { id, ok }): Promise<null> => {
    const row = await ctx.db.get(id);
    if (!row?.deleted) return null;
    await ctx.db.patch(id, ok ? { deleteJob: undefined, heldUntil: Date.now() + HOLD } : { deleted: undefined, deleteJob: undefined, heldUntil: undefined });
    return null;
  },
});

export const pushDelete = internalAction({
  args: { id: v.id('events') },
  handler: async (ctx, { id }): Promise<null> => {
    const d = await ctx.runQuery(internal.events.deleting, { id });
    if (!d) return null;
    try {
      await google.deleteEvent(await accessToken(ctx, d.conn), d.event.calendarId, d.event.eventId);
      await ctx.runMutation(internal.events.finishDelete, { id, ok: true });
    } catch (e) {
      console.error(`Couldn't delete ${d.event.eventId}: ${writeError(e)}`);
      await ctx.runMutation(internal.events.finishDelete, { id, ok: false });
    }
    return null;
  },
});
