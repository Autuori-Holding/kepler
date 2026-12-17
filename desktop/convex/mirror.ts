// Task sessions on a Google calendar: while Settings' "Show task sessions on" names a calendar, every
// session has an event there. Session mutations schedule `sync` (lib.ts scheduleMirror), which writes
// Google in the background; a failure is logged and the next edit tries again.
import { ConvexError, v } from 'convex/values';
import { sessionName } from '../src/shared/model';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalAction, internalMutation, internalQuery, type QueryCtx } from './_generated/server';
import { accessToken } from './integrations';
import { scheduleMirror, userMutation } from './lib';
import { google } from './providers';
import { SESSION_PROPERTY } from './providers/google';
import { ProviderError } from './providers/shared';
import { userZone } from './prefs';
import { atMinute, dayKey } from './providers/time';
import { sessionMirror } from './validators';

/** Picks the calendar task sessions show on (null turns it off): sessions from today on get events there, and events elsewhere go. */
export const setCalendar = userMutation({
  args: { id: v.union(v.string(), v.null()) },
  handler: async (ctx, { id }): Promise<null> => {
    const kid = id === null ? null : ctx.db.normalizeId('calendars', id), cal = kid && await ctx.db.get(kid);
    if (id !== null && !cal) throw new ConvexError('This calendar is no longer connected');
    const conn = cal && await ctx.db.get(cal.connectionId);
    if (cal && !google.canEditEvents(conn?.scope)) throw new ConvexError(`Reconnect ${conn?.label ?? 'Google'} in Settings to edit its events`);
    if (cal && !google.writable(cal.accessRole)) throw new ConvexError(`${cal.name} is read-only`);
    for (const c of await ctx.db.query('calendars').collect()) {
      const on = c._id === cal?._id;
      if (!!c.sessions !== on) await ctx.db.patch(c._id, { sessions: on || undefined });
    }
    const today = dayKey(Date.now(), await userZone(ctx, conn?.meta?.timeZone));
    const sessions = await ctx.db.query('sessions').collect();
    await scheduleMirror(ctx, sessions.filter((s) => s.mirror || (cal && s.day >= today)).map((s) => s._id));
    return null;
  },
});

async function place(ctx: QueryCtx, calendar: Id<'calendars'>): Promise<{ cal: Doc<'calendars'>; conn: Doc<'connections'>; tz: string } | null> {
  const cal = await ctx.db.get(calendar), conn = cal && await ctx.db.get(cal.connectionId);
  return cal && conn ? { cal, conn, tz: await userZone(ctx, conn.meta?.timeZone) } : null;
}

/** Google event ids are 5–1024 characters of 0-9 and a-v, so the session id goes in as hex. */
const eventIdFor = (id: Id<'sessions'>) => Array.from(id, (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');

/** What a session's event should be and where it is now, or null when the two already match. */
export const plan = internalQuery({
  args: { id: v.id('sessions') },
  handler: async (ctx, { id }) => {
    const s = await ctx.db.get(id);
    if (!s) return null;
    const target = s.unmirrored || s.draft ? null : await ctx.db.query('calendars').filter((q) => q.eq(q.field('sessions'), true)).first();
    const there = target && await place(ctx, target._id);
    let want = null;
    if (there && google.canEditEvents(there.conn.scope) && google.writable(there.cal.accessRole)) {
      const tasks = (await ctx.db.query('tasks').withIndex('by_session', (q) => q.eq('sessionId', id)).collect()).filter((t) => t.status !== 'canceled');
      const summary = sessionName(s.title, tasks);
      const start = atMinute(s.day, s.start, there.tz), end = atMinute(s.day, s.end, there.tz);
      want = {
        calendar: there.cal._id,
        calendarId: there.cal.calendarId,
        conn: there.conn,
        eventId: eventIdFor(id),
        synced: JSON.stringify([summary, start, end]),
        body: {
          summary,
          ...google.eventTimes({ allDay: false, start, end, day: s.day, endDay: s.day }, there.tz),
          status: 'confirmed',
          reminders: { useDefault: false },
          extendedProperties: { private: { [SESSION_PROPERTY]: id } },
        },
      };
    }
    const have = s.mirror;
    if (!want && !have) return null;
    if (want && have?.calendar === want.calendar && have.synced === want.synced) return null;
    const old = have && await place(ctx, have.calendar);
    return { want, have: have && { ...have, calendarId: old?.cal.calendarId, conn: old?.conn } };
  },
});

/** Records where a session's event now is; false when the session is gone. */
export const save = internalMutation({
  args: { id: v.id('sessions'), mirror: v.union(sessionMirror, v.null()) },
  handler: async (ctx, { id, mirror }): Promise<boolean> => {
    if (!(await ctx.db.get(id))) return false;
    await ctx.db.patch(id, { mirror: mirror ?? undefined });
    return true;
  },
});

const status = (e: unknown, ...codes: number[]) => e instanceof ProviderError && codes.includes(e.status);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Writes the event under its fixed id: a patch when Kepler made it before, else an insert that falls back to a patch when the id is taken (which also brings back one deleted earlier). */
async function put(token: string, calendarId: string, eventId: string, body: object, made: boolean): Promise<void> {
  if (made) {
    try {
      await google.patchEvent(token, calendarId, eventId, body);
      return;
    } catch (e) {
      if (!status(e, 404, 410)) throw e;
    }
  }
  try {
    await google.insertEvent(token, calendarId, { id: eventId, ...body });
    return;
  } catch (e) {
    if (!status(e, 409)) throw e;
  }
  await google.patchEvent(token, calendarId, eventId, body);
}

/** Brings a session's event in line with the session, checking again after each write so an edit made meanwhile lands too. */
export const sync = internalAction({
  args: { id: v.id('sessions') },
  handler: async (ctx, { id }): Promise<null> => {
    try {
      for (let round = 0; round < 3; round++) {
        const p = await ctx.runQuery(internal.mirror.plan, { id });
        if (!p) return null;
        const { want, have } = p;
        if (have && have.calendar !== want?.calendar) {
          if (have.conn && have.calendarId) await google.deleteEvent(await accessToken(ctx, have.conn), have.calendarId, have.eventId);
          await ctx.runMutation(internal.mirror.save, { id, mirror: null });
          continue;
        }
        if (!want) return null;
        const token = await accessToken(ctx, want.conn);
        await put(token, want.calendarId, want.eventId, want.body, !!have);
        if (!(await ctx.runMutation(internal.mirror.save, { id, mirror: { calendar: want.calendar, eventId: want.eventId, synced: want.synced } }))) {
          await google.deleteEvent(token, want.calendarId, want.eventId);
          return null;
        }
      }
    } catch (e) {
      console.error(`Couldn't mirror session ${id} to Google Calendar: ${message(e)}`);
    }
    return null;
  },
});

export const removing = internalQuery({
  args: { calendar: v.id('calendars') },
  handler: async (ctx, { calendar }) => place(ctx, calendar),
});

/** Deletes the event of a session that is gone. */
export const remove = internalAction({
  args: { mirror: sessionMirror },
  handler: async (ctx, { mirror }): Promise<null> => {
    const at = await ctx.runQuery(internal.mirror.removing, { calendar: mirror.calendar });
    if (!at) return null;
    try {
      await google.deleteEvent(await accessToken(ctx, at.conn), at.cal.calendarId, mirror.eventId);
    } catch (e) {
      console.error(`Couldn't delete the event of a deleted session: ${message(e)}`);
    }
    return null;
  },
});
