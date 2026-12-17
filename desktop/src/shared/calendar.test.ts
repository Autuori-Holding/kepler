import { describe, expect, it } from 'vitest';
import { anytimeSubtasks, anytimeTasks, blockTasks, calendarControls, calendarPlace, echoes, googleToggle, monthGrid, monthItems, openingDate, parseClock, planSubtaskOn, rangeTitle, searchScore, sessionSummary, sessionSuggestions, snap15, suggestionLabel, writableCalendars } from './calendar';
import { applyOp, Draft } from './ops';
import type { Calendar, Connection, ExternalEvent } from './integrations';
import { Model } from './model';
import { dkey, setWeekStart } from './time';
import type { Session, Task } from './types';

const T = (num: number, f: Partial<Task> = {}): Task => ({
  _id: 't' + num, _creationTime: 0, num, title: 'Task ' + num, notes: '', status: 'todo', priority: 0, tags: [],
  length: 60, link: '', checklist: [], createdAt: num, updatedAt: num, ...f,
});
const S = (id: string, f: Partial<Session>): Session => ({ _id: id, _creationTime: 0, day: '2030-03-04', start: 600, end: 660, title: '', ...f });

describe('calendar helpers', () => {
  it('snaps to the nearest quarter hour inside the day', () => {
    expect([snap15(7), snap15(8), snap15(-20), snap15(1450)]).toEqual([0, 15, 0, 1440]);
  });

  it('builds Monday-first weeks that cover the month', () => {
    const g = monthGrid(new Date(2026, 9, 14));
    expect(g.length).toBe(35);
    expect(dkey(g[0])).toBe('2026-09-28');
    expect(dkey(g[g.length - 1])).toBe('2026-11-01');
  });

  it('builds Sunday-first weeks when the week starts on Sunday', () => {
    setWeekStart(true);
    try {
      const g = monthGrid(new Date(2026, 9, 14));
      expect(dkey(g[0])).toBe('2026-09-27');
      expect(g[0].getDay()).toBe(0);
    } finally {
      setWeekStart(false);
    }
  });

  it('titles a range by month, or both months when it crosses one', () => {
    expect(rangeTitle(new Date(2026, 9, 12), new Date(2026, 9, 18))).toBe('October 2026');
    expect(rangeTitle(new Date(2026, 9, 26), new Date(2026, 10, 1))).toBe('Oct – Nov 2026');
  });

  it('lists a month cell with all-day events first, then sessions and timed events by start', () => {
    const m = new Model({ tasks: [T(1, { sessionId: 's1' })], sessions: [S('s1', { start: 720, end: 780 })], tags: [], nextNum: 2 });
    const ev = (id: string, f: Partial<ExternalEvent>): ExternalEvent => ({ _id: id, title: id, start: 0, end: 0, allDay: false, day: '2030-03-04', endDay: '2030-03-04', color: '#fff', account: 'a', calendarName: 'c', ...f });
    const at = (h: number) => new Date(2030, 2, 4, h).getTime();
    const items = monthItems(m, [ev('timed', { start: at(9), end: at(10) }), ev('all', { allDay: true })], '2030-03-04');
    expect(items.map((x) => [x.id, x.time])).toEqual([['all', ''], ['timed', '9am'], ['s1', '12pm']]);
    expect(items[2].label).toBe('Task 1');
  });

  it('puts anytime tasks in the All day row and suggests open tasks for a session', () => {
    const m = new Model({
      tasks: [T(1, { day: '2030-03-04' }), T(2, { day: '2030-03-04', status: 'canceled' }), T(3, { sessionId: 's1' }), T(4, { status: 'backlog' }), T(5, { status: 'done' })],
      sessions: [S('s1', {})],
      tags: [],
      nextNum: 6,
    });
    expect(anytimeTasks(m, '2030-03-04').map((t) => t.num)).toEqual([1]);
    expect(sessionSuggestions(m, '', { title: '', sessionId: 's1' }).map((x) => x.task.num)).toEqual([4, 1]);
    expect(sessionSuggestions(m, 'task 3', { title: '' }).map((x) => x.task.num)).toEqual([3]);
  });

  it('places a dated subtask on its own day without moving its timed parent', () => {
    const parent = T(1, { sessionId: 's1', checklist: [
      { text: 'Prepare', done: false, date: '2030-03-05' },
      { text: 'Review', done: true, date: '2030-03-04' },
      { text: 'Ship', done: false },
    ] });
    const m = new Model({ tasks: [parent], sessions: [S('s1', {})], tags: [], nextNum: 2 });
    expect(anytimeTasks(m, '2030-03-05')).toEqual([]);
    expect(anytimeSubtasks(m, '2030-03-05')).toEqual([{ task: parent, item: parent.checklist[0], index: 0 }]);
    expect(anytimeSubtasks(m, '2030-03-04')).toEqual([{ task: parent, item: parent.checklist[1], index: 1 }]);
  });

  it('offers only enabled, writable calendars on accounts Kepler may edit', () => {
    const conns: Connection[] = [{ _id: 'a', provider: 'google', label: 'me', status: 'active', canEdit: true }, { _id: 'b', provider: 'google', label: 'old', status: 'active' }];
    const cal = (id: string, f: Partial<Calendar>): Calendar => ({ _id: id, connectionId: 'a', calendarId: id, name: id, color: '#fff', enabled: true, primary: false, writable: true, ...f });
    const out = writableCalendars([cal('ok', {}), cal('off', { enabled: false }), cal('ro', { writable: false }), cal('other', { connectionId: 'b' })], conns);
    expect(out.map((x) => x.cal._id)).toEqual(['ok']);
  });
});

describe('session calendar controls', () => {
  const me: Connection = { _id: 'a', provider: 'google', label: 'me@example.com', status: 'active', canEdit: true };
  const work: Connection = { _id: 'b', provider: 'google', label: 'work@example.com', status: 'active', canEdit: true };
  const cal = (id: string, f: Partial<Calendar>): Calendar => ({ _id: id, connectionId: 'a', calendarId: id, name: id, color: '#fff', enabled: true, primary: false, writable: true, ...f });
  const mine = cal('mine', { name: 'me@example.com', primary: true, sessions: true });
  const family = cal('family', { name: 'Family' });
  const ids = (c: ReturnType<typeof calendarControls>) => c.accounts.map((a) => [a.conn.label, a.cals.map((x) => x._id)]);

  it('has nothing to show with no Google account', () => {
    expect(calendarControls([], [], {}, true)).toEqual({ google: null, accounts: [] });
  });

  it('with one account: the toggle names the calendar sessions show on, and an event can go on any editable calendar', () => {
    const c = calendarControls([family, mine, cal('ro', { writable: false }), cal('off', { enabled: false })], [me], {}, true);
    expect(c.google).toEqual({ place: 'me@example.com', on: true });
    expect(ids(c)).toEqual([['me@example.com', ['mine', 'family']]]);
    expect(calendarControls([family, mine], [me], { unmirrored: true }, true).google).toEqual({ place: 'me@example.com', on: false });
  });

  it('with several accounts: calendars are grouped by account, and the toggle names a non-main calendar with its account', () => {
    const team = cal('team', { connectionId: 'b', name: 'Team', sessions: true });
    const c = calendarControls([cal('mine', { name: 'me@example.com', primary: true }), family, team, cal('wp', { connectionId: 'b', name: 'work@example.com', primary: true })], [me, work], {}, true);
    expect(c.google).toEqual({ place: 'Team · work@example.com', on: true });
    expect(ids(c)).toEqual([['me@example.com', ['mine', 'family']], ['work@example.com', ['wp', 'team']]]);
  });

  it('offers no toggle while Settings shows sessions on no calendar, and no event once the session has tasks', () => {
    expect(calendarControls([family], [me], {}, true).google).toBeNull();
    const c = calendarControls([family, mine], [me], {}, false);
    expect(c.accounts).toEqual([]);
    expect(c.google?.on).toBe(true);
  });

  it('summarises what will happen in plain words', () => {
    expect(sessionSummary({ place: 'me@example.com', on: true })).toBe('Session · also on Google Calendar');
    expect(sessionSummary({ place: 'me@example.com', on: false })).toBe('Session · only in Kepler');
    expect(sessionSummary(null)).toBe('Session · only in Kepler');
    expect(calendarPlace(family, me)).toBe('Family · me@example.com');
    expect(calendarPlace(family, undefined)).toBe('Family');
  });

  it("writes the toggle to the session's existing unmirrored flag, cleared when it's back on", () => {
    expect(googleToggle('s1', false)).toEqual({ kind: 'updateSession', id: 's1', unmirrored: true });
    expect(googleToggle('s1', true)).toEqual({ kind: 'updateSession', id: 's1', unmirrored: false });
    const d = new Draft([], [{ _id: 's1', day: '2030-03-04', start: 600, end: 660, title: '' }]);
    applyOp(d, googleToggle('s1', false), { now: 1 });
    expect(d.sessions.get('s1')?.unmirrored).toBe(true);
    applyOp(d, googleToggle('s1', true), { now: 1 });
    expect(d.sessions.get('s1')?.unmirrored).toBeUndefined();
  });
});

describe('session suggestions', () => {
  const P = { _id: 'p1', _creationTime: 0, name: 'Brand refresh', color: '#fff', order: 0, createdAt: 0 };

  it('ranks open tasks by how they relate to the session name, then overdue, then most recently touched', () => {
    const m = new Model({
      tasks: [
        T(1, { title: 'Reply to emails', updatedAt: 90 }),
        T(2, { title: 'Homepage hero designs', updatedAt: 10 }),
        T(3, { title: 'Pick fonts', project: 'p1' }),
        T(4, { title: 'Expense report', day: '2020-01-01', updatedAt: 5 }),
        T(5, { title: 'Design review notes', tags: ['design'], updatedAt: 20 }),
      ],
      sessions: [S('s1', { title: 'Brand homepage design' })],
      projects: [P],
      tags: [],
      nextNum: 6,
    });
    const at = { title: m.sessionName(m.session('s1')!), sessionId: 's1' };
    expect(sessionSuggestions(m, '', at).map((x) => x.task.num)).toEqual([2, 5, 3, 4, 1]);
  });

  it('shows at most five suggestions and five search results', () => {
    const m = new Model({ tasks: Array.from({ length: 9 }, (_, i) => T(i + 1, { title: `Write post ${i + 1}` })), sessions: [], tags: [], nextNum: 10 });
    expect(sessionSuggestions(m, '', { title: 'Writing' })).toHaveLength(5);
    expect(sessionSuggestions(m, 'post', { title: '' })).toHaveLength(5);
  });

  it('finds subtasks while searching, labelled with their parent, and skips done or already planned ones', () => {
    const parent = T(1, { title: 'Launch page', checklist: [
      { text: 'Write hero copy', done: false },
      { text: 'Write FAQ', done: true },
      { text: 'Write footer', done: false, date: '2030-03-04' },
    ] });
    const m = new Model({ tasks: [parent, T(2, { title: 'Write the guide' })], sessions: [S('s1', {})], tags: [], nextNum: 3 });
    const found = sessionSuggestions(m, 'write', { title: '', sessionId: 's1', day: '2030-03-04', subtasks: true });
    expect(found.map((x) => [x.task.num, x.index])).toEqual([[2, undefined], [1, 0]]);
    expect(found.map(suggestionLabel)).toEqual(['Write the guide', 'Write hero copy · Launch page']);
    expect(sessionSuggestions(m, 'hero', { title: '', subtasks: false })).toEqual([]);
    expect(sessionSuggestions(m, '', { title: 'write', subtasks: true }).every((x) => x.index == null)).toBe(true);
  });

  it('searches project names and tags too, behind title matches', () => {
    const m = new Model({ tasks: [T(1, { title: 'Pick fonts', project: 'p1' }), T(2, { title: 'Brand voice doc' })], sessions: [], projects: [P], tags: [], nextNum: 3 });
    expect(sessionSuggestions(m, 'brand', { title: '' }).map((x) => x.task.num)).toEqual([2, 1]);
  });

  it('scores a search by where it matches', () => {
    expect([searchScore('Homepage hero', 'home'), searchScore('The homepage', 'home'), searchScore('Rehome', 'home'), searchScore('hero for homepage', 'hom her'), searchScore('Fonts', 'home')]).toEqual([3, 2, 1, 0.5, 0]);
  });

  it('plans a subtask on the session day', () => {
    expect(planSubtaskOn([{ text: 'a', done: false }, { text: 'b', done: false }], 1, '2030-03-04')).toEqual([{ text: 'a', done: false }, { text: 'b', done: false, date: '2030-03-04' }]);
  });
});

describe('typed times', () => {
  it('reads compact, colon, 24-hour and am/pm forms', () => {
    expect(['930', '9:30', '0930', '14:30', '1430', '2pm', '2:15 PM', '11a', 'noon', '12am'].map((t) => parseClock(t, 540))).toEqual([570, 570, 570, 870, 870, 840, 855, 660, 720, 0]);
  });

  it('picks the reading of a bare hour nearest the current time, or the first one after the start for an end', () => {
    expect(parseClock('3', 840)).toBe(900);
    expect(parseClock('8', 540)).toBe(480);
    expect(parseClock('5', 600, 540)).toBe(1020);
    expect(parseClock('11', 600, 540)).toBe(660);
    expect(parseClock('12', 540)).toBe(720);
  });

  it('rejects what is not a time', () => {
    expect(['', 'soon', '25', '9:75', '13pm', '0am'].map((t) => parseClock(t, 540))).toEqual([null, null, null, null, null, null]);
  });
});

describe('session block task line', () => {
  it('treats a task title that equals or contains the session name, or the reverse, as an echo', () => {
    expect([echoes('Homepage design', 'Homepage design'), echoes('Homepage design', 'homepage  design pass'), echoes('Homepage design pass', 'Homepage'), echoes('Polish', 'Fix nav spacing'), echoes('Polish', '')]).toEqual([true, true, true, false, true]);
  });

  it('lists only the tasks that add something to the name', () => {
    const ts = [T(1, { title: 'Homepage design pass' }), T(2, { title: 'Fix nav spacing' })];
    expect(blockTasks('Homepage design', ts).map((x) => x.num)).toEqual([2]);
    expect(blockTasks('Polish', ts).map((x) => x.num)).toEqual([1, 2]);
  });
});

describe('the date the calendar opens on', () => {
  it('opens on today when nothing was kept in this run of the app', () => {
    expect(openingDate(null, '2026-11-25', 'today')).toBe('today');
    expect(openingDate(undefined, '2026-11-25', 'today')).toBe('today');
  });

  it('keeps the date you moved to for the rest of that day', () => {
    expect(openingDate({ at: '2026-12-07', on: '2026-11-25' }, '2026-11-25', '2026-11-25')).toBe('2026-12-07');
  });

  it('goes back to today once a new day starts', () => {
    expect(openingDate({ at: '2026-12-07', on: '2026-11-25' }, '2026-11-26', '2026-11-26')).toBe('2026-11-26');
  });
});
