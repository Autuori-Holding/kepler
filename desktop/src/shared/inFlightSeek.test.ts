import { describe, expect, it } from 'vitest';
import type { Captain, CaptainMessage, CaptainView } from './captains';
import { flightLink, flightMessage, flightSeek, type CrewIssue, type FlightGroup, type FlightRow } from './inFlight';
import { flightTarget, type IntegrationsSource } from './integrations';
import { CANVAS, CANVAS_NAME } from './canvasAgent';

const captain: Captain = { id: 'cap1', name: 'Halcyon', color: '#5AAB6B', avatar: { emoji: '⚙️' }, status: 'working', needsYou: false, crewNeedsYou: 0, crewCount: 2, unread: false, lastActivityAt: 0 };
const crewGroup: FlightGroup = { key: 'cap1', name: captain.name, captain, rows: [] };
const canvasGroup: FlightGroup = { key: CANVAS, name: CANVAS_NAME, agent: CANVAS, rows: [] };
const mineGroup: FlightGroup = { key: 'issues', name: 'Your tasks', issues: true, rows: [] };
const threadRow: FlightRow = { key: 'jam_thread1', title: 'Footer alignment', status: 'working', summary: '' };
const issueRow: FlightRow = { key: 'iss1', title: 'Click to latest message', status: 'working', summary: '', issue: { code: 'ORB-47', state: 'In progress' } };
const chatRow: FlightRow = { key: `${CANVAS}:board1:chat1`, title: 'Hero render', status: 'working', summary: '' };
const crew: CrewIssue[] = [{ id: 'iss1', code: 'ORB-47', title: 'Click to latest message', state: 'In progress', at: 1, captainId: 'cap1', threads: ['jam_thread2'] }];

const msg = (id: string, at: number, text: string, more: Partial<CaptainMessage> = {}): CaptainMessage => ({ id, mine: false, text, at, ...more });
const note = (id: string, at: number, senderId: string, text = 'Report') => msg(id, at, text, { from: `Thread → ${captain.name}`, sender: { name: 'Thread', color: '#000' }, senderId });

describe('flightSeek: what a row looks for', () => {
  it(`opens an ${CANVAS_NAME} chat in kepler`, () => {
    expect(flightSeek(chatRow, canvasGroup, crew)).toEqual({ kind: 'chat', chat: `${CANVAS}:board1:chat1` });
  });

  it('looks for a crew thread in its Captain’s chat, falling back to the thread in Capy', () => {
    expect(flightSeek(threadRow, crewGroup, crew)).toEqual({ kind: 'captain', captainId: 'cap1', threads: ['jam_thread1'], fallback: 'https://capy.ai/thread/jam_thread1' });
  });

  it('looks for an issue by its code and its assigned threads, falling back to its first thread, or the issue with none', () => {
    expect(flightSeek(issueRow, crewGroup, crew)).toEqual({ kind: 'captain', captainId: 'cap1', threads: ['jam_thread2'], code: 'ORB-47', fallback: 'https://capy.ai/thread/jam_thread2' });
    expect(flightSeek(issueRow, crewGroup, [])).toMatchObject({ threads: [], fallback: 'https://capy.ai/issues/ORB-47' });
  });

  it('opens your own task in Capy, since it has no Captain chat', () => {
    expect(flightSeek(issueRow, mineGroup, crew)).toEqual({ kind: 'web', url: 'https://capy.ai/issues/ORB-47' });
  });
});

describe('flightMessage: the latest message about a row', () => {
  const messages = [
    note('n1', 10, 'jam_thread1', 'Started'),
    msg('c1', 20, 'Sent ORB-47 to a new thread.'),
    note('n2', 30, 'jam_thread2', 'PR is up'),
    msg('y1', 40, 'What about ORB-47?', { mine: true }),
    note('n3', 50, 'jam_thread1', 'Footer fixed'),
    msg('c2', 60, 'ORB-470 is something else, and so is XORB-47.'),
  ];

  it('is a thread’s newest report to its Captain', () => {
    expect(flightMessage({ threads: ['jam_thread1'] }, messages)?.id).toBe('n3');
  });

  it('is the newer of an issue’s thread report and the newest message naming its code, never your own or a longer code', () => {
    expect(flightMessage({ threads: ['jam_thread2'], code: 'ORB-47' }, messages)?.id).toBe('n2');
    expect(flightMessage({ threads: ['jam_thread2'], code: 'ORB-47' }, [...messages, msg('c3', 70, 'Shipped (orb-47).')])?.id).toBe('c3');
    expect(flightMessage({ threads: [], code: 'ORB-47' }, messages)?.id).toBe('c1');
  });

  it('is null with nothing about it, and skips forms', () => {
    expect(flightMessage({ threads: ['jam_other'] }, messages)).toBeNull();
    expect(flightMessage({ threads: [], code: 'ORB-47' }, [msg('f1', 5, 'ORB-47', { form: { kind: 'reply', text: 'ORB-47' } })])).toBeNull();
  });
});

describe('flightTarget: where a click goes', () => {
  const view = (messages: CaptainMessage[]): CaptainView => ({ captain, needs: [], crew: [], messages });
  const source = (messages: CaptainMessage[]) => ({ captain: async () => view(messages) }) as unknown as IntegrationsSource;

  it('opens the Captain’s chat on the latest message about the row', async () => {
    expect(await flightTarget(source([note('n1', 1, 'jam_thread1')]), flightSeek(threadRow, crewGroup, crew))).toEqual({ chat: 'capy:cap1', message: 'n1' });
  });

  it('opens the thread in Capy when the Captain’s chat has nothing about it', async () => {
    expect(await flightTarget(source([msg('c1', 1, 'Unrelated')]), { kind: 'captain', captainId: 'cap2', threads: ['jam_thread9'], fallback: 'https://capy.ai/thread/jam_thread9' })).toEqual({ url: 'https://capy.ai/thread/jam_thread9' });
  });

  it(`opens an ${CANVAS_NAME} chat on its newest message, and your own task in Capy`, async () => {
    expect(await flightTarget(null, flightSeek(chatRow, canvasGroup, crew))).toEqual({ chat: `${CANVAS}:board1:chat1`, message: null });
    expect(await flightTarget(null, flightSeek(issueRow, mineGroup, crew))).toEqual({ url: 'https://capy.ai/issues/ORB-47' });
  });
});

describe('flightLink: what Copy link copies', () => {
  it(`is the issue’s Capy page, the thread’s Capy page, or the ${CANVAS_NAME} chat`, () => {
    expect(flightLink(issueRow)).toBe('https://capy.ai/issues/ORB-47');
    expect(flightLink(threadRow)).toBe('https://capy.ai/thread/jam_thread1');
    expect(flightLink(chatRow)).toMatch(/board=board1&chat=chat1$/);
  });
});
