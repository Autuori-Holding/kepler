import { describe, expect, it } from 'vitest';
import { groupChats, LIVE_LIMIT, type Chat } from './agents';
import type { InboxItem } from './integrations';
import type { Captain } from './captains';
import { briefLine, CREW_IDLE, crewActive, crewListed, prState, taskActive, DONE_MS, EXIT_MS, FLIGHT_STATUS, GONE_KEPT, flightCopyText, flightCount, flightElapsed, flightGroups, issueIcon, hiddenRow, listedState, nextLeave, rowIcon, threadShown, waitCall, waitReason, WAIT_SHOWN, withLeaving, type CrewIssue, type FlightHide, type FlightIssue, type FlightThread, type IssueState } from './inFlight';
import { CANVAS, CANVAS_NAME } from './canvasAgent';

const captain = (id: string, name: string): Captain => ({ id, name, color: '#5AAB6B', avatar: { emoji: '⚙️' }, status: 'waiting', needsYou: false, crewNeedsYou: 0, crewCount: 2, unread: false, lastActivityAt: 0 });
const caps = [captain('cap1', 'Halcyon'), captain('cap2', 'Bramble'), captain('cap3', 'Quiet')];
const thread = (id: string, captainId: string, status: FlightThread['status'], at: number, summary?: string): FlightThread => ({ id, captainId, title: id, status, at, ...(summary ? { summary } : {}) });
const chat = (key: string, state: Chat['state'], at: number, archived = false, asked?: string) => ({ key, title: key, state, at, archived, line: 'Working…', latest: { kind: 'working', createdAt: at }, turns: [{ comments: asked ? [{ author: 'You', text: asked, createdAt: at, mine: true }] : [] }] }) as unknown as Chat;

describe('flightGroups', () => {
  it(`groups by Captain in the stored order, working before waiting then newest, with ${CANVAS_NAME} first and empty groups left out`, () => {
    const groups = flightGroups(caps, [{ ...thread('a', 'cap2', 'waiting', 5), queued: true }, { ...thread('b', 'cap1', 'waiting', 9), queued: true }, thread('c', 'cap1', 'working', 1, 'Building the panel'), thread('d', 'cap1', 'working', 3)], [chat('ch1', 'working', 2), chat('ch2', 'ready', 4), chat('ch3', 'sending', 8, false, 'Ink the **12 shapes** from the sketch sheet.'), chat('ch4', 'working', 9, true)]);
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.key)])).toEqual([[CANVAS_NAME, ['ch3', 'ch1']], ['Halcyon', ['d', 'c', 'b']], ['Bramble', ['a']]]);
    expect(groups[1]!.rows[1]).toEqual({ key: 'c', title: 'c', status: 'working', summary: 'Building the panel', since: 1 });
    expect(groups[0]!.rows.map((r) => [r.status, r.summary])).toEqual([['working', 'Ink the 12 shapes from the sketch sheet.'], ['working', '']]);
  });

  it('is empty when nothing is in flight', () => {
    expect(flightGroups(caps, [], [chat('ch2', 'ready', 4)])).toEqual([]);
  });
});

describe(`flightGroups with ${CANVAS_NAME} chats as they are grouped`, () => {
  const NOW = Date.parse('2026-11-11T23:41:00Z'), min = 60_000;
  const turn = (chat: string, kind: InboxItem['kind'], ago: number, p: Partial<InboxItem> = {}, canvas: Partial<NonNullable<InboxItem[typeof CANVAS]>> = {}): InboxItem => ({
    _id: chat, provider: CANVAS, connectionId: 'c', externalId: `acct:turn:${chat}`, kind, title: kind, body: '', author: CANVAS_NAME, context: `Canvas ${chat}`,
    url: '', createdAt: NOW - ago, read: kind === 'working', archived: false, [CANVAS]: { eventId: `e${chat}`, canvasId: chat, chatId: 'main', turnId: chat, outputs: [], ...canvas }, ...p,
  });
  const inFlight = (...turns: InboxItem[]) => flightGroups([], [], groupChats(turns, NOW), NOW).flatMap((g) => g.rows.map((r) => r.key.split(':')[1]));

  it('lists a turn while it runs', () => {
    expect(inFlight(turn('run', 'working', 2 * min))).toEqual(['run']);
  });

  it('drops every terminal state: done, failed (opened or not), a question, and a turn whose session stopped, failed or was replaced', () => {
    const ended = (chat: string, endReason: string) => turn(chat, 'working', 4 * min, {}, { endedAt: NOW - min, endReason });
    expect(inFlight(
      turn('done', 'ready', min), turn('failed', 'failed', min), turn('seen', 'failed', min, { read: true }), turn('ask', 'question', min),
      ended('stopped', 'stopped_by_owner'), ended('crashed', 'harness_failed'), ended('stopping', 'session_stopping'), ended('replaced', 'session_replaced'),
    )).toEqual([]);
  });

  it('drops a turn nothing has confirmed running for LIVE_LIMIT, like the orbitstudio recreation left Working after its session stopped', () => {
    const recreation = turn('orbit', 'working', 17 * min, { context: 'Recreation: x.com/orbitstudio/status/2000000000000000004' }, { startedAt: NOW - 22 * min });
    expect(inFlight(recreation)).toEqual([]);
    expect(inFlight({ ...recreation, [CANVAS]: { ...recreation[CANVAS]!, liveAt: NOW - 2 * min } })).toEqual(['orbit']);
  });

  it(`drops a message ${CANVAS_NAME} never picked up once LIVE_LIMIT has passed, and keeps one still on its way`, () => {
    const sent = (chat: string, ago: number) => turn(chat, 'ready', ago + min, { read: true, comments: [{ author: 'You', text: 'Warmer, please.', createdAt: NOW - ago }] });
    expect(inFlight(sent('fresh', min), sent('lost', LIVE_LIMIT + min))).toEqual(['fresh']);
  });

  it(`keeps a message ${CANVAS_NAME} queued in flight past LIVE_LIMIT, since ${CANVAS_NAME} confirmed it has it`, () => {
    const queued = turn('queued', 'ready', LIVE_LIMIT + 2 * min, { read: true, comments: [{ author: 'You', text: 'Warmer, please.', createdAt: NOW - LIVE_LIMIT - min, requestId: 'r1', queued: true }] });
    expect(inFlight(queued)).toEqual(['queued']);
  });
});

describe('withLeaving', () => {
  const at = (threads: FlightThread[]) => flightGroups(caps, threads, []);
  const drawn = (groups: { key: string; out?: true; rows: { key: string; status: string; exit?: string; enter?: true }[] }[]) => groups.map((g) => [g.out ? g.key + ':out' : g.key, g.rows.map((r) => [r.key, r.status, r.exit ?? (r.enter ? 'enter' : '')].filter(Boolean).join(':'))]);

  it('shows a finished row done in place for DONE_MS, then leaving for EXIT_MS, then drops it and its empty group, and forgets it after GONE_KEPT', () => {
    const before = at([thread('a', 'cap1', 'working', 3), thread('b', 'cap1', 'working', 2), thread('c', 'cap2', 'working', 1)]);
    const first = withLeaving([], before, new Map(), 0);
    const left = withLeaving(first.groups, at([thread('b', 'cap1', 'working', 2)]), first.leaving, 1_000);
    expect(drawn(left.groups)).toEqual([['cap1', ['a:done', 'b:working']], ['cap2', ['c:done']]]);
    expect(nextLeave(left.leaving, 1_000)).toBe(1_000 + DONE_MS);
    const still = withLeaving(left.groups, at([thread('b', 'cap1', 'working', 2)]), left.leaving, 1_000 + DONE_MS - 1);
    expect(still.groups).toEqual(left.groups);
    const out = withLeaving(still.groups, at([thread('b', 'cap1', 'working', 2)]), still.leaving, 1_000 + DONE_MS);
    expect(drawn(out.groups)).toEqual([['cap1', ['a:done:out', 'b:working']], ['cap2:out', ['c:done:out']]]);
    expect(nextLeave(out.leaving, 1_000 + DONE_MS)).toBe(1_000 + DONE_MS + EXIT_MS);
    const gone = withLeaving(out.groups, at([thread('b', 'cap1', 'working', 2)]), out.leaving, 1_000 + DONE_MS + EXIT_MS);
    expect(drawn(gone.groups)).toEqual([['cap1', ['b:working']]]);
    expect(nextLeave(gone.leaving, 1_000 + DONE_MS + EXIT_MS)).toBeNull();
    expect(withLeaving(gone.groups, at([thread('b', 'cap1', 'working', 2)]), gone.leaving, 1_000 + DONE_MS + EXIT_MS + GONE_KEPT).leaving.size).toBe(0);
  });

  it('brings a row back as it was when it starts again before it leaves', () => {
    const first = withLeaving([], at([thread('a', 'cap1', 'working', 3)]), new Map(), 0);
    const left = withLeaving(first.groups, [], first.leaving, 10);
    const back = withLeaving(left.groups, at([{ ...thread('a', 'cap1', 'waiting', 4), queued: true }]), left.leaving, 20);
    expect(back.groups[0]!.rows).toEqual([{ key: 'a', title: 'a', status: 'waiting', summary: '', since: 4, wait: 'Queued to start' }]);
    expect(back.leaving.size).toBe(0);
  });

  it('reverses a row that comes back while it leaves, and brings one that had gone back in, marked enter for EXIT_MS', () => {
    const first = withLeaving([], at([thread('a', 'cap1', 'working', 3)]), new Map(), 0);
    const left = withLeaving(first.groups, [], first.leaving, 10);
    const out = withLeaving(left.groups, [], left.leaving, 10 + DONE_MS + 1);
    expect(drawn(out.groups)).toEqual([['cap1:out', ['a:done:out']]]);
    expect(drawn(withLeaving(out.groups, at([thread('a', 'cap1', 'working', 3)]), out.leaving, 10 + DONE_MS + 100).groups)).toEqual([['cap1', ['a:working']]]);
    const gone = withLeaving(out.groups, [], out.leaving, 10 + DONE_MS + EXIT_MS);
    expect(gone.groups).toEqual([]);
    expect(nextLeave(gone.leaving, 10 + DONE_MS + EXIT_MS)).toBeNull();
    expect(withLeaving(gone.groups, [], gone.leaving, 10 + DONE_MS + EXIT_MS + GONE_KEPT).leaving.size).toBe(0);
    const back = withLeaving(gone.groups, at([thread('a', 'cap1', 'working', 3)]), gone.leaving, 10_000);
    expect(drawn(back.groups)).toEqual([['cap1', ['a:working:enter']]]);
    expect(nextLeave(back.leaving, 10_000)).toBe(10_000 + EXIT_MS);
    const settled = withLeaving(back.groups, at([thread('a', 'cap1', 'working', 3)]), back.leaving, 10_000 + EXIT_MS);
    expect(drawn(settled.groups)).toEqual([['cap1', ['a:working']]]);
    expect(settled.leaving.size).toBe(0);
  });

  it('brings a new row in the same way, but not the rows the panel opens with', () => {
    const first = withLeaving([], at([thread('a', 'cap1', 'working', 3)]), new Map(), 0);
    expect(drawn(first.groups)).toEqual([['cap1', ['a:working']]]);
    const more = withLeaving(first.groups, at([thread('a', 'cap1', 'working', 3), { ...thread('b', 'cap2', 'waiting', 2), queued: true }]), first.leaving, 50);
    expect(drawn(more.groups)).toEqual([['cap1', ['a:working']], ['cap2', ['b:waiting:enter']]]);
  });

  it('takes a task you marked done out the same way while it is still listed, keeps it hidden until Capy drops it, and brings it back on undo', () => {
    const task = (state: string): FlightIssue => ({ id: 'i1', code: 'LUM-1', title: 'Task', state, at: 1 });
    const mine = (state: string) => flightGroups(caps, [thread('t', 'cap1', 'working', 1)], [], 0, [task(state)]);
    const open = withLeaving([], mine('In progress'), new Map(), 0);
    const done = withLeaving(open.groups, mine('Done'), open.leaving, 100);
    expect(drawn(done.groups)).toEqual([['issues', ['i1:done']], ['cap1', ['t:working']]]);
    const out = withLeaving(done.groups, mine('Done'), done.leaving, 100 + DONE_MS);
    expect(drawn(out.groups)).toEqual([['issues:out', ['i1:done:out']], ['cap1', ['t:working']]]);
    const hidden = withLeaving(out.groups, mine('Done'), out.leaving, 100 + DONE_MS + EXIT_MS + 5_000);
    expect(drawn(hidden.groups)).toEqual([['cap1', ['t:working']]]);
    const undone = withLeaving(hidden.groups, mine('In progress'), hidden.leaving, 100 + DONE_MS + EXIT_MS + 6_000);
    expect(drawn(undone.groups)).toEqual([['issues', ['i1:open:enter']], ['cap1', ['t:working']]]);
    const dropped = withLeaving(hidden.groups, flightGroups(caps, [thread('t', 'cap1', 'working', 1)], []), hidden.leaving, 100 + DONE_MS + EXIT_MS + GONE_KEPT);
    expect(dropped.leaving.size).toBe(0);
  });
});

describe('flightElapsed', () => {
  const min = 60_000, hour = 60 * min, day = 24 * hour;
  it('counts minutes up to an hour, at least 1m', () => {
    expect([0, 59_999, min, 12 * min + 30_000, hour - 1].map((t) => flightElapsed(0, t))).toEqual(['1m', '1m', '1m', '12m', '59m']);
  });
  it('counts hours from an hour up to a day, then days', () => {
    expect([hour, 3 * hour + 59 * min, day - 1, day, 2 * day + 23 * hour, 40 * day].map((t) => flightElapsed(0, t))).toEqual(['1h', '3h', '23h', '1d', '2d', '40d']);
  });
  it('never counts back from the future', () => {
    expect(flightElapsed(5 * min, 0)).toBe('1m');
  });
  it(`dates a thread from its last activity, a task from its last update and an ${CANVAS_NAME} chat from its running turn`, () => {
    const NOW = 10 * hour;
    const working = { key: 'ch', title: 'ch', state: 'working', at: NOW - min, archived: false, line: '', turns: [], latest: { kind: 'working', createdAt: NOW - 5 * min, [CANVAS]: { startedAt: NOW - 12 * min } } } as unknown as Chat;
    const groups = flightGroups(caps, [thread('t', 'cap1', 'waiting', NOW - 3 * hour)], [working], NOW, [{ id: 'i', code: 'LUM-1', title: 'T', state: 'In progress', at: NOW - 2 * day }]);
    expect(groups.map((g) => g.rows.map((r) => flightElapsed(r.since!, NOW)))).toEqual([['2d'], ['12m'], ['3h']]);
  });
});

describe('briefLine', () => {
  it('keeps a short brief whole, without markdown or mentions', () => {
    expect(briefLine('<@user_abc> Fix the **retry** backoff in `queue.ts`.')).toBe('Fix the retry backoff in queue.ts.');
  });

  it('takes the sentence that asks for something, without asides in parentheses', () => {
    const brief = "New feature from Mara (current Issues panel: handoffs/kepler-issues-panel.png). She's tired of asking what agents are working on.\n\nBuild a side panel she can open (Mac first; phone too if it's cheap, else say so) that lists in-flight work grouped by Captain or agent.\n- Each row: a concise task name.";
    expect(briefLine(brief)).toBe('Build a side panel she can open that lists in-flight work grouped by Captain or agent.');
  });

  it('falls back to the first sentence, and cuts a long one at a word with an ellipsis', () => {
    expect(briefLine('Mara wants the Orbit cut by Friday. The rules are in CREW.md.')).toBe('Mara wants the Orbit cut by Friday.');
    expect(briefLine('Build the in-flight panel that lists every crew thread working or waiting grouped by Captain', 40)).toBe('Build the in-flight panel that lists…');
  });
});

describe('Your tasks', () => {
  const issue = (id: string, code: string, title: string, at: number, description?: string): FlightIssue => ({ id, code, title, state: 'In progress', at, ...(description !== undefined ? { description } : {}) });
  const issues = [issue('i1', 'LUM-487', 'Older task', 1), issue('i2', 'LUM-6938', 'Design tool setup: register OAuth app, store client_id, Connect design tool', 9, '1. Register\n2. Connect'), issue('i3', 'LUM-488', 'Another', 5, '')];
  const states: IssueState[] = [['Needs you', 'open'], ['Backlog', 'open'], ['Todo', 'open'], ['In progress', 'open'], ['Waiting', 'open'], ['In review', 'open'], ['Done', 'closed'], ['Canceled', 'closed']].map(([name, type], i) => ({ id: `st${i}`, name: name!, type: type as IssueState['type'], isDefault: name === 'Todo' || name === 'Done' }));

  it('puts your In progress Capy issues first under your name, last updated first, each carrying its code, state and description', () => {
    const groups = flightGroups(caps, [thread('a', 'cap1', 'working', 5)], [], 0, issues, 'Mara Quinn');
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.key)])).toEqual([['Mara Quinn', ['i2', 'i3', 'i1']], ['Halcyon', ['a']]]);
    expect(groups[0]).toMatchObject({ key: 'issues', issues: true });
    expect(groups[0]!.rows[0]).toEqual({ key: 'i2', title: 'Design tool setup: register OAuth app, store client_id, Connect design tool', status: 'open', summary: '', since: 9, issue: { code: 'LUM-6938', state: 'In progress', description: '1. Register\n2. Connect' } });
    expect(groups[0]!.rows[2]!.issue).toEqual({ code: 'LUM-487', state: 'In progress' });
    expect(flightGroups([], [], [], 0, issues)[0]!.name).toBe('Your tasks');
  });

  it('leaves your tasks out of the in-flight count, and copies an issue as its code and title', () => {
    const groups = flightGroups(caps, [thread('a', 'cap1', 'working', 5), thread('b', 'cap1', 'waiting', 4)], [], 0, issues);
    expect(flightCount(groups)).toBe(2);
    expect(flightCopyText(groups[0]!.rows[0]!)).toBe('LUM-6938 Design tool setup: register OAuth app, store client_id, Connect design tool');
    expect(flightCopyText(groups[1]!.rows[0]!)).toBe('a');
  });

  it('gives a waiting thread its own icon, apart from a working one', () => {
    const groups = flightGroups(caps, [thread('a', 'cap1', 'working', 5), thread('b', 'cap1', 'waiting', 4)], [], 0);
    expect(groups[0]!.rows.map((r) => [r.key, rowIcon(r)])).toEqual([['a', 'progress'], ['b', 'waiting']]);
  });

  it('shows an issue that left In progress in Capy done in its place before it leaves', () => {
    const before = flightGroups([], [], [], 0, issues), after = flightGroups([], [], [], 0, issues.filter((i) => i.id !== 'i3'));
    const { groups } = withLeaving(before, after, new Map(), 100);
    expect(groups[0]!.rows.map((r) => [r.key, r.status, rowIcon(r)])).toEqual([['i2', 'open', 'progress'], ['i3', 'done', 'done'], ['i1', 'open', 'progress']]);
  });

  it('picks the status icon by the state’s name', () => {
    expect(['Todo', 'In progress', 'In review', 'Backlog', 'Needs you', 'Waiting', 'Done', 'Canceled', 'Something else'].map(issueIcon)).toEqual(['todo', 'progress', 'review', 'backlog', 'blocked', 'blocked', 'done', 'canceled', 'todo']);
  });

  it('lists your tasks that are In progress or wait on you (Needs you, Waiting), and none in any other state', () => {
    expect(states.map((s) => [s.name, listedState(s.name)])).toEqual([['Needs you', true], ['Backlog', false], ['Todo', false], ['In progress', true], ['Waiting', true], ['In review', false], ['Done', false], ['Canceled', false]]);
    expect([' In Progress ', 'NEEDS YOU', 'waiting'].map(listedState)).toEqual([true, true, true]);
    expect(['Needs your review', 'In progress soon', ''].map(listedState)).toEqual([false, false, false]);
  });

  it('shows a task that waits on you open with its blocked icon', () => {
    const waiting = [{ ...issues[0]!, state: 'Waiting' }, { ...issues[1]!, state: 'Needs you' }, issues[2]!];
    const rows = flightGroups([], [], [], 0, waiting, 'Mara Quinn')[0]!.rows;
    expect(rows.map((r) => [r.key, r.status, r.issue!.state, rowIcon(r)])).toEqual([['i2', 'open', 'Needs you', 'blocked'], ['i3', 'open', 'In progress', 'progress'], ['i1', 'open', 'Waiting', 'blocked']]);
  });
});

describe('A Captain’s crew work, as the Captain’s own', () => {
  const work = (id: string, captainId: string, state: string, at: number, threads: string[] = []): CrewIssue => ({ id, code: id.toUpperCase(), title: `${id} title`, state, at, captainId, threads });

  it('lists the issues assigned to a Captain or its crew under the Captain, beside the crew threads they don’t cover, working first then newest', () => {
    const crew = [work('is1', 'cap1', 'In review', 8, ['t_rev']), work('is2', 'cap1', 'In progress', 3), work('is3', 'cap2', 'Waiting', 6, ['t_b'])];
    const groups = flightGroups(caps, [thread('t_rev', 'cap1', 'waiting', 9), thread('t_work', 'cap1', 'working', 1), thread('t_idle', 'cap1', 'waiting', 5), thread('t_b', 'cap2', 'working', 4)], [], 0, [], null, crew);
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.key)])).toEqual([['Halcyon', ['t_work', 'is1', 't_idle', 'is2']], ['Bramble', ['is3']]]);
    expect(groups[0]!.rows[1]).toEqual({ key: 'is1', title: 'is1 title', status: 'waiting', wait: 'Waiting', summary: '', since: 8, issue: { code: 'IS1', state: 'In review' } });
    expect(groups[0]!.rows.map((r) => rowIcon(r))).toEqual(['progress', 'review', 'waiting', 'progress']);
    expect(groups.every((g) => g.captain && !g.issues)).toBe(true);
  });

  it('shows a Captain with no live crew thread through its active issues alone, and counts them in flight', () => {
    const groups = flightGroups(caps, [], [], 0, [], null, [{ ...work('is1', 'cap3', 'In review', 2), prOpen: true }]);
    expect(groups.map((g) => [g.name, g.rows.map((r) => [r.key, r.status, rowIcon(r)])])).toEqual([['Quiet', [['is1', 'open', 'review']]]]);
    expect(flightCount(groups)).toBe(1);
  });

  it('keeps an issue that is also yours under your name only, and leaves out Todo, Backlog and closed ones', () => {
    const yours: FlightIssue = { id: 'is1', code: 'IS1', title: 'Mine too', state: 'In progress', at: 4 };
    const crew = [work('is1', 'cap1', 'In progress', 4, ['t_a']), work('is2', 'cap1', 'Todo', 5), work('is3', 'cap1', 'Backlog', 5), work('is4', 'cap1', 'Done', 5)];
    const groups = flightGroups(caps, [thread('t_a', 'cap1', 'working', 3)], [], 0, [yours], 'Mara', crew);
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.key)])).toEqual([['Mara', ['is1']], ['Halcyon', ['t_a']]]);
  });

  it('lets a crew’s issues through In progress, In review, Needs you and Waiting', () => {
    expect(['In progress', 'In review', 'Needs you', 'Waiting', 'Todo', 'Backlog', 'Done', 'Canceled'].map(crewListed)).toEqual([true, true, true, true, false, false, false, false]);
  });

  it('checks off a crew issue that leaves, and drops a Captain’s group once its work is all gone', () => {
    const before = flightGroups(caps, [], [], 0, [], null, [work('is1', 'cap1', 'In progress', 2)]);
    const { groups } = withLeaving(before, [], new Map(), 100);
    expect(groups[0]!.rows.map((r) => [r.key, r.status, rowIcon(r)])).toEqual([['is1', 'done', 'done']]);
    expect(withLeaving(before, [], withLeaving(before, [], new Map(), 100).leaving, 100 + DONE_MS + EXIT_MS).groups).toEqual([]);
  });
});

describe('A Captain’s crew work, only while it’s active', () => {
  const NOW = 10 * CREW_IDLE, HOUR = 3_600_000;
  const work = (id: string, state: string, ago: number, threads: string[] = [], prOpen?: boolean): CrewIssue => ({ id, code: id.toUpperCase(), title: id, state, at: NOW - ago, captainId: 'cap1', threads, ...(prOpen !== undefined ? { prOpen } : {}) });
  const shown = (crew: CrewIssue[], threads: FlightThread[] = [], issues: FlightIssue[] = []) => flightGroups(caps, threads, [], NOW, issues, 'Mara', crew).flatMap((g) => g.rows.map((r) => r.key));

  it('lists an In progress issue, and an In review one only while it has an open pull request', () => {
    expect(shown([work('prog', 'In progress', HOUR), work('pr', 'In review', HOUR, [], true), work('merged', 'In review', HOUR, [], false), work('unread', 'In review', HOUR)])).toEqual(['prog', 'pr']);
  });

  it('drops a Waiting or Needs you crew issue nobody is working on', () => {
    expect(shown([work('wait', 'Waiting', HOUR, ['t_a']), work('needs', 'Needs you', HOUR)])).toEqual([]);
  });

  it('keeps any listed issue while a crew thread on it is working or queued, however old, the working one first', () => {
    expect(shown([work('wait', 'Waiting', 30 * 24 * HOUR, ['t_a']), work('needs', 'Needs you', HOUR, ['t_b'])], [thread('t_a', 'cap1', 'working', NOW), thread('t_b', 'cap1', 'waiting', NOW)])).toEqual(['wait', 'needs']);
  });

  it('drops an active issue idle more than 3 days with no live crew thread', () => {
    expect(shown([work('fresh', 'In progress', CREW_IDLE), work('stale', 'In progress', CREW_IDLE + 1), work('stalePr', 'In review', 4 * 24 * HOUR, [], true)])).toEqual(['fresh']);
  });

  it('still drops Done and Canceled issues, even with a live thread', () => {
    expect(shown([work('done', 'Done', HOUR, ['t_a']), work('gone', 'Canceled', HOUR, ['t_a'])], [thread('t_a', 'cap1', 'working', NOW)])).toEqual(['t_a']);
  });

  it('leaves your own Needs you and Waiting issues as they were, however old', () => {
    const mine = (id: string, state: string): FlightIssue => ({ id, code: id, title: id, state, at: 0 });
    expect(shown([], [], [mine('m1', 'Needs you'), mine('m2', 'Waiting')])).toEqual(['m1', 'm2']);
  });

  it('says whether an issue is active', () => {
    const live = new Set(['t_a']);
    expect([crewActive(work('a', 'Waiting', HOUR, ['t_a']), live, NOW), crewActive(work('b', 'Waiting', HOUR), live, NOW), crewActive(work('c', 'in progress ', HOUR), live, NOW)]).toEqual([true, false, true]);
  });
});

describe('Recreation threads under a Captain’s issues', () => {
  const NOW = Date.parse('2026-11-16T21:35:00Z'), MIN = 60_000;
  const cap_rec = captain('cap_rec', 'Recreations');
  const sub = (id: string, code: string, title: string, parent: string, threads: string[], ago: number, state = 'In progress'): CrewIssue => ({ id, code, title, state, at: NOW - ago, captainId: 'cap_rec', threads, parent });
  const orb700: CrewIssue = { id: 'orb700', code: 'ORB-700', title: 'Recreate seven references as brand primitives', state: 'In progress', at: NOW - 300 * MIN, captainId: 'cap_rec', threads: [] };
  const orb720: CrewIssue = { id: 'orb720', code: 'ORB-720', title: 'Primitive builds, round 2', state: 'In progress', at: NOW - 120 * MIN, captainId: 'cap_rec', threads: [] };
  const recreations = [
    sub('orb701', 'ORB-701', 'Heat-melt type', 'orb700', ['th_r01'], 180 * MIN),
    sub('orb703', 'ORB-703', 'Vertical streak wordmark loop', 'orb700', ['th_r03'], 53 * MIN),
    sub('orb725', 'ORB-725', 'Card carousel fling variant', 'orb720', ['th_r16'], 1 * MIN),
    sub('orb728', 'ORB-728', 'Flower mesh rebuild', 'orb720', ['th_r19'], 120 * MIN),
  ];
  const live = [thread('th_r03', 'cap_rec', 'working', NOW - MIN), thread('th_r16', 'cap_rec', 'working', NOW - MIN)];
  const rows = (crew: CrewIssue[], threads: FlightThread[] = live) => flightGroups([cap_rec], threads, [], NOW, [], 'Mara', crew).map((g) => [g.name, g.rows.map((r) => [r.issue?.code ?? r.key, r.status])]);

  it('shows each recreation as its own row under its Captain with its status, working first, and not the umbrella issues above them', () => {
    expect(rows([orb700, orb720, ...recreations])).toEqual([['Recreations', [['ORB-725', 'working'], ['ORB-703', 'working'], ['ORB-728', 'open'], ['ORB-701', 'open']]]]);
  });

  it('lists a recreation thread working on a Backlog issue as a thread row, as it would a crew thread', () => {
    const blade = thread('th_r15', 'cap_rec', 'working', NOW - MIN);
    expect(rows([orb720, ...recreations.slice(2)], [blade])).toEqual([['Recreations', [['th_r15', 'working'], ['ORB-725', 'open'], ['ORB-728', 'open']]]]);
  });

  it('keeps an umbrella issue once none of its sub-issues is listed', () => {
    expect(rows([orb700, orb720, ...recreations.slice(2)], [])).toEqual([['Recreations', [['ORB-725', 'open'], ['ORB-728', 'open'], ['ORB-700', 'open']]]]);
  });

  it('says Working on the card of an issue whose thread works, and keeps the issue’s own icon', () => {
    const row = flightGroups([cap_rec], live, [], NOW, [], null, recreations)[0]!.rows[0]!;
    expect([row.status, rowIcon(row), row.issue]).toEqual(['working', 'progress', { code: 'ORB-725', state: 'In progress' }]);
  });
});

describe('rows you cleared', () => {
  const hides = (...h: FlightHide[]) => new Map(h.map((x) => [x.row, x]));
  const keys = (groups: ReturnType<typeof flightGroups>) => groups.map((g) => [g.name, g.rows.map((r) => r.key)]);

  it('keeps a crew thread out until it moves on: another status brings it back, its own activity while it works or is queued doesn’t, new activity after resting does', () => {
    const at = (t: FlightThread, h: Map<string, FlightHide>) => keys(flightGroups(caps, [t, thread('b', 'cap1', 'working', 2)], [], 0, [], null, [], h));
    const hid = hides({ row: 'a', at: 5, status: 'waiting' });
    expect(at(thread('a', 'cap1', 'waiting', 5), hid)).toEqual([['Halcyon', ['b']]]);
    expect(at({ ...thread('a', 'cap1', 'waiting', 6), queued: true }, hid)).toEqual([['Halcyon', ['b']]]);
    expect(at(thread('a', 'cap1', 'working', 6), hides({ row: 'a', at: 5, status: 'working' }))).toEqual([['Halcyon', ['b']]]);
    expect(at(thread('a', 'cap1', 'waiting', 6), hid)).toEqual([['Halcyon', ['b', 'a']]]);
    expect(at(thread('a', 'cap1', 'working', 5), hid)).toEqual([['Halcyon', ['a', 'b']]]);
    expect(at(thread('a', 'cap1', 'waiting', 5), hides())).toEqual([['Halcyon', ['b', 'a']]]);
  });

  it('leaves the whole Captain out when its only thread is hidden', () => {
    expect(flightGroups(caps, [thread('a', 'cap2', 'waiting', 5)], [], 0, [], null, [], hides({ row: 'a', at: 5, status: 'waiting' }))).toEqual([]);
  });

  it(`keeps an ${CANVAS_NAME} chat out until its turn moves on`, () => {
    const c = chat('ch1', 'working', 2);
    expect(keys(flightGroups([], [], [c, chat('ch2', 'working', 1)], 10, [], null, [], hides({ row: 'ch1', at: 2, status: 'working' })))).toEqual([[CANVAS_NAME, ['ch2']]]);
    expect(keys(flightGroups([], [], [chat('ch1', 'working', 3)], 10, [], null, [], hides({ row: 'ch1', at: 2, status: 'working' })))).toEqual([[CANVAS_NAME, ['ch1']]]);
  });

  it('keeps your cleared task out until its updatedAt or its state moves on, and never touches its state', () => {
    const mine: FlightIssue = { id: 'i1', code: 'LUM-1', title: 'Design tool', state: 'In progress', at: 5 };
    const rows = (i: FlightIssue, h: Map<string, FlightHide>) => keys(flightGroups([], [], [], 0, [i, { ...mine, id: 'i2', code: 'LUM-2', at: 1 }], 'Mara', [], h));
    const hid = hides({ row: 'i1', at: 5, status: 'In progress' });
    expect(rows(mine, hid)).toEqual([['Mara', ['i2']]]);
    expect(rows({ ...mine, at: 6 }, hid)).toEqual([['Mara', ['i1', 'i2']]]);
    expect(rows({ ...mine, state: 'Waiting' }, hid)).toEqual([['Mara', ['i1', 'i2']]]);
    expect(rows(mine, hides())).toEqual([['Mara', ['i1', 'i2']]]);
  });

  it('keeps a Captain’s cleared issue out until it moves on, still covering its threads, and drops the Captain with nothing left', () => {
    const social: CrewIssue = { id: 'is2', code: 'ORB-412', title: 'Social loop', state: 'In progress', at: 5, captainId: 'cap1', threads: ['t1'] };
    const rows = (i: CrewIssue, h: Map<string, FlightHide>) => keys(flightGroups(caps, [thread('t1', 'cap1', 'working', 9)], [], 10, [], null, [i], h));
    const hid = hides({ row: 'is2', at: 5, status: 'In progress' });
    expect(rows(social, hid)).toEqual([]);
    expect(rows({ ...social, at: 7 }, hid)).toEqual([['Halcyon', ['is2']]]);
    expect(rows({ ...social, state: 'In review', prOpen: true }, hid)).toEqual([['Halcyon', ['is2']]]);
    expect(rows(social, hides())).toEqual([['Halcyon', ['is2']]]);
  });

  it('says whether a hide still holds', () => {
    const h = hides({ row: 'a', at: 5, status: 'waiting' });
    expect([hiddenRow(h, 'a', 4, 'waiting'), hiddenRow(h, 'a', 5, 'waiting'), hiddenRow(h, 'a', 6, 'waiting'), hiddenRow(h, 'a', 5, 'working'), hiddenRow(h, 'b', 5, 'waiting')]).toEqual([true, true, false, false, false]);
    expect([hiddenRow(h, 'a', undefined, 'waiting'), hiddenRow(h, 'a', undefined, 'working')]).toEqual([true, false]);
  });
});

describe('Crew threads resting on their own wake', () => {
  const NOW = Date.parse('2026-11-17T22:20:00Z'), MIN = 60_000, HOUR = 60 * MIN;
  const film = { ...thread('th_film', 'cap1', 'waiting', NOW - 2 * MIN, 'Rendering launch film C from the Orbit frames'), title: 'Launch film C: Orbit frames', reason: 'Waiting for the debug render to finish' };
  const rows = (threads: FlightThread[], crew: CrewIssue[] = [], now = NOW) => flightGroups(caps, threads, [], now, [], null, crew).map((g) => [g.name, g.rows.map((r) => [r.key, r.status, r.wait ?? ''])]);

  it('lists a thread parked on a background render (a film re-render), labelled with its wait, after the working rows', () => {
    expect(rows([film, thread('t_work', 'cap1', 'working', NOW - 30 * MIN), thread('t_new', 'cap1', 'waiting', NOW - MIN)])).toEqual([['Halcyon', [['t_work', 'working', ''], ['t_new', 'waiting', 'Waiting'], ['th_film', 'waiting', 'Waiting for the debug render to finish']]]]);
    const row = flightGroups(caps, [film], [], NOW)[0]!.rows[0]!;
    expect([rowIcon(row), FLIGHT_STATUS[row.status], flightCount([{ key: 'cap1', name: 'Halcyon', rows: [row] }])]).toEqual(['waiting', 'Waiting', 1]);
  });

  it('says Queued to start for a thread queued to start, whatever its reason', () => {
    expect(rows([{ ...thread('t_q', 'cap1', 'waiting', NOW - 3 * 24 * HOUR), queued: true }])).toEqual([['Halcyon', [['t_q', 'waiting', 'Queued to start']]]]);
  });

  it('drops a thread parked on a timer days out once WAIT_SHOWN has passed since it parked, and brings it back when it wakes', () => {
    const timer = { ...thread('t_timer', 'cap1', 'waiting', NOW - WAIT_SHOWN), reason: 'Waiting until 11-20 09:00 ET to read the experiment' };
    expect(rows([timer])).toEqual([['Halcyon', [['t_timer', 'waiting', 'Waiting until 11-20 09:00 ET to read the experiment']]]]);
    expect(rows([timer], [], NOW + 1)).toEqual([]);
    expect(rows([{ ...timer, status: 'working', at: NOW + 3 * 24 * HOUR }], [], NOW + 3 * 24 * HOUR)).toEqual([['Halcyon', [['t_timer', 'working', '']]]]);
    expect([threadShown(timer, NOW), threadShown(timer, NOW + 1), threadShown({ ...timer, queued: true }, NOW + 1), threadShown({ ...timer, status: 'working' }, NOW + 1)]).toEqual([true, false, true, true]);
  });

  it('shows an issue whose only thread waits as waiting, with its thread’s reason, and as working once any of its threads works', () => {
    const issue: CrewIssue = { id: 'is1', code: 'FLM-12', title: 'Film C', state: 'In progress', at: NOW - HOUR, captainId: 'cap1', threads: ['th_film'] };
    expect(rows([film], [issue])).toEqual([['Halcyon', [['is1', 'waiting', 'Waiting for the debug render to finish']]]]);
    expect(rows([film, thread('t2', 'cap1', 'working', NOW)], [{ ...issue, threads: ['th_film', 't2'] }])).toEqual([['Halcyon', [['is1', 'working', '']]]]);
    expect(rows([{ ...film, at: NOW - WAIT_SHOWN - 1 }], [{ ...issue, state: 'In review' }])).toEqual([]);
  });
});

describe('waitReason', () => {
  const at = (m: number) => new Date(Date.parse('2026-11-17T22:00:00Z') + m * 60_000).toISOString();
  const brief = { source: 'user', text: 'Re-render film C.', createdAt: at(0) };
  const step = (m: number) => ({ source: 'tool', tool: 'execute', text: '', createdAt: at(m) });
  const wait = (m: number, text: string) => ({ source: 'tool', tool: 'wait', text, createdAt: at(m) });

  it('takes the description of the wait a thread rests on, as Capy lists it, without its full stop', () => {
    const rows = [brief, step(1), wait(18, 'Waiting for the debug render to finish.'), { source: 'tool', tool: 'end_turn', text: 'Render running under the wait.', createdAt: at(18.1) }];
    expect([waitCall(rows), waitReason(rows, 3)]).toEqual(['Waiting for the debug render to finish', 'Waiting for the debug render to finish']);
    expect(waitReason([...rows].reverse())).toBe('Waiting for the debug render to finish');
  });

  it('ignores a wait an earlier wake already finished, or one before a newer message to the thread', () => {
    expect(waitCall([brief, wait(1, 'Waiting for rollout 18 deploy'), step(30), { source: 'assistant', text: 'Rollout 18 is done.', createdAt: at(31) }])).toBeNull();
    expect(waitCall([wait(1, 'Waiting for the debug render to finish'), { source: 'user', text: 'Status check', createdAt: at(2) }, step(3)])).toBeNull();
  });

  it('falls back to its running subagents, then CI or a review its last words name, then plain Waiting', () => {
    const said = (text: string, tool?: string) => [brief, step(1), tool ? { source: 'tool', tool, text, createdAt: at(2) } : { source: 'assistant', text, createdAt: at(2) }];
    expect([waitReason(said('Splitting the work.'), 1), waitReason(said('Splitting the work.'), 4)]).toEqual(['Waiting on a subagent', 'Waiting on 4 subagents']);
    expect(waitReason(said('PR #12 is up, waiting for CI.'))).toBe('Waiting on CI');
    expect(waitReason(said('Pushed the fix; waiting on the checks.', 'end_turn'))).toBe('Waiting on CI');
    expect(waitReason(said('PR #12 is waiting for review.'))).toBe('Waiting on review');
    expect([waitReason(said('Done for now.')), waitReason([])]).toEqual(['Waiting', 'Waiting']);
  });
});


describe('In flight follows what Capy says, not the state an agent last wrote', () => {
  const NOW = 10 * CREW_IDLE, HOUR = 3_600_000;
  const work = (id: string, state: string, threads: string[] = [], truth: Partial<CrewIssue> = {}): CrewIssue => ({ id, code: id.toUpperCase(), title: id, state, at: NOW - HOUR, captainId: 'cap1', threads, ...truth });
  const task = (id: string, state: string, truth: Partial<FlightIssue> = {}): FlightIssue => ({ id, code: id.toUpperCase(), title: id, state, at: 0, ...truth });
  const keys = (crew: CrewIssue[], threads: FlightThread[] = [], issues: FlightIssue[] = []) => flightGroups(caps, threads, [], NOW, issues, 'Mara', crew).flatMap((g) => g.rows.map((r) => r.key));

  it('reads one state for an issue’s pull requests: open while any is open or a draft, else merged, else closed', () => {
    expect([[], [{ state: 'merged' }, { state: 'open' }], [{ state: 'draft' }], [{ state: 'merged' }, { state: 'closed' }], [{ state: 'closed' }], [{ state: 'something new' }]].map(prState)).toEqual([undefined, 'open', 'open', 'merged', 'closed', 'open']);
  });

  it('drops an In review issue whose pull request merged, though its stored open-PR flag never caught up, and the thread resting on it', () => {
    const stale = work('merged', 'In review', ['t_wait'], { prOpen: true, pr: 'merged' });
    expect(keys([stale], [thread('t_wait', 'cap1', 'waiting', NOW - HOUR)])).toEqual([]);
    expect(keys([{ ...stale, pr: undefined }], [thread('t_wait', 'cap1', 'waiting', NOW - HOUR)])).toEqual(['merged']);
  });

  it('keeps a landed issue while a thread on it is still working or queued', () => {
    expect(keys([work('merged', 'In progress', ['t_a'], { pr: 'merged' })], [thread('t_a', 'cap1', 'working', NOW)])).toEqual(['merged']);
    expect(keys([work('merged', 'In progress', ['t_q'], { pr: 'closed' })], [{ ...thread('t_q', 'cap1', 'waiting', NOW), queued: true }])).toEqual(['merged']);
  });

  it('drops an In progress issue once every thread on it is at rest with its report delivered, and keeps it until Capy has said so', () => {
    expect(keys([work('delivered', 'In progress', ['t_idle'], { rest: true })])).toEqual([]);
    expect(keys([work('unread', 'In progress', ['t_idle'])])).toEqual(['unread']);
  });

  it('drops an issue whose threads are all archived, even one assigned to the Captain too', () => {
    expect(keys([work('gone', 'In progress', [], { ended: true, rest: true })])).toEqual([]);
  });

  it('keeps an issue whose pull request is still open after its thread delivered, as In review', () => {
    expect(keys([work('review', 'In review', ['t_idle'], { pr: 'open', rest: true })])).toEqual(['review']);
  });

  it('drops an issue an agent moved back to Waiting after the Captain closed it, once its pull request merged, under a Captain or under your name', () => {
    expect(keys([work('raced', 'Waiting', ['t_wait'], { pr: 'merged' })], [thread('t_wait', 'cap1', 'waiting', NOW - HOUR)])).toEqual([]);
    expect(keys([], [], [task('mine', 'Waiting', { pr: 'merged' }), task('kept', 'Waiting')])).toEqual(['kept']);
  });

  it('keeps your tasks until their pull requests land or their threads are archived, and a Needs you task whatever Capy says', () => {
    expect([task('a', 'In progress'), task('b', 'In progress', { pr: 'open' }), task('c', 'In progress', { pr: 'closed' }), task('d', 'Waiting', { ended: true }), task('e', 'In progress', { rest: true }), task('f', 'Needs you', { pr: 'merged', ended: true })].map(taskActive)).toEqual([true, true, false, false, true, true]);
  });

  it('says whether a crew issue is active from its pull requests and threads, busy before landed before live', () => {
    const live = new Set(['t_wait', 't_work']), busy = new Set(['t_work']);
    expect([
      crewActive(work('a', 'In progress', ['t_work'], { pr: 'merged' }), live, NOW, busy),
      crewActive(work('b', 'In progress', ['t_wait'], { pr: 'merged' }), live, NOW, busy),
      crewActive(work('c', 'In progress', ['t_wait'], { pr: 'merged' }), live, NOW),
      crewActive(work('d', 'Waiting', ['t_wait']), live, NOW, busy),
      crewActive(work('e', 'In progress', [], { rest: true }), live, NOW, busy),
      crewActive(work('f', 'In progress', []), live, NOW, busy),
    ]).toEqual([true, false, true, true, false, true]);
  });
});

