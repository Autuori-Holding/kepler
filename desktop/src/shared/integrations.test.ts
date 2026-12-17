import { describe, expect, it } from 'vitest';
import { ConvexError } from 'convex/values';
import { integrationCode, integrationError, mediaRetryAt, MEDIA_PENDING_FOR, MEDIA_REFUSED_FOR, pendingCopy, aiTaskDraft, aiTextDraft, clearPending, findPeople, textTaskDraft, getPending, isNewInThread, mentionable, mentionRuns, sentVia, setPending, taskDraft, threadBaseline, threadScrollY, withPending, within, chatTaskDraft, type ExternalEvent, type PendingEdit } from './integrations';

describe('Slack attribution footer', () => {
  it('moves the app attribution out of the message without dropping the preceding emoji', () => {
    expect(sentVia("We're ready 🔥 *Sent using* @ChatGPT")).toEqual({ text: "We're ready 🔥", via: 'ChatGPT' });
    expect(sentVia('A normal message')).toEqual({ text: 'A normal message' });
  });
});
import { emojiChar, emojify, searchEmoji } from './emoji';
import { CANVAS_NAME } from './canvasAgent';


const ev = (id: string, start: number, extra: Partial<ExternalEvent> = {}): ExternalEvent => ({
  _id: id, title: id, start, end: start + 60, allDay: false, day: '2026-10-14', endDay: '2026-10-14', color: '#000000', account: 'a', calendarName: 'c', editable: true, ...extra,
});
const edits = (entries: [string, Omit<PendingEdit, 'seq'>][]) => new Map(entries.map(([id, e], seq) => [id, { ...e, seq }]));

describe('pending Google event edits', () => {
  it('patches, hides and adds events over the server list, keeping start order', () => {
    const server = [ev('a', 10), ev('b', 20), ev('c', 30)];
    const out = withPending(server, edits([
      ['a', { patch: { start: 40, end: 100, title: 'moved' } }],
      ['b', { gone: true }],
      ['tmp:1', { add: ev('tmp:1', 5) }],
    ]));
    expect(out.map((e) => [e._id, e.start, e.title])).toEqual([['tmp:1', 5, 'tmp:1'], ['c', 30, 'c'], ['a', 40, 'moved']]);
    expect(withPending(server, new Map())).toBe(server);
  });

  it('drops a placeholder once the server has the real event, and shows an undone delete until the server does', () => {
    expect(withPending([ev('real', 10)], edits([['tmp:1', { add: ev('tmp:1', 10), realId: 'real' }]])).map((e) => e._id)).toEqual(['real']);
    expect(withPending([], edits([['x', { add: ev('x', 10) }]])).map((e) => e._id)).toEqual(['x']);
    expect(withPending([ev('x', 10)], edits([['x', { add: ev('x', 99) }]])).map((e) => e.start)).toEqual([10]);
  });

  it('clears only the edit it was given, so an older write landing late keeps the newer one', () => {
    const first = setPending('e', { patch: { start: 1 } });
    const second = setPending('e', { patch: { start: 2 } });
    clearPending('e', first);
    expect(getPending().get('e')?.patch).toEqual({ start: 2 });
    clearPending('e', second, { realId: 'r' });
    expect(getPending().get('e')).toMatchObject({ patch: { start: 2 }, realId: 'r' });
    clearPending('e');
    expect(getPending().has('e')).toBe(false);
  });
});

describe('mentionable', () => {
  const msg = (ts: string, author: string, user?: string, mine?: boolean) => ({ ts, author, text: '', files: 0, user, mine });
  it('puts the conversation’s people first, guests from outside the workspace included', () => {
    const thread = [msg('1', 'Ana', 'UANA'), msg('2', 'Leo Quinter', 'ULEO'), msg('3', 'Mara', 'UMARA', true), msg('4', 'Claude')];
    const people = [{ id: 'UANA', name: 'Ana' }, { id: 'UBEN', name: 'Ben' }];
    expect(mentionable(thread, people).map((p) => p.id)).toEqual(['ULEO', 'UANA', 'UBEN']);
  });
  it('is the workspace list when no thread has loaded', () => {
    expect(mentionable(null, [{ id: 'UBEN', name: 'Ben' }])).toEqual([{ id: 'UBEN', name: 'Ben' }]);
  });
});

describe('mentionRuns', () => {
  const marked = (text: string, names: string[], loose?: boolean) =>
    mentionRuns(text, names, loose).map((r) => (r.mention ? `[${r.text}]` : r.text)).join('');
  it('marks known multi-word names and Slack handles', () => {
    expect(marked('@Mara Quinn let me know, cc @Theo.', ['Mara Quinn'])).toBe('[@Mara Quinn] let me know, cc [@Theo].');
    expect(marked('thanks (@Iris Vale)!', ['Iris Vale'])).toBe('thanks ([@Iris Vale])!');
  });
  it('leaves emails and, for Asana, unknown handles alone', () => {
    expect(marked('mail mara@example.com', [])).toBe('mail mara@example.com');
    expect(marked('handle is @lumen_ai_ ok, @Iris Vale', ['Iris Vale'], false)).toBe('handle is @lumen_ai_ ok, [@Iris Vale]');
  });
});

describe('thread news', () => {
  const item = { externalId: 'C1:1700000000.000100' };
  it('counts messages after the last seen one, never your own', () => {
    expect(threadBaseline(item)).toBe('1700000000.000100');
    expect(threadBaseline({ ...item, threadSeen: '1700000500.000000' })).toBe('1700000500.000000');
    const m = (ts: string, mine?: boolean) => ({ ts, author: 'a', text: '', files: 0, mine });
    expect(isNewInThread(m('1700000001.000000'), '1700000000.000100')).toBe(true);
    expect(isNewInThread(m('1700000001.000000', true), '1700000000.000100')).toBe(false);
    expect(isNewInThread(m('1700000000.000100'), '1700000000.000100')).toBe(false);
  });
});

describe('Phone thread scroll', () => {
  const view = 800, inset = 118;
  it('keeps a short thread at the header inset, so its replies are not parked under the navigation bar', () => {
    expect(threadScrollY(420, view, inset)).toBe(-inset);
    expect(threadScrollY(view - inset, view, inset)).toBe(-inset);
  });
  it('scrolls a long thread to its end, still clear of the header', () => {
    expect(threadScrollY(2400, view, inset)).toBe(1600);
    expect(threadScrollY(view - inset + 1, view, inset)).toBe(-inset + 1);
  });
  it('does not scroll past the top when the header height is not known yet', () => {
    expect(threadScrollY(200, view, 0)).toBe(0);
    expect(threadScrollY(2000, view, 0)).toBe(1200);
  });
});

describe('emoji', () => {
  it('maps Slack names, skin tones and shortcodes', () => {
    expect(emojiChar('+1')).toBe('👍');
    expect(emojiChar('thumbsup::skin-tone-3')).toBe('👍🏼');
    expect(emojiChar('partyparrot')).toBeUndefined();
    expect(emojify(':thread: emails :tada: :partyparrot:')).toBe('🧵 emails 🎉 :partyparrot:');
    expect(searchEmoji('thu')[0]).toMatchObject({ name: '+1', char: '👍' });
    expect(searchEmoji('fire')[0]).toMatchObject({ name: 'fire', char: '🔥' });
    expect(searchEmoji('parrot', { partyparrot: 'https://e/p.gif' }).at(-1)).toEqual({ name: 'partyparrot', image: 'https://e/p.gif' });
    expect(searchEmoji('firecrawl', { firecrawl: 'https://e/f.png', 'capy-firecrawl': 'https://e/c.png' }).slice(0, 2).map((e) => e.name)).toEqual(['firecrawl', 'capy-firecrawl']);
    expect(searchEmoji('fire', { firecrawl: 'https://e/f.png' }, 12).some((e) => e.name === 'firecrawl')).toBe(true);
  });
});

describe('taskDraft', () => {
  const item = { title: 'Mention', body: '@Mara can you review the launch copy?\nIt is in the doc.', author: 'Theo', context: '#team-marketing', url: 'https://x/p1', provider: 'slack' as const };
  it('titles a task from the first line without leading mentions, keeping the message as notes', () => {
    expect(taskDraft(item)).toEqual({ title: 'can you review the launch copy?', notes: '@Mara can you review the launch copy?\nIt is in the doc.\n\n— Theo in #team-marketing', link: 'https://x/p1' });
    expect(taskDraft(item, { text: 'ship it', author: 'Max', url: 'https://x/p2' })).toMatchObject({ title: 'ship it', link: 'https://x/p2' });
    expect(taskDraft({ ...item, provider: 'asana', title: 'Gov & Legal Index' }).title).toBe('Gov & Legal Index');
  });
  it('uses the model draft signed with who asked, and the plain draft when there is none', async () => {
    const it2 = { ...item, _id: 'i1' };
    const ai = { draftTask: async () => ({ title: 'Review launch copy', notes: 'Copy is in the doc.', due: '2026-10-16' }) };
    expect(await aiTaskDraft(ai, it2)).toEqual({ title: 'Review launch copy', notes: 'Copy is in the doc.\n\n— Theo in #team-marketing', link: 'https://x/p1', due: '2026-10-16' });
    expect(await aiTaskDraft({ draftTask: async () => null }, it2)).toEqual(taskDraft(it2));
    expect(await aiTaskDraft({ draftTask: () => Promise.reject(new Error('down')) }, it2, { ts: '1', text: 'ship it', author: 'Max', url: 'https://x/p2' })).toMatchObject({ title: 'ship it' });
    expect(await aiTaskDraft({ draftTask: async () => ({ title: 'Review copy', notes: '', aiDraft: 'claude' as const }) }, it2)).toMatchObject({ title: 'Review copy', aiDraft: 'claude' });
    expect(await aiTaskDraft({ draftTask: async () => ({ title: 'Plan launch', notes: '', subtasks: ['Write brief', 'Book shoot'] }) }, it2)).toMatchObject({ subtasks: ['Write brief', 'Book shoot'] });
  });
});

describe('textTaskDraft', () => {
  it('titles a task from the first line of the selection, keeping the whole text as notes when there is more', () => {
    expect(textTaskDraft('  Call the printer  ')).toEqual({ title: 'Call the printer', notes: '', link: '' });
    expect(textTaskDraft('\nCall   the printer\nabout the proofs')).toEqual({ title: 'Call the printer', notes: 'Call   the printer\nabout the proofs', link: '' });
    const long = textTaskDraft(`${'word '.repeat(30)}end`);
    expect(long.title.length).toBeLessThanOrEqual(88);
    expect(long.title.endsWith('word…')).toBe(true);
    expect(long.notes).toBe(`${'word '.repeat(30)}end`);
  });
  it('uses the model draft with its Claude mark, and the plain draft with no model, no connection or an error', async () => {
    const text = 'Call the printer about proofs by Friday';
    const ai = { draftFromText: async () => ({ title: 'Confirm proofs with printer', notes: 'Before Friday.', due: '2026-10-16', aiDraft: 'claude' as const }) };
    expect(await aiTextDraft(ai, text, 'Launch')).toEqual({ title: 'Confirm proofs with printer', notes: 'Before Friday.', link: '', due: '2026-10-16', aiDraft: 'claude' });
    expect(await aiTextDraft({ draftFromText: async () => ({ title: 'Confirm proofs', notes: '' }) }, text, 'Launch')).toEqual({ title: 'Confirm proofs', notes: '', link: '' });
    expect(await aiTextDraft({ draftFromText: async () => null }, text, 'Launch')).toEqual(textTaskDraft(text));
    expect(await aiTextDraft({ draftFromText: () => Promise.reject(new Error('down')) }, text, 'Launch')).toEqual(textTaskDraft(text));
    expect(await aiTextDraft(null, text, 'Launch')).toEqual(textTaskDraft(text));
  });
});

describe('findPeople', () => {
  it('ranks names that start with the search, then a word that does, then the rest containing it', () => {
    const people = [{ name: 'Aayan Agarwal' }, { name: 'Mark Rhodes' }, { name: 'Rosa' }, { name: 'alexis.barker' }, { name: 'Ben' }];
    expect(findPeople(people, 'r').map((p) => p.name)).toEqual(['Rosa', 'Mark Rhodes', 'Aayan Agarwal', 'alexis.barker']);
    expect(findPeople(people, 'bar').map((p) => p.name)).toEqual(['alexis.barker']);
    expect(findPeople(people, '')).toHaveLength(5);
  });
});

describe('within', () => {
  it('passes a send through, and fails one that never answers with an error you can read', async () => {
    await expect(within(Promise.resolve('sent'), 50)).resolves.toBe('sent');
    await expect(within(new Promise(() => undefined), 10)).rejects.toThrow('Couldn’t reach Kepler’s server');
  });
});

describe('chatTaskDraft', () => {
  const chat = { title: 'Halcyon', url: 'https://capy.ai/thread/jam_1' };
  it('links the task to the chat and signs it with who said the message', async () => {
    const ai = { draftFromText: async () => ({ title: 'Install build 73', notes: 'Open Agents after.' }) };
    expect(await chatTaskDraft(ai, { text: 'Install beta 73 and open Agents', author: 'Halcyon' }, chat)).toEqual({ title: 'Install build 73', notes: 'Open Agents after.\n\n— Halcyon in Halcyon', link: chat.url });
  });
  it('falls back to the message itself when no model answers', async () => {
    expect(await chatTaskDraft(null, { text: 'Merge #167', author: 'You' }, chat)).toEqual({ title: 'Merge #167', notes: '— You in Halcyon', link: chat.url });
  });
});

describe(`${CANVAS_NAME} refusals with a code`, () => {
  it('reads the message and the code from a coded ConvexError, and plain ones as before', () => {
    const e = new ConvexError({ code: 'lumen_chat_not_found', message: `${CANVAS_NAME}: This canvas chat does not exist.` });
    expect(integrationError(e)).toBe(`${CANVAS_NAME}: This canvas chat does not exist.`);
    expect(integrationCode(e)).toBe('lumen_chat_not_found');
    expect(integrationError(new ConvexError(`${CANVAS_NAME}: nope`))).toBe(`${CANVAS_NAME}: nope`);
    expect(integrationCode(new ConvexError(`${CANVAS_NAME}: nope`))).toBeUndefined();
    expect(integrationCode(new Error('x'))).toBeUndefined();
  });
});

describe(`${CANVAS_NAME} media retries`, () => {
  const sec = 1000, min = 60_000, day = 86_400_000, first = 100 * day, made = first - 60 * sec;
  const next = (tries: number, pending: boolean, at = first, createdAt = made) => mediaRetryAt({ first, at, tries, pending }, createdAt);
  it('asks for a pending review copy again within seconds, then less often the longer it waits', () => {
    expect(next(1, true)).toBe(first + sec);
    expect(next(2, true, first + sec)).toBe(first + 3 * sec);
    expect(next(10, true, first + 29 * sec)).toBe(first + 31 * sec);
    expect(next(16, true, first + 30 * sec)).toBe(first + 35 * sec);
    expect(next(30, true, first + 2 * min)).toBe(first + 2 * min + 15 * sec);
    expect(next(45, true, first + 6 * min)).toBe(first + 7 * min);
  });
  it('gives up on a pending copy once it has been pending for twenty minutes', () => {
    expect(next(20, true, first + MEDIA_PENDING_FOR - min)).toBe(first + MEDIA_PENDING_FOR);
    expect(next(21, true, first + MEDIA_PENDING_FOR)).toBeNull();
  });
  it('backs off other refusals 2, 4, 8 and 16 minutes, giving up after thirty', () => {
    expect(next(1, false)).toBe(first + 2 * min);
    expect(next(2, false, first + 2 * min)).toBe(first + 6 * min);
    expect(next(3, false, first + 6 * min)).toBe(first + 14 * min);
    expect(next(4, false, first + 14 * min)).toBe(first + MEDIA_REFUSED_FOR);
    expect(next(5, false, first + MEDIA_REFUSED_FOR)).toBeNull();
  });
  it('reads a pending copy from the code or from the wording prod sends today', () => {
    expect(pendingCopy(new ConvexError({ code: 'review_copy_pending', message: `${CANVAS_NAME}: x` }))).toBe(true);
    expect(pendingCopy(new ConvexError({ code: 'not_found', message: `${CANVAS_NAME}: The review copy is being prepared. Ask again in a few minutes, or open this output in ${CANVAS_NAME}.` }))).toBe(true);
    expect(pendingCopy(new ConvexError({ code: 'not_found', message: `${CANVAS_NAME}: No review copy is available. Open this output in ${CANVAS_NAME}.` }))).toBe(false);
  });
  it('never retries outputs older than 30 days', () => {
    expect(next(1, true, first, first - 31 * day)).toBeNull();
  });
});
