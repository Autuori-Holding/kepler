import { describe, expect, it } from 'vitest';
import { askAnchor, askNow, captainLine, captainNeed, captainWord, crewHolds, relayedBy, waiting, answerPairs, answersInKepler, capyForm, captainsBadge, cleanCaptainText, liveForm, clearedBack, clipTitle, crewInFlight, crewWaitsOnYou, FACE_COLORS, faceColor, faceInitial, foldAgentRuns, needsYouLines, newerView, restingLine, restWords, runLabel, runSenders, senderFace, sortCaptains, type Captain, type CaptainMessage, type CrewThread } from './captains';
import { CANVAS_NAME } from './canvasAgent';

const cap = (id: string, extra: Partial<Captain> = {}): Captain => ({ id, name: id, color: '#000', avatar: { emoji: '⭐' }, status: 'idle', needsYou: false, crewNeedsYou: 0, crewCount: 0, unread: false, lastActivityAt: 0, ...extra });

describe('captains', () => {
  it('reads the Needs you bullets from a digest and drops their time stamps', () => {
    const md = `# Digest\n\nFri · 1 need you\n\n## Needs you\n\n- Restart your ${CANVAS_NAME} workspace: template 591 is live · Fri 09:19 UTC\n- Pick a storyboard direction\n\n## New\n\n- Something merged · Fri 16:20 UTC\n`;
    expect(needsYouLines(md)).toEqual([`Restart your ${CANVAS_NAME} workspace: template 591 is live`, 'Pick a storyboard direction']);
    expect(needsYouLines('# Digest\n\n## New\n- x')).toEqual([]);
  });

  it('puts Captains that need you first, then the most recent, and counts them for the badge', () => {
    const list = [cap('a', { lastActivityAt: 3 }), cap('b', { crewNeedsYou: 2, lastActivityAt: 1 }), cap('c', { needsYou: true, lastActivityAt: 2 })];
    expect(sortCaptains(list).map((c) => c.id)).toEqual(['c', 'b', 'a']);
    expect(captainsBadge(list)).toBe(2);
  });

  it('keeps a cleared Captain cleared while the same crew waits, and brings it back for something new', () => {
    const at = { needs: false, crew: 2 };
    expect(clearedBack(cap('a', { crewNeedsYou: 2 }), at)).toBe(false);
    expect(clearedBack(cap('a', { crewNeedsYou: 1 }), at)).toBe(false);
    expect(clearedBack(cap('a', { crewNeedsYou: 3 }), at)).toBe(true);
    expect(clearedBack(cap('a', { crewNeedsYou: 2, needsYou: true }), at)).toBe(true);
    expect(clearedBack(cap('a', { needsYou: true }), { needs: true, crew: 0 })).toBe(false);
  });

  it('says what a resting Captain waits on: you, then the crew threads still running', () => {
    const t43 = { id: 'jam_43', title: 'Phone: collapsible subtasks' }, t44 = { id: 'jam_44', title: 'Mac: tray' };
    expect(restingLine(cap('a', { status: 'waiting', needsYou: true }), [t43])).toEqual({ you: true, threads: [t43] });
    expect(restingLine(cap('a', { status: 'waiting' }), [t43, t44])).toEqual({ you: false, threads: [t43, t44] });
    expect(restingLine(cap('a', { status: 'idle', needsYou: true }), [t43])).toEqual({ you: true, threads: [] });
    expect(restingLine(cap('a', { status: 'working', needsYou: true }), [t43])).toBeNull();
    expect(restingLine(cap('a', { status: 'idle' }), [t43])).toBeNull();
    expect(restingLine(cap('a', { status: 'waiting' }), [])).toBeNull();
  });

  it('reads the resting line as one quiet sentence with the thread count apart, never a list of titles', () => {
    const line = (r: Parameters<typeof restWords>[0]) => { const w = restWords(r); return w.lead + (w.count ?? '') + w.tail; };
    const many = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `j${n}`, title: `T${n}` }));
    expect(line({ you: true, threads: [] })).toBe('Waiting on you');
    expect(restWords({ you: true, threads: [] }).count).toBeNull();
    expect(line({ you: false, threads: [{ id: 'j', title: 'Phone: collapsible subtasks and subtask icon alignment' }] })).toBe('Waiting on 1 thread: Phone: collapsible subtasks…');
    expect(line({ you: false, threads: many })).toBe('Waiting on 6 threads');
    expect(restWords({ you: false, threads: many }).count).toBe('6 threads');
    expect(line({ you: true, threads: many.slice(0, 2) })).toBe('Waiting on you and 2 threads');
    expect(line({ you: true, threads: many.slice(0, 1) })).toBe('Waiting on you and 1 thread');
  });

  it('clips a thread title to about 28 characters', () => {
    expect(clipTitle('Mac: tray')).toBe('Mac: tray');
    expect(clipTitle('Build message style C Document in Kepler chats')).toBe('Build message style C Docum…');
    expect(clipTitle('Build message style C Document in Kepler chats').length).toBe(28);
  });

  it('waits on a crew thread while it works or waits, not once it is idle or archived', () => {
    const t: CrewThread = { id: 'x', status: 'working', archived: false, needsYou: false };
    expect(crewInFlight(t)).toBe(true);
    expect(crewInFlight({ ...t, status: 'waiting' })).toBe(true);
    expect(crewInFlight({ ...t, status: 'idle' })).toBe(false);
    expect(crewInFlight({ ...t, archived: true })).toBe(false);
  });

  it('waits on a crew thread queued to start, whatever its status says', () => {
    const t: CrewThread = { id: 'x', status: 'idle', archived: false, needsYou: false, queuedAt: '2026-11-16T18:00:00Z' };
    expect(crewInFlight(t)).toBe(true);
    expect(crewInFlight({ ...t, queuedAt: null })).toBe(false);
    expect(crewInFlight({ ...t, archived: true })).toBe(false);
  });

  it('counts a crew thread only while it is at rest and has asked for you', () => {
    const asking: CrewThread = { id: 'QUI-381', status: 'waiting', archived: false, needsYou: true, mentionCount: 2 };
    const movedOn: CrewThread = { id: 'QUI-244', status: 'working', archived: false, needsYou: true, mentionCount: 0 };
    expect([asking, movedOn].filter(crewWaitsOnYou).map((t) => t.id)).toEqual(['QUI-381']);
    expect(crewWaitsOnYou({ ...movedOn, status: 'idle' })).toBe(false);
    expect(crewWaitsOnYou({ ...asking, status: 'working' })).toBe(false);
    expect(crewWaitsOnYou({ ...asking, mentionCount: 0 })).toBe(false);
    expect(crewWaitsOnYou({ ...asking, needsYou: false })).toBe(false);
    expect(crewWaitsOnYou({ ...asking, archived: true })).toBe(false);
  });

  it('keeps a cleared Captain cleared as its one asking crew thread stays or moves on', () => {
    const at = { needs: false, crew: 1 };
    expect(clearedBack(cap('a', { crewNeedsYou: 1 }), at)).toBe(false);
    expect(clearedBack(cap('a', { crewNeedsYou: 0 }), at)).toBe(false);
    expect(clearedBack(cap('a', { crewNeedsYou: 1 }), { needs: false, crew: 0 })).toBe(true);
  });

  it('drops Capy mention tokens', () => {
    expect(cleanCaptainText('<@user_3K9D> I think the storyboard work is worth it')).toBe('I think the storyboard work is worth it');
    expect(cleanCaptainText('Ask <@user_X>: done')).toBe('Ask done');
  });
});

describe('answerPairs', () => {
  it('reads each question and answer Capy writes after a clarify card', () => {
    expect(answerPairs('**Q:** Restart how?\n**A:** Wait for the fix\n**Q:** When?\n**A:** Tonight')).toEqual([{ q: 'Restart how?', a: 'Wait for the fix' }, { q: 'When?', a: 'Tonight' }]);
    expect(answerPairs('just a message')).toEqual([]);
  });
});

describe('agent messages in a Captain chat', () => {
  const bramble = { name: 'Bramble', color: '#AAA344', avatar: { image: 'https://api.capy.ai/pr-assets/bramble' } };
  const major = { name: 'Juniper', color: '#AE69B1', avatar: { image: 'https://api.capy.ai/pr-assets/major' } };
  const you = (id: string): CaptainMessage => ({ id, mine: true, text: 'merge', at: 0 });
  const cap = (id: string): CaptainMessage => ({ id, mine: false, text: 'Merged.', at: 0 });
  const agent = (id: string, sender = bramble): CaptainMessage => ({ id, mine: false, text: `${sender.name} here.`, at: 0, from: `${sender.name} → Halcyon`, sender });

  it('folds two or more agent messages in a row, and leaves a lone one as its row', () => {
    const items = foldAgentRuns([you('a'), agent('b'), cap('c'), agent('d'), agent('e', major), agent('f'), cap('g')], false);
    expect(items.map((x) => (x.kind === 'agents' ? `run:${x.key}:${x.notes.length}` : x.m.id))).toEqual(['a', 'b', 'c', 'run:d:3', 'g']);
  });

  it('keeps the newest run open only while the Captain works and nothing follows it', () => {
    const tail = [cap('a'), agent('b'), agent('c')];
    expect(foldAgentRuns(tail, true)).toMatchObject([{ kind: 'message' }, { kind: 'agents', key: 'b', open: true }]);
    expect(foldAgentRuns(tail, false)).toMatchObject([{ kind: 'message' }, { kind: 'agents', open: false }]);
    expect(foldAgentRuns([...tail, you('d')], true)).toMatchObject([{ kind: 'message' }, { kind: 'agents', open: false }, { kind: 'message' }]);
  });

  it('names each sender once, in the order they wrote', () => {
    const run = [agent('a'), agent('b', major), agent('c')];
    expect(runSenders(run)).toEqual([bramble, major]);
    expect(runLabel(run)).toBe('3 agent messages · Bramble, Juniper');
  });

  it('gives a message from an older server, with only the from line, a coloured initial', () => {
    expect(senderFace({ from: 'Juniper → Halcyon' })).toEqual({ name: 'Juniper', color: faceColor('Juniper') });
    expect(senderFace({ from: 'x', sender: bramble })).toBe(bramble);
    expect(FACE_COLORS).toContain(faceColor('jam_00000000000000000000FAKE01'));
    expect(faceColor('Bramble')).toBe(faceColor('Bramble'));
    expect(faceInitial('orbit Engineer')).toBe('O');
    expect(faceInitial('#9539 take over')).toBe('9');
    expect(faceInitial('—')).toBe('?');
  });
});

describe('newerView', () => {
  const v = (...ids: string[]) => ({ messages: ids.map((id) => ({ id, mine: false, text: id, at: 0 })) });
  it('takes the first view, a newer one, and a reread of the same one', () => {
    expect(newerView(null, v('01A'))).toBe(true);
    expect(newerView(v('01A', '01B'), v('01B', '01C'))).toBe(true);
    expect(newerView(v('01A', '01B'), v('01A', '01B'))).toBe(true);
  });
  it('ignores a read that started earlier and came back later, such as one iOS froze in the background', () => {
    expect(newerView(v('01A', '01C'), v('01A', '01B'))).toBe(false);
  });
  it('leaves form rows (toolu_ ids) out, so one never holds back a newer view', () => {
    const form = { id: 'toolu_01Jfy', mine: false, text: '', at: 0, form: { kind: 'environment' as const, text: '', state: 'open' as const } };
    expect(newerView({ messages: [...v('01A').messages, form] }, v('01A', '01B'))).toBe(true);
    expect(newerView(v('01A', '01B'), { messages: [...v('01A').messages, form] })).toBe(false);
  });
});

describe('capyForm', () => {
  it('reads a clarify card or a needs-you ask as a form Kepler answers with a message', () => {
    expect(capyForm({ kind: 'conversation', text: 'Answer 2 questions' })).toEqual({ kind: 'questions', text: 'Answer 2 questions' });
    expect(capyForm({ kind: 'conversation', text: 'Answer a question' })).toEqual({ kind: 'questions', text: 'Answer a question' });
    expect(capyForm({ kind: 'conversation', text: '' }, 'clarify_questions')?.kind).toBe('questions');
    expect(capyForm({ kind: 'conversation', text: ' Merge site#250 ' })).toEqual({ kind: 'reply', text: 'Merge site#250' });
    expect(answersInKepler({ kind: 'reply' }) && answersInKepler({ kind: 'questions' })).toBe(true);
  });

  it('sends environment, desktop and terminal requests to Capy', () => {
    for (const kind of ['environment', 'desktop', 'terminal'] as const) expect(answersInKepler(capyForm({ kind, text: 'Do it' })!)).toBe(false);
  });

  it('shows no form for an empty or whitespace ask, a missing one, or a kind Kepler draws no card for', () => {
    expect(capyForm({ kind: 'conversation', text: '' })).toBeNull();
    expect(capyForm({ kind: 'conversation', text: '  \n ' })).toBeNull();
    expect(capyForm({ kind: 'conversation', text: null })).toBeNull();
    expect(capyForm({ kind: 'environment', text: ' ' })).toBeNull();
    expect(capyForm(null)).toBeNull();
    for (const kind of ['mcp', 'credits', 'feedback', 'something-new']) expect(capyForm({ kind, text: 'x' })).toBeNull();
  });

  it('puts a form in front of you only while the thread needs you, so a plain final message shows none', () => {
    const ask = { kind: 'conversation', text: 'Say ship for #244' };
    expect(liveForm({ needsYou: true, ask })).toEqual({ kind: 'reply', text: 'Say ship for #244' });
    expect(liveForm({ needsYou: false, ask })).toBeNull();
    expect(liveForm({ needsYou: false, ask: null })).toBeNull();
    expect(liveForm({ needsYou: true, ask: null })).toBeNull();
    expect(liveForm({ needsYou: true, ask: { kind: 'conversation', text: ' ' } })).toBeNull();
  });
});

describe('asks Kepler counts answered', () => {
  const ask = { id: 'A1', source: 'assistant' }, relay = { id: 'P1', source: 'user', sender: { id: 'jam_major' } }, step = { id: 'toolu_1', source: 'tool', tool: 'execute' };

  it('tells needs-you asks apart by the message that raised them, and a form by its own key', () => {
    expect(askAnchor('conversation', [{ id: 'A0', source: 'assistant' }, relay, ask, step])).toBe('conversation@A1');
    expect(askAnchor('conversation', [ask, { id: 'toolu_c', source: 'tool', tool: 'clarify_questions' }, step])).toBe('conversation@toolu_c');
    expect(askAnchor('environment:toolu_e', [ask])).toBe('environment:toolu_e');
    expect(askAnchor('conversation', [relay, step])).toBeNull();
  });

  it('counts an ask relayed only when an agent wrote after it and the Captain acted on that', () => {
    expect(relayedBy([ask, relay, step], 'conversation@A1')).toBe('jam_major');
    expect(relayedBy([ask, relay], 'conversation@A1')).toBeNull();
    expect(relayedBy([relay, step, ask, step], 'conversation@A1')).toBeNull();
    expect(relayedBy([ask, { id: 'Y1', source: 'user', sender: null }, relay, step], 'conversation@A1')).toBeNull();
    expect(relayedBy([ask, relay, step], 'environment:toolu_e')).toBeNull();
    expect(relayedBy([relay, step], 'conversation@A1')).toBeNull();
  });

  it('shows an answered ask quietly: not waiting, not resting on you, and says how it was answered', () => {
    const relayed = cap('a', { needsYou: true, answered: 'relayed', answeredVia: 'Juniper', status: 'waiting' });
    expect(waiting(relayed)).toBe(false);
    expect(captainsBadge([relayed])).toBe(0);
    expect(captainLine(relayed)).toBe('Answered through Juniper');
    expect(captainLine(cap('a', { needsYou: true, answered: 'you' }))).toBe('Marked answered');
    expect(captainLine(cap('a', { needsYou: true, answered: 'you', crewNeedsYou: 1 }))).toBe('1 crew thread needs you');
    expect(restingLine(relayed, [])).toBeNull();
    expect(restingLine(relayed, [{ id: 't', title: 'Mac: tray' }])).toEqual({ you: false, threads: [{ id: 't', title: 'Mac: tray' }] });
  });
});

describe('where an ask stands (askNow)', () => {
  const ship = '<!-- kepler:ship {"repo":"lumen/studio","number":435,"title":"Tabs","sha":"677b9f9"} -->';
  const ask = { key: 'conversation', kind: 'conversation', text: 'Ship or hold #435' };
  const A1 = { id: 'A1', source: 'assistant', text: `Ship or hold?\n${ship}`, createdAt: '2026-11-18T18:29:23Z' };
  const fyi = { id: 'U1', source: 'user', text: 'FYI', sender: { id: 'cap' }, createdAt: '2026-11-18T18:29:18Z' };
  const reply = { id: 'A2', source: 'assistant', text: 'Nothing to change for split view.', createdAt: '2026-11-18T18:29:27Z' };
  const relay = { id: 'U2', source: 'user', text: 'Mara said ship it', sender: { id: 'cap' }, createdAt: '2026-11-18T18:50:00Z' };
  const close = { id: 'toolu_c', source: 'tool', tool: 'end_turn', text: '', createdAt: '2026-11-18T18:50:18Z' };

  it('pins a crew ask where it was first seen, then reads a later report without a card as moved on', () => {
    const first = askNow({ captainId: 'cap', ask }, [A1]);
    expect(first).toMatchObject({ anchor: 'conversation@A1', state: 'open', text: 'Ship or hold #435' });
    expect(askNow({ captainId: 'cap', ask }, [A1, fyi, reply], first)).toMatchObject({ anchor: 'conversation@A1', state: 'final' });
    expect(askNow({ captainId: 'cap', ask }, [A1, fyi], first).state).toBe('open');
  });

  it('reads a later card from a crew thread as asking again, and a new wording as a new ask', () => {
    const first = askNow({ captainId: 'cap', ask }, [A1]);
    const again = { id: 'A3', source: 'assistant', text: `New sha.\n${ship.replace('677b9f9', 'abc1234')}`, createdAt: '2026-11-18T18:40:00Z' };
    expect(askNow({ captainId: 'cap', ask }, [A1, reply, again], first)).toMatchObject({ anchor: 'conversation@A3', state: 'open' });
    expect(askNow({ captainId: 'cap', ask: { ...ask, text: 'Merge #436?' } }, [A1, reply], first)).toMatchObject({ anchor: 'conversation@A2', state: 'open' });
  });

  it('counts a relay only when it was written after the ask, so an FYI that landed just before is none', () => {
    expect(askNow({ captainId: 'cap', ask }, [A1, fyi, close]).state).toBe('open');
    expect(askNow({ captainId: 'cap', ask }, [A1, relay, close])).toMatchObject({ state: 'relayed', by: 'cap' });
  });

  it('pins a Captain ask no row of its own raised to the newest row, so only a later relay answers it', () => {
    const busy = [{ id: 'U0', source: 'user', text: 'Bug', sender: { id: 'major' }, createdAt: '2026-11-18T18:16:00Z' }, { id: 'toolu_a', source: 'tool', tool: 'execute', createdAt: '2026-11-18T18:16:05Z' }];
    const first = askNow({ ask }, busy);
    expect(first).toMatchObject({ anchor: 'conversation@toolu_a', state: 'open', surfaced: true });
    const relayed = [...busy, { ...relay, sender: { id: 'major' } }, close];
    expect(askNow({ ask }, relayed, first)).toMatchObject({ anchor: 'conversation@toolu_a', state: 'relayed', by: 'major', surfaced: true });
  });

  it('keeps your own word and a seen mark for the same ask, and drops the mark for a new one', () => {
    const first = { ...askNow({ captainId: 'cap', ask }, [A1]), acked: true };
    expect(askNow({ captainId: 'cap', ask }, [A1, fyi], first).acked).toBe(true);
    expect(askNow({ captainId: 'cap', ask }, [A1, reply], { ...first, state: 'kept' }).state).toBe('kept');
    expect(askNow({ captainId: 'cap', ask: { ...ask, text: 'Another' } }, [A1, reply], first).acked).toBeUndefined();
  });

  it('holds a crew ask only while the thread is at rest, unarchived, flagged and not answered', () => {
    const t = { id: 'x', status: 'idle', archived: false, needsYou: true } as CrewThread;
    expect(crewHolds(t, undefined)).toBe(true);
    expect(crewHolds(t, { state: 'final' })).toBe(false);
    expect(crewHolds({ ...t, archived: true }, undefined)).toBe(false);
    expect(crewHolds({ ...t, status: 'working' }, undefined)).toBe(false);
  });

  it('leaves a seen ask off the face and the badge while its line still says Needs you', () => {
    const c = cap('c', { needsYou: true, seen: true });
    expect(captainNeed(c)).toBe(0);
    expect(waiting(c)).toBe(false);
    expect(captainsBadge([c])).toBe(0);
    expect(captainLine(c)).toBe('Needs you');
    expect(captainNeed({ ...c, crewNeedsYou: 1 })).toBe(1);
    expect(captainLine(cap('c', { needsYou: true, answered: 'closed' }))).toBe('Answered in its crew');
  });
});

describe('captainWord', () => {
  it('says only what the Captain’s own thread is doing: Working, Waiting, Idle or Queued', () => {
    expect(['working', 'waiting', 'idle', 'failed'].map((status) => captainWord(cap('a', { status: status as Captain['status'] })))).toEqual(['Working', 'Waiting', 'Idle', 'Idle']);
    expect(captainWord(cap('a', { status: 'waiting', queued: true }))).toBe('Queued');
    expect(captainWord(cap('a', { status: 'idle', queued: true }))).toBe('Queued');
    expect(captainWord(cap('a', { status: 'working', queued: true }))).toBe('Working');
    expect(captainWord(cap('a', { status: 'waiting', needsYou: true, crewNeedsYou: 2, crewCount: 5 }))).toBe('Waiting');
  });
});
