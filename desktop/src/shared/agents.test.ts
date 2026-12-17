import { describe, expect, it } from 'vitest';
import { agentLists, agentsBadgeCount, CLEAR_AFTER, CLEAR_CHATS_DEFAULT, finishedChats, chatEntries, chatList, chatTail, inTail, workedFor, countsUnread, draftKey, elapsed, foldFor, groupChats, readDraft, inboxUnread, inInbox, lastExchange, lastSent, needsYouCount, sentTexts, staleLine, STALE_LINE, LIVE_LIMIT, TURN_LIMIT, youFilePages } from './agents';
import { filterInbox, sentCopies, type InboxItem } from './integrations';
import { sendLine } from './outbox';
import { CANVAS, CANVAS_NAME } from './canvasAgent';

const NOW = Date.parse('2026-10-17T16:00:00Z');
const min = 60_000;

let n = 0;
function turn(chat: string, kind: InboxItem['kind'], ago: number, p: Partial<InboxItem> = {}, canvas: Partial<NonNullable<InboxItem[typeof CANVAS]>> = {}): InboxItem {
  const id = `t${++n}`;
  return {
    _id: id, provider: CANVAS, connectionId: 'c', externalId: `acct:turn:${id}`, kind, title: `${kind} ${id}`, body: '', author: CANVAS_NAME,
    context: `Canvas ${chat}`, url: `https://brain.example/canvas/#canvas/${chat}`, createdAt: NOW - ago, read: kind === 'working', archived: false,
    [CANVAS]: { eventId: `e${id}`, canvasId: chat, chatId: 'main', turnId: id, outputs: [], ...canvas },
    ...p,
  };
}
const slack = (id: string, p: Partial<InboxItem> = {}): InboxItem => ({ _id: id, provider: 'slack', connectionId: 's', externalId: id, kind: 'mention', title: id, body: '', author: 'Ana', context: '#web', url: '', createdAt: NOW, read: false, archived: false, ...p });
const ask = { itemId: 'q1', questions: [{ id: 'palette', question: 'Which palette?', options: [{ label: 'Ember' }, { label: 'Dusk' }] }] };

describe('groupChats', () => {
  it('names each chat on a canvas with several, oldest first, and says Working on a first turn', () => {
    const chats = groupChats([turn('p', 'ready', 30 * min), turn('p', 'working', 5 * min, {}, { chatId: 'second' }), turn('q', 'ready', min)], NOW);
    expect(chats.map((c) => c.title).sort()).toEqual(['Canvas p › Chat 1', 'Canvas p › Chat 2', 'Canvas q']);
    expect(chats.map((c) => [c.canvas, c.chatNo]).sort()).toEqual([['Canvas p', 1], ['Canvas p', 2], ['Canvas q', undefined]]);
    expect(chats.find((c) => c.ref.chatId === 'second')?.line).toBe('Working…');
  });
  it('groups turns by canvas and chat, oldest first, and takes title and task from the turns', () => {
    const a1 = turn('hero', 'ready', 60 * min), a2 = turn('hero', 'ready', 5 * min, { taskId: 'task1' }), b = turn('og', 'ready', 10 * min);
    const other = turn('hero', 'ready', 1 * min, {}, { chatId: 'second' });
    const chats = groupChats([a2, b, a1, other], NOW);
    expect(chats).toHaveLength(3);
    const hero = chats.find((c) => c.key === `${CANVAS}:hero:main`)!;
    expect(hero.turns.map((t) => t._id)).toEqual([a1._id, a2._id]);
    expect(hero).toMatchObject({ title: 'Canvas hero › Chat 1', taskId: 'task1', agent: CANVAS, latest: a2 });
  });

  it('ignores rows from other providers', () => {
    expect(groupChats([slack('s1'), turn('x', 'ready', 0)], NOW)).toHaveLength(1);
  });
});

describe('chat state', () => {
  const state = (...turns: InboxItem[]) => groupChats(turns, NOW)[0]!;
  it('is Working while the newest turn started under 30 minutes ago, and Stale after', () => {
    expect(state(turn('a', 'working', 5 * min)).state).toBe('working');
    expect(state(turn('a', 'working', TURN_LIMIT + min)).state).toBe('stale');
  });
  it(`is Stale at once when ${CANVAS_NAME}’s session ended under the turn, with the reason as its line`, () => {
    const c = state(turn('a', 'working', 5 * min, {}, { endedAt: NOW - min, endReason: 'stopped_by_owner' }));
    expect(c).toMatchObject({ state: 'stale', line: `Stopped when its ${CANVAS_NAME} session ended` });
    expect(staleLine(c)).toBe(`Stopped when its ${CANVAS_NAME} session ended`);
    expect(staleLine(state(turn('a', 'working', TURN_LIMIT + min)))).toBe(STALE_LINE);
  });
  it(`is Stale once neither an ${CANVAS_NAME} event nor a session check has confirmed the turn for LIVE_LIMIT`, () => {
    expect(state(turn('a', 'working', LIVE_LIMIT - min)).state).toBe('working');
    const quiet = state(turn('a', 'working', LIVE_LIMIT + min));
    expect(quiet).toMatchObject({ state: 'stale', line: 'Working…' });
    expect(staleLine(quiet)).toBe(STALE_LINE);
    expect(state(turn('a', 'working', 3 * LIVE_LIMIT, {}, { liveAt: NOW - LIVE_LIMIT + min })).state).toBe('working');
    expect(state(turn('a', 'working', 3 * LIVE_LIMIT, {}, { liveAt: NOW - LIVE_LIMIT - min })).state).toBe('stale');
    expect(state(turn('a', 'working', TURN_LIMIT + min, {}, { liveAt: NOW })).state).toBe('stale');
  });
  it('is Stale, not Sending, when the turn you messaged mid-run ended or went unconfirmed', () => {
    const mid = { comments: [{ author: 'You', text: 'Keep the flame mark big.', createdAt: NOW - 2 * min }] };
    expect(state(turn('a', 'working', 5 * min, mid)).state).toBe('sending');
    expect(state(turn('a', 'working', 5 * min, mid, { endedAt: NOW - min, endReason: 'stopped_by_owner' })).state).toBe('stale');
    expect(state(turn('a', 'working', LIVE_LIMIT + min, mid)).state).toBe('stale');
  });
  it('needs you for an unanswered question, with its question as the row line', () => {
    const c = state(turn('a', 'question', min, { body: 'Which palette should I lock in?' }, { question: ask }));
    expect(c).toMatchObject({ state: 'needs', need: 'question', line: 'Which palette should I lock in?' });
  });
  it('needs you for a failure until it is opened, then it is Ready', () => {
    expect(state(turn('a', 'failed', min)).state).toBe('needs');
    expect(state(turn('a', 'failed', min)).need).toBe('failed');
    expect(state(turn('a', 'failed', min, { read: true })).state).toBe('ready');
  });
  it('is Ready with a dot until opened', () => {
    expect(state(turn('a', 'ready', min))).toMatchObject({ state: 'ready', unread: true });
    expect(state(turn('a', 'ready', min, { read: true }))).toMatchObject({ state: 'ready', unread: false });
  });
  it('is Sending after you answer or message, until the next turn arrives', () => {
    const answered = state(turn('a', 'question', 10 * min, {}, { question: ask, answeredAt: NOW - min, answers: { palette: ['Ember'] } }));
    expect(answered).toMatchObject({ state: 'sending', sentAt: NOW - min, line: 'Ember', at: NOW - min });
    const sent = state(turn('a', 'ready', 10 * min, { comments: [{ author: 'You', text: 'Warmer, and keep the flame mark big.', createdAt: NOW - 2 * min }] }));
    expect(sent).toMatchObject({ state: 'sending', line: 'Warmer, and keep the flame mark big.' });
    const picked = state(turn('a', 'ready', 10 * min, { comments: [{ author: 'You', text: 'Warmer', createdAt: NOW - 9 * min }] }), turn('a', 'working', min));
    expect(picked.state).toBe('working');
    expect(picked.line).toBe('Working…');
  });
});

describe('chatList', () => {
  it('is one list by recency with what needs you pinned on top, and leaves archived chats out', () => {
    const items = [
      turn('old-question', 'question', 60 * min, {}, { question: ask }),
      turn('new-ready', 'ready', min),
      turn('mid-working', 'working', 10 * min),
      turn('failed', 'failed', 30 * min),
      turn('archived', 'ready', 0, { archived: true }),
    ];
    const list = chatList(items, NOW);
    expect(list.map((c) => c.ref.canvasId)).toEqual(['failed', 'old-question', 'new-ready', 'mid-working']);
    expect(needsYouCount(list)).toBe(2);
    expect(agentsBadgeCount(list)).toBe(3);
    expect(agentsBadgeCount(chatList([turn('seen', 'ready', min, { read: true }), turn('busy', 'working', min)], NOW))).toBe(0);
  });
  it('puts a reply you have not seen above newer chats you have', () => {
    const list = chatList([turn('seen', 'ready', min, { read: true }), turn('new', 'ready', 30 * min), turn('busy', 'working', 2 * min)], NOW);
    expect(list.map((c) => c.ref.canvasId)).toEqual(['new', 'seen', 'busy']);
    expect(list.find((c) => c.ref.canvasId === 'busy')?.line).toBe('Working…');
  });
  it('brings an archived chat back when a new turn arrives', () => {
    const list = chatList([turn('a', 'ready', 20 * min, { archived: true }), turn('a', 'working', min)], NOW);
    expect(list).toHaveLength(1);
  });
});

describe('pins and clearing', () => {
  const day = 24 * 60 * min;
  it('puts pinned chats first, even above what needs you', () => {
    const list = chatList([turn('ask', 'question', min, {}, { question: ask }), turn('pin', 'ready', 60 * min, { read: true, pinnedAt: NOW - day })], NOW);
    expect(list.map((c) => c.ref.canvasId)).toEqual(['pin', 'ask']);
  });
  it('keeps a finished chat you read for the default week, and clears it after', () => {
    const read = turn('week', 'ready', 4 * 24 * 60 * min, { read: true });
    expect(CLEAR_CHATS_DEFAULT).toBe('1w');
    expect(agentLists([read], NOW, CLEAR_AFTER[CLEAR_CHATS_DEFAULT]).chats).toHaveLength(1);
    expect(agentLists([read], NOW, CLEAR_AFTER[CLEAR_CHATS_DEFAULT]).archived).toHaveLength(0);
    const older = turn('week', 'ready', 8 * 24 * 60 * min, { read: true });
    expect(agentLists([older], NOW, CLEAR_AFTER[CLEAR_CHATS_DEFAULT]).archived).toHaveLength(1);
  });
  it('clears finished chats you have read once they go quiet, newest first in Archived', () => {
    const items = [
      turn('old', 'ready', 4 * day, { read: true }),
      turn('older', 'ready', 5 * day, { read: true }),
      turn('unread', 'ready', 4 * day),
      turn('pinned', 'ready', 4 * day, { read: true, pinnedAt: NOW - 4 * day }),
      turn('asks', 'question', 4 * day, {}, { question: ask }),
      turn('fresh', 'ready', day, { read: true }),
      turn('gone', 'ready', min, { read: true, archived: true }),
    ];
    const { chats, archived } = agentLists(items, NOW, CLEAR_AFTER['3d']);
    expect(chats.map((c) => c.ref.canvasId)).toEqual(['pinned', 'asks', 'unread', 'fresh']);
    expect(archived.map((c) => c.ref.canvasId)).toEqual(['gone', 'old', 'older']);
    expect(agentLists(items, NOW, CLEAR_AFTER.never).archived.map((c) => c.ref.canvasId)).toEqual(['gone']);
  });
  it('keeps a chat you brought back for a full window', () => {
    const { chats } = agentLists([turn('kept', 'ready', 10 * day, { read: true, keptAt: NOW - day })], NOW, CLEAR_AFTER['3d']);
    expect(chats).toHaveLength(1);
  });
  it('sweeps only finished, unpinned chats', () => {
    const list = chatList([turn('done', 'ready', min), turn('busy', 'working', min), turn('pin', 'ready', min, { pinnedAt: NOW })], NOW);
    expect(finishedChats(list).map((c) => c.ref.canvasId)).toEqual(['done']);
  });
  it('lists pinned Inbox items first', () => {
    expect(filterInbox([slack('a'), slack('b', { pinnedAt: NOW }), slack('c')], 'all').map((i) => i._id)).toEqual(['b', 'a', 'c']);
  });
});

describe('the chat screen', () => {
  const chat = groupChats([
    turn('a', 'ready', 50 * min, { body: 'Three directions.', comments: [{ author: 'You', text: 'Warmer', createdAt: NOW - 45 * min }] }),
    turn('a', 'ready', 40 * min, { body: 'Warmer cut.', comments: [{ author: 'You', text: 'Bigger flame', createdAt: NOW - 30 * min }] }),
    turn('a', 'question', 20 * min, {}, { question: ask }),
  ], NOW)[0]!;
  it('interleaves your messages after the turn they replied to', () => {
    expect(chatEntries(chat).map((e) => e.kind)).toEqual(['agent', 'you', 'agent', 'you', 'agent']);
  });
  it('shows your last message and everything after it, folding the rest', () => {
    const { earlier, shown } = lastExchange(chatEntries(chat));
    expect(earlier).toBe(1);
    expect(shown.slice(-2).map((e) => (e.kind === 'you' ? e.text : e.turn.kind))).toEqual(['Bigger flame', 'question']);
  });
  it('keeps a short chat fully open, folding only what is older than the recent thread', () => {
    const solo = groupChats([turn('b', 'ready', 9 * min), turn('b', 'ready', min)], NOW)[0]!;
    expect(lastExchange(chatEntries(solo))).toMatchObject({ earlier: 0 });
    const long = groupChats([1, 2, 3, 4, 5, 6].map((m) => turn('c', 'ready', (10 - m) * min)), NOW)[0]!;
    expect(lastExchange(chatEntries(long))).toMatchObject({ earlier: 2 });
    expect(lastExchange([])).toEqual({ earlier: 0, shown: [] });
  });
  it('holds the fold where you were reading while a new exchange arrives', () => {
    const t1 = turn('f', 'ready', 50 * min, { body: 'Three directions.', comments: [{ author: 'You', text: 'Warmer', createdAt: NOW - 45 * min }] });
    const t2 = turn('f', 'ready', 40 * min, { body: 'Warmer cut.', comments: [{ author: 'You', text: 'Bigger flame', createdAt: NOW - 30 * min }] });
    const t3 = turn('f', 'ready', 20 * min, { body: 'Bigger flame done.' });
    const before = chatEntries(groupChats([t1, t2, t3], NOW)[0]!);
    const reading = lastExchange(before).shown[0]!.key;
    const t4 = turn('f', 'ready', 5 * min, { body: 'Blue it is.', comments: [{ author: 'You', text: 'Now in blue', createdAt: NOW - 10 * min }] });
    const t5 = turn('f', 'ready', 2 * min, { body: 'Done.' });
    const after = chatEntries(groupChats([t1, t2, { ...t3, comments: [{ author: 'You', text: 'Now in blue', createdAt: NOW - 10 * min }] }, t4, t5], NOW)[0]!);
    expect(lastExchange(after).shown.map((e) => e.key)).not.toContain(reading);
    const held = lastExchange(after, reading);
    expect(held.shown[0]!.key).toBe(reading);
    expect(held.earlier).toBe(after.findIndex((e) => e.key === reading));
    expect(held.shown.at(-1)!.key).toBe(after.at(-1)!.key);
    expect(lastExchange(after, 'gone')).toEqual(lastExchange(after));
  });
  it('reopens a chat you left on a message that has since folded away unfolded down to it, and leaves the rest folded as usual', () => {
    const entries = chatEntries(chat);
    const folded = entries[0]!.key, showing = lastExchange(entries).shown[0]!.key;
    expect(foldFor({ end: false, key: folded, offset: -40 }, entries)).toBe(folded);
    expect(lastExchange(entries, foldFor({ end: false, key: folded, offset: -40 }, entries)).shown[0]!.key).toBe(folded);
    expect(foldFor({ end: false, key: showing, offset: 0 }, entries)).toBeNull();
    expect(foldFor({ end: true }, entries)).toBeNull();
    expect(foldFor({ end: false, key: 'gone', offset: 0 }, entries)).toBeNull();
  });
  it('ends a working chat on Working, even after your message to that turn', () => {
    const w = groupChats([turn('w', 'ready', 20 * min), turn('w', 'working', 2 * min, { comments: [{ author: 'You', text: 'also bigger', createdAt: NOW - min }] } as never)], NOW)[0]!;
    expect(chatTail(w, NOW)).toMatchObject({ kind: 'working' });
    expect(chatEntries(w).filter((e) => !inTail(w, e)).map((e) => (e.kind === 'you' ? e.text : e.turn.kind))).toEqual(['ready', 'also bigger']);
    const done = groupChats([turn('d', 'ready', min)], NOW)[0]!;
    expect(chatTail(done, NOW)).toBeNull();
  });
  it('times a working turn from its start and keeps its line at Working… after a mid-turn message', () => {
    const w = groupChats([turn('m', 'working', 2 * min, { title: 'Rendering the intro', body: 'Rendering the intro' }, { startedAt: NOW - 9 * min })], NOW)[0]!;
    expect(chatTail(w, NOW)).toEqual({ kind: 'working', since: NOW - 9 * min });
    expect(w.line).toBe('Working…');
    expect(groupChats([turn('n', 'working', 2 * min)], NOW)[0]!.line).toBe('Working…');
  });
  it('drops a working turn that a restarted run replaced, keeping your messages to it', () => {
    const r = groupChats([turn('r', 'ready', 30 * min), turn('r', 'working', 20 * min, { comments: [{ author: 'You', text: 'try glass', createdAt: NOW - 19 * min }] } as never), turn('r', 'working', min)], NOW)[0]!;
    expect(chatEntries(r).filter((e) => !inTail(r, e)).map((e) => (e.kind === 'you' ? e.text : e.turn.kind))).toEqual(['ready', 'try glass']);
    expect(chatTail(r, NOW)).toMatchObject({ kind: 'working' });
  });
  describe(`your files from ${CANVAS_NAME}’s user events`, () => {
    const pic = (c: string, kind: 'image' | 'video' | 'audio' = 'image') => ({ eventId: `u${c}`, fileId: c.repeat(64), kind, name: `${c}.${kind === 'video' ? 'mp4' : 'png'}` });
    const you = (text: string, ago: number) => ({ comments: [{ author: 'You', text, createdAt: NOW - ago }] });
    const shape = (entries: ReturnType<typeof chatEntries>) => entries.map((e) => (e.kind === 'you' ? `you:${e.text}:${e.files?.list.map((f) => f.fileId[0]).join('') ?? ''}` : e.turn.kind));
    it('puts them on the message you sent with files, so nothing shows twice', () => {
      const c = groupChats([
        turn('f', 'ready', 30 * min, you('Warmer', 28 * min)),
        turn('f', 'ready', 25 * min, you('Match this\n\n📎 2 attachments', 20 * min), { attachments: [] }),
        turn('f', 'ready', 10 * min, {}, { attachments: [pic('a'), pic('b', 'video')] }),
      ], NOW)[0]!;
      expect(shape(chatEntries(c))).toEqual(['ready', 'you:Warmer:', 'ready', 'you:Match this\n\n📎 2 attachments:ab', 'ready']);
      const files = chatEntries(c).find((e) => e.kind === 'you' && e.files);
      expect(files?.kind === 'you' && files.files!.item._id).toBe(c.turns[2]!._id);
    });
    it(`matches a new chat’s brief, and gives files you sent from ${CANVAS_NAME} itself their own message`, () => {
      const brief = turn('g', 'ready', 40 * min, { ...you('Make a logo\n\n📎 1 attachment', 41 * min) }, { start: { requestId: 'r', reconciledAt: NOW - 39 * min } });
      const c = groupChats([
        brief,
        turn('g', 'ready', 35 * min, {}, { attachments: [pic('a')] }),
        turn('g', 'ready', 20 * min, you('Plain reply', 18 * min)),
        turn('g', 'ready', 5 * min, {}, { attachments: [pic('c')], startedAt: NOW - 9 * min }),
      ], NOW)[0]!;
      const entries = chatEntries(c);
      expect(shape(entries)).toEqual(['you:Make a logo\n\n📎 1 attachment:a', 'ready', 'ready', 'you:Plain reply:', 'you::c', 'ready']);
      expect(entries[4]).toMatchObject({ at: NOW - 9 * min });
    });
    it(`never reaches past ${CANVAS_NAME}’s last turn for a message, and waits for a message still being drawn`, () => {
      const c = groupChats([
        turn('h', 'ready', 30 * min, you('Old one\n\n📎 1 attachment', 29 * min)),
        turn('h', 'ready', 25 * min),
        turn('h', 'working', min, {}, { attachments: [pic('d')] }),
      ], NOW)[0]!;
      expect(shape(chatEntries(c))).toEqual(['ready', 'you:Old one\n\n📎 1 attachment:', 'ready', 'you::d', 'working']);
      expect(shape(chatEntries(c, true))).toEqual(['ready', 'you:Old one\n\n📎 1 attachment:', 'ready', 'working']);
    });
    it('opens ready pictures and videos in the lightbox, skipping audio and files still preparing', () => {
      const list = [pic('a'), pic('b', 'video'), pic('c', 'audio'), pic('d')];
      const media = [{ url: 'https://s/a.gif', expiresAt: 1 }, { url: 'https://s/b.mp4', expiresAt: 1, posterUrl: 'https://s/b.jpg' }, { url: 'https://s/c.mp3', expiresAt: 1 }, 'preparing' as const];
      expect(youFilePages(list, media)).toEqual({ pages: [{ url: 'https://s/a.gif' }, { url: 'https://s/b.jpg', video: 'https://s/b.mp4' }], at: [0, 1, -1, -1] });
    });
  });

  describe(`messages ${CANVAS_NAME} queued behind a running turn`, () => {
    const pic = { eventId: 'uq', fileId: 'q'.repeat(64), kind: 'image' as const, name: 'ref.png' };
    const said = (text: string, ago: number, extra: object = {}) => ({ author: 'You', text, createdAt: NOW - ago, ...extra });
    const shape = (entries: ReturnType<typeof chatEntries>) => entries.map((e) => (e.kind === 'you' ? `you:${e.text}${e.queued ? ':queued' : ''}${e.files ? ':files' : ''}` : e.turn.kind));

    it('shows each as your message, last and marked queued, with its files', () => {
      const c = groupChats([
        turn('qq', 'ready', 30 * min),
        turn('qq', 'working', min, { comments: [said('Bigger logo', 3 * min, { requestId: 'r1', queued: true, files: [pic] }), said('And a vertical cut', 2 * min, { requestId: 'r2', queued: true })] }, { startedAt: NOW - 10 * min }),
      ], NOW)[0]!;
      const entries = chatEntries(c, false, NOW);
      expect(shape(entries)).toEqual(['ready', 'working', 'you:Bigger logo:queued:files', 'you:And a vertical cut:queued']);
      expect(c).toMatchObject({ state: 'sending', queued: 2 });
      const files = entries.find((e) => e.kind === 'you' && e.files);
      expect(files?.kind === 'you' && files.files).toEqual({ item: c.turns[1], list: [pic] });
      expect(entries.filter((e) => !inTail(c, e)).map((e) => e.key)).toHaveLength(3);
    });

    it('stops being queued once a turn starts it, and shows above that turn, never twice', () => {
      const c = groupChats([
        turn('qr', 'ready', 30 * min, { comments: [said('Bigger logo', 29 * min, { requestId: 'r1', ranTurn: 'tb' }), said('And a vertical cut', 28 * min, { requestId: 'r2', queued: true })] }, { turnId: 'ta' }),
        turn('qr', 'working', min, {}, { turnId: 'tb', startedAt: NOW - 20 * min }),
      ], NOW)[0]!;
      expect(shape(chatEntries(c, false, NOW))).toEqual(['ready', 'you:Bigger logo', 'working', 'you:And a vertical cut:queued']);
      expect(c.queued).toBe(1);
      const later = groupChats([...c.turns.slice(0, 1).map((t) => ({ ...t, comments: t.comments!.map((m) => (m.requestId === 'r2' ? { ...m, queued: undefined, ranTurn: 'tc' } : m)) })), { ...c.turns[1]!, kind: 'ready' as const }, turn('qr', 'working', 0, {}, { turnId: 'tc' })], NOW)[0]!;
      expect(shape(chatEntries(later, false, NOW))).toEqual(['ready', 'you:Bigger logo', 'ready', 'you:And a vertical cut', 'working']);
      expect(later.queued).toBeUndefined();
    });

    it(`never says ${CANVAS_NAME} hasn’t picked it up or that it couldn’t confirm the send, since ${CANVAS_NAME} confirmed it has the message`, () => {
      const queued = groupChats([turn('qs', 'ready', 10 * min, { comments: [said('Bigger logo', 6 * min, { requestId: 'r1', queued: true })] })], NOW)[0]!;
      expect(queued.state).toBe('sending');
      expect(chatTail(queued, NOW)).toEqual({ kind: 'sending' });
      expect(sentCopies(sentTexts(queued), 'Bigger logo')).toBe(1);
      expect(sendLine({ state: 'queued' }, 0)).toBe('Queued');
      const unconfirmed = groupChats([turn('qt', 'ready', 10 * min, { comments: [said('Bigger logo', 6 * min, { requestId: 'r1' })] })], NOW)[0]!;
      expect(chatTail(unconfirmed, NOW)).toEqual({ kind: 'unpicked' });
    });

    it('reads as sent, not queued forever, once it has waited longer than a turn can run', () => {
      const c = groupChats([turn('qu', 'ready', TURN_LIMIT + 10 * min, { comments: [said('Bigger logo', TURN_LIMIT + min, { queued: true })] })], NOW)[0]!;
      expect(shape(chatEntries(c, false, NOW))).toEqual(['ready', 'you:Bigger logo']);
      expect(c.queued).toBeUndefined();
    });

    it('leaves chats without queued messages as they were', () => {
      const c = groupChats([turn('qv', 'ready', 10 * min, { comments: [said('Plain reply', 9 * min)] }), turn('qv', 'working', min)], NOW)[0]!;
      expect(shape(chatEntries(c, false, NOW))).toEqual(['ready', 'you:Plain reply', 'working']);
      expect(c.queued).toBeUndefined();
    });
  });
  it('resends your newest message on Try again', () => {
    expect(lastSent(chat)).toBe('Bigger flame');
  });
  it('says how long a finished turn worked', () => {
    expect(workedFor(turn('x', 'ready', 0, {}, { startedAt: NOW - 430_000 }))).toBe('Worked for 7m 10s');
    expect(workedFor(turn('x', 'ready', 0, {}, { startedAt: NOW - 42_000 }))).toBe('Worked for 42s');
    expect(workedFor(turn('x', 'failed', 0, {}, { startedAt: NOW - 3_840_000 }))).toBe('Worked for 1h 4m');
    expect(workedFor(turn('x', 'ready', 0))).toBeNull();
  });
  it('formats elapsed time as m:ss', () => {
    expect(elapsed(NOW - 102_000, NOW)).toBe('1:42');
    expect(elapsed(NOW - 3_909_000, NOW)).toBe('1:05:09');
  });
});

describe('the Inbox rule', () => {
  it(`keeps ${CANVAS_NAME} only while a turn needs you`, () => {
    expect(inInbox(turn('a', 'working', 0))).toBe(false);
    expect(inInbox(turn('a', 'ready', 0))).toBe(false);
    expect(inInbox(turn('a', 'question', 0, {}, { question: ask }))).toBe(true);
    expect(inInbox(turn('a', 'question', 0, {}, { question: ask, answeredAt: NOW }))).toBe(false);
    expect(inInbox(turn('a', 'failed', 0))).toBe(true);
    expect(inInbox(turn('a', 'failed', 0, { read: true }))).toBe(false);
    expect(inInbox(slack('s', { read: true }))).toBe(true);
  });
  it('filters the Inbox list, keeping the open row in place once it stops needing you', () => {
    const ready = turn('a', 'ready', 0), q = turn('b', 'question', 0, {}, { question: ask }), failedRead = turn('c', 'failed', 0, { read: true });
    const items = [slack('s1'), ready, q, failedRead];
    expect(filterInbox(items, 'all').map((i) => i._id)).toEqual(['s1', q._id]);
    expect(filterInbox(items, 'slack').map((i) => i._id)).toEqual(['s1']);
    expect(filterInbox(items, 'all', failedRead._id).map((i) => i._id)).toEqual(['s1', q._id, failedRead._id]);
  });
  it('counts only what the Inbox shows toward unread and the badge', () => {
    const items = [slack('s1'), slack('s2', { read: true }), slack('s3', { archived: true }), turn('a', 'ready', 0), turn('b', 'question', 0, {}, { question: ask }), turn('c', 'failed', 0)];
    expect(inboxUnread(items)).toBe(3);
    expect(items.filter(countsUnread).map((i) => i.provider)).toEqual(['slack', CANVAS, CANVAS]);
  });
});

describe('drafts', () => {
  it(`keeps one draft per ${CANVAS_NAME} chat and per Inbox item, under a keychain-safe key`, () => {
    expect(draftKey({ _id: 'i1', [CANVAS]: { canvasId: 'c:1', chatId: 'ch 2' } as never })).toBe(`kepler.draft.${CANVAS}_c_1_ch_2`);
    expect(draftKey({ _id: 'k97abc' })).toBe('kepler.draft.k97abc');
  });
  it('reads a saved draft, and an empty one from nothing or junk', () => {
    expect(readDraft(JSON.stringify({ text: 'hi @Lena', picked: [{ id: 'U1', name: 'Lena' }] }))).toEqual({ text: 'hi @Lena', picked: [{ id: 'U1', name: 'Lena' }] });
    expect(readDraft(null)).toEqual({ text: '', picked: [] });
    expect(readDraft('{oops')).toEqual({ text: '', picked: [] });
  });
});
