// Calendar rules desktop and phone share: the month grid, the range title, 15-minute snapping, what a
// day shows in the All day row and in a month cell, which Google calendars Kepler may add events to, and
// which date the calendar opens on.
import { allDayForDay, eventsForDay, eventTitle, type Calendar, type Connection, type ExternalEvent } from './integrations';
import type { Model } from './model';
import type { NewTask, Op } from './ops';
import { parseQuick } from './parse';
import { locale, t } from './i18n';
import { addDays, capitalize, monthName, monthYear, tshort, weekCol, weekStartOf } from './time';
import type { ChecklistItem, Session, Task } from './types';

/** A date the calendar was moved to, kept in memory with the day that was today when it moved. */
export type KeptDate<T> = { at: T; on: string };

/** Where the calendar opens: where it was kept earlier the same day in this run of the app, otherwise today. Nothing kept is ever stored on disk. */
export const openingDate = <T>(kept: KeptDate<T> | null | undefined, today: string, todayAt: T): T => (kept?.on === today ? kept.at : todayAt);

/** Rounds minutes to the nearest quarter hour, within the day. */
export const snap15 = (m: number): number => Math.max(0, Math.min(1440, Math.round(m / 15) * 15));

/**
 * Where a block `len` minutes long lands when a drag would put its start at `raw` minutes: the nearest quarter hour, or the
 * nearest place where its start or end meets one of `edges` (the starts and ends of the other blocks in that day) when that is
 * closer, so it can line up with a 10:20 meeting. Always within the day. A worklet, so the phone app's drag runs it on the UI thread.
 */
export const snapMove = (raw: number, len: number, edges: readonly number[]): number => {
  'worklet';
  const max = 1440 - len;
  let best = Math.max(0, Math.min(max, Math.round(raw / 15) * 15));
  for (const e of edges)
    for (const at of [e, e - len]) if (at >= 0 && at <= max && Math.abs(at - raw) <= Math.abs(best - raw)) best = at;
  return best;
};

/** Where a dragged edge (a resize, or a block's end) lands for `m` minutes: the nearest quarter hour, or one of `edges` when that is closer. */
export const snapEdge = (m: number, edges: readonly number[]): number => {
  'worklet';
  let best = Math.max(0, Math.min(1440, Math.round(m / 15) * 15));
  for (const e of edges) if (e >= 0 && e <= 1440 && Math.abs(e - m) <= Math.abs(best - m)) best = e;
  return best;
};

/**
 * A typed time of day in minutes: "930", "9:30", "2pm", "2:15p", "14:30", "noon". Without am or pm, an hour from 1 to 12 takes the
 * reading closest to `near`, or with `after` set, the closest one later than `after` (so an end of "5" after 9 AM is 5 PM).
 */
export function parseClock(text: string, near: number, after?: number): number | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, '').replace(/\./g, '');
  if (s === 'noon') return 720;
  if (s === 'midnight') return after == null ? 0 : 1440;
  const m = s.match(/^(\d{1,2})(?::?(\d{2}))?(a|p|am|pm)?$/);
  if (!m) return null;
  const h = Number(m[1]), mm = Number(m[2] ?? 0), mer = m[3]?.[0];
  if (mm > 59 || h > 24 || (h === 24 && mm)) return null;
  if (mer) return h < 1 || h > 12 ? null : (h % 12) * 60 + mm + (mer === 'p' ? 720 : 0);
  if (h === 0 || h > 12 || m[1].startsWith('0')) return h * 60 + mm;
  const both = [(h % 12) * 60 + mm, (h % 12) * 60 + mm + 720].filter((v) => after == null || v > after);
  return both.length ? both.reduce((a, b) => (Math.abs(b - near) < Math.abs(a - near) ? b : a)) : null;
}

/** Whether a task's title only repeats a session's name: the same, or one contains the other, ignoring case and spacing. */
export function echoes(name: string, title: string): boolean {
  const a = name.trim().toLowerCase().replace(/\s+/g, ' '), b = title.trim().toLowerCase().replace(/\s+/g, ' ');
  return !b || a.includes(b) || b.includes(a);
}

/** The tasks a session block lists in its muted line: those whose title says something its name doesn't. */
export const blockTasks = (name: string, tasks: readonly Task[]): Task[] => tasks.filter((t) => !echoes(name, t.title));

/** Sessions this many minutes or longer also show their full time range at the bottom of the block. */
export const FULL_RANGE_MIN = 120;

/** The weeks (Monday- or Sunday-first, per the setting) that cover the month `anchor` falls in. */
export function monthGrid(anchor: Date): Date[] {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1), start = weekStartOf(first);
  const weeks = Math.ceil((weekCol(first) + new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate()) / 7);
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(start, i));
}

/** "October 2026", or "Oct – Nov 2026" when the range crosses a month. */
export const rangeTitle = (first: Date, last: Date): string =>
  first.getMonth() === last.getMonth() ? capitalize(monthYear(first)) : capitalize(monthRange(first, last));

/** "Oct – Nov 2026" through Intl's range format, or the two month names and the year where the runtime has none (Hermes). */
function monthRange(first: Date, last: Date): string {
  const f = new Intl.DateTimeFormat(locale(), { month: 'short', year: 'numeric' });
  return typeof f.formatRange === 'function' ? f.formatRange(first, last).replace(/[\u2009\u202f]/g, ' ') : `${monthName(first)} – ${monthName(last)} ${last.getFullYear()}`;
}

/** Tasks planned for the day without a time: the All day row. */
export const anytimeTasks = (m: Model, day: string): Task[] => m.tasks.filter((t) => t.day === day && !t.sessionId && t.status !== 'canceled');

/** Dated subtasks stay linked to their parent, but get their own all-day calendar chip. */
export const anytimeSubtasks = (m: Model, day: string): { task: Task; item: ChecklistItem; index: number }[] =>
  m.tasks.filter((t) => t.status !== 'canceled').flatMap((task) => task.checklist.flatMap((item, index) => item.date === day ? [{ task, item, index }] : []));

export interface MonthItem {
  id: string;
  c: string;
  label: string;
  /** Short start time; empty for all-day events. */
  time: string;
  all: boolean;
  /** A session that has already happened. */
  dim: boolean;
  session?: Session;
  event?: ExternalEvent;
}

/** A month cell's items: all-day events first, then sessions and timed events by start. */
export function monthItems(m: Model, external: readonly ExternalEvent[], day: string): MonthItem[] {
  return [
    ...allDayForDay(external, day).map((e) => ({ id: e._id, c: e.color, label: eventTitle(e.title), time: '', all: true, dim: false, event: e })),
    ...[
      ...m.sessions.filter((s) => s.day === day).map((s) => ({ id: s._id, c: m.sessionColor(s), label: m.sessionName(s), start: s.start, dim: m.isPast(s), session: s })),
      ...eventsForDay(external, day).map(({ b, start }) => ({ id: b._id, c: b.color, label: eventTitle(b.title), start, dim: false, event: b })),
    ]
      .sort((a, b) => a.start - b.start)
      .map(({ start, ...x }) => ({ ...x, time: tshort(start), all: false })),
  ];
}

/** Enabled calendars Kepler can write to, with their account. */
export const writableCalendars = (calendars: readonly Calendar[], connections: readonly Connection[]): { cal: Calendar; conn: Connection }[] =>
  calendars.flatMap((cal) => {
    const conn = connections.find((c) => c._id === cal.connectionId);
    return conn?.canEdit && cal.enabled && cal.writable ? [{ cal, conn }] : [];
  });

/** A calendar and its account in a few words: "me@example.com", or "Work · me@example.com" when it isn't the account's own calendar. */
export const calendarPlace = (cal: Calendar, conn: Connection | undefined): string => (!conn || cal.name === conn.label ? cal.name : `${cal.name} · ${conn.label}`);

/**
 * The calendar controls on a session (desktop's popover, the phone sheets): `google` is the "Also show on Google Calendar"
 * toggle, there only while Settings shows task sessions on a calendar, and `accounts` are the calendars the session can
 * become an event on, by account with the main calendar first, empty when `canBecomeEvent` is false (it has tasks).
 */
export interface CalendarControls {
  google: { place: string; on: boolean } | null;
  accounts: { conn: Connection; cals: Calendar[] }[];
}

export function calendarControls(calendars: readonly Calendar[], connections: readonly Connection[], session: { unmirrored?: boolean }, canBecomeEvent: boolean): CalendarControls {
  const mirror = calendars.find((c) => c.sessions);
  const accounts: CalendarControls['accounts'] = [];
  for (const { cal, conn } of canBecomeEvent ? writableCalendars(calendars, connections) : []) {
    const a = accounts.find((x) => x.conn._id === conn._id);
    if (a) a.cals.push(cal);
    else accounts.push({ conn, cals: [cal] });
  }
  for (const a of accounts) a.cals.sort((x, y) => Number(y.primary) - Number(x.primary));
  return {
    google: mirror ? { place: calendarPlace(mirror, connections.find((c) => c._id === mirror.connectionId)), on: !session.unmirrored } : null,
    accounts,
  };
}

/** What a session's closed calendar row says will happen. */
export const sessionSummary = (google: CalendarControls['google']): string => t(google?.on ? 'calendar.choice.sessionGoogle' : 'calendar.choice.sessionKepler');

/** The toggle's write: the session's existing `unmirrored` flag, which the mirror sync reads (cleared when it's back on). */
export const googleToggle = (id: string, on: boolean): Extract<Op, { kind: 'updateSession' }> => ({ kind: 'updateSession', id, unmirrored: !on });

const STOP = new Set(['the', 'and', 'or', 'for', 'to', 'of', 'in', 'on', 'with', 'at', 'my', 'new', 'session', 'tasks']);

/** Lowercase words of two or more letters or digits, without filler words. */
export const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOP.has(w));

/** How many of `want`'s words show up in `have`; words sharing a start of three or more letters count ("design" and "designs"). */
export const overlap = (want: readonly string[], have: readonly string[]): number =>
  want.filter((w) => have.some((h) => h === w || (Math.min(w.length, h.length) >= 3 && (h.startsWith(w) || w.startsWith(h))))).length;

/** How well `text` matches a typed search: 3 when it starts with it, 2 at the start of a word, 1 anywhere, 0.5 when every typed word starts one of its words, else 0. */
export function searchScore(text: string, q: string): number {
  const t = text.toLowerCase(), s = q.trim().toLowerCase();
  if (!s) return 1;
  if (t.startsWith(s)) return 3;
  const at = t.indexOf(s);
  if (at > 0) return /[^\p{L}\p{N}]/u.test(t[at - 1]) ? 2 : 1;
  const tw = t.split(/[^\p{L}\p{N}]+/u), sw = s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return sw.length && sw.every((w) => tw.some((x) => x.startsWith(w))) ? 0.5 : 0;
}

/** A row in a session's "Add a task" list: a task, or the subtask at `index` in its checklist. */
export interface Suggestion {
  task: Task;
  index?: number;
}

const OPEN = ['todo', 'progress', 'backlog'];

/**
 * The session popover's "Add a task" list, at most `limit` rows. Before you type: open tasks not in the session, most related to
 * its `title` first (shared words in the task title, then its project and tags), then overdue, then most recently touched. While
 * you type: tasks and, when `subtasks` is on, open subtasks that match, best match first, with the same tie-breakers.
 */
export function sessionSuggestions(
  m: Model,
  q: string,
  at: { title: string; sessionId?: string; day?: string; exclude?: readonly string[]; subtasks?: boolean },
  limit = 5,
): Suggestion[] {
  const want = words(at.title);
  const related = (t: Task) => 2 * overlap(want, words(t.title)) + overlap(want, words([m.project(t.project)?.name ?? '', ...t.tags].join(' ')));
  const open = m.tasks.filter((t) => OPEN.includes(t.status) && (!at.sessionId || t.sessionId !== at.sessionId) && !at.exclude?.includes(t._id));
  const query = q.trim();
  const rows: { s: Suggestion; score: number; rel: number }[] = [];
  for (const t of open) {
    const rel = related(t);
    const score = query ? Math.max(searchScore(t.title, query), searchScore([m.project(t.project)?.name ?? '', ...t.tags].join(' '), query) / 2) : 0;
    if (!query || score) rows.push({ s: { task: t }, score, rel });
    if (!query || !at.subtasks) continue;
    t.checklist.forEach((item, index) => {
      const sub = !item.done && item.date !== at.day ? searchScore(item.text, query) : 0;
      if (sub) rows.push({ s: { task: t, index }, score: sub, rel });
    });
  }
  return rows
    .sort((x, y) => y.score - x.score || y.rel - x.rel || Number(m.overdue(y.s.task)) - Number(m.overdue(x.s.task)) || y.s.task.updatedAt - x.s.task.updatedAt || x.s.task.num - y.s.task.num || (x.s.index ?? -1) - (y.s.index ?? -1))
    .slice(0, limit)
    .map((r) => r.s);
}

/** A suggestion's label: the task title, or "Subtask · Parent title". */
export const suggestionLabel = (s: Suggestion): string => (s.index == null ? s.task.title : `${s.task.checklist[s.index]?.text ?? ''} · ${s.task.title}`);

/** The checklist with the subtask at `index` planned for `day`, as its own all-day chip; a subtask can't sit inside a timed session. */
export const planSubtaskOn = (checklist: readonly ChecklistItem[], index: number, day: string): ChecklistItem[] => checklist.map((item, i) => (i === index ? { ...item, date: day } : item));

/** The note beside a suggestion: overdue, backlog, when it's planned, or unscheduled. */
export const suggestionNote = (m: Model, task: Task): string => (m.overdue(task) ? t('tasks.session.overdue') : task.status === 'backlog' ? t('tasks.note.backlog') : m.whenDay(task) ? m.whenLabel(task) : t('tasks.note.unscheduled'));

/** A task typed into a session's "Add a task" field, with quick-add parsing. */
export function typedTask(text: string, m: Model): NewTask {
  const p = parseQuick(text, m);
  return { title: p.title || text, status: 'todo', priority: p.priority || 0, tags: p.tags, length: p.length || 30, notes: '', link: p.link };
}
