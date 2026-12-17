// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';
import { sealedBefore } from './sealed.fixture';
import { canvasAgent } from './canvasAgent.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

const docCalls: { tool: string; args: Record<string, unknown> }[] = [];
const docAnswers: unknown[] = [];
vi.mock('@private/convex', async () => {
  const f = await import('./canvasAgent.fixture');
  return {
    default: {
      agent: f.testAgent,
      docs: {
        ...f.testDocs,
        run: async (_token: string, c: { tool: string; args: Record<string, unknown> }) => {
          docCalls.push(c);
          const next = docAnswers.shift();
          if (next instanceof Error) throw next;
          return next ?? { text: 'No team docs match.', docs: [], step: 'Searched the team docs' };
        },
      },
    },
  };
});

const replies: string[] = [];
vi.mock('./ai', async (orig) => ({
  ...(await orig<typeof import('./ai')>()),
  generate: vi.fn(async () => ({ text: replies.shift() ?? '{"reply": "Done."}', claude: true, finish: 'stop', cost: 0 })),
}));

vi.mock('./providers/canvas', async (orig) => ({ ...(await orig<typeof import('./providers/canvas')>()), send: vi.fn() }));
vi.mock('./providers/slack', async (orig) => ({
  ...(await orig<typeof import('./providers/slack')>()),
  replyTarget: vi.fn(() => ({ channel: 'C1', threadTs: '1.0' })),
  thread: vi.fn(async () => ({ messages: [{ ts: '1.0', author: 'Theo Park', text: 'For me a lightweight cue sheet shared with the edit makes a lot of sense.', files: 0, mine: false }], users: {} })),
  reply: vi.fn(),
  upload: vi.fn(),
}));
vi.mock('./providers/asana', async (orig) => ({ ...(await orig<typeof import('./providers/asana')>()), reply: vi.fn(), attach: vi.fn() }));

const modules = import.meta.glob('./**/*.ts');
const base = { status: 'todo' as const, priority: 0, tags: [], length: 60, notes: '', link: '' };

afterEach(() => void ((replies.length = 0), (docCalls.length = 0), (docAnswers.length = 0)));

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(api.data.init, {});
  const a = await t.mutation(api.tasks.create, { task: { ...base, title: 'Orbit launch' }, day: '2026-10-20' });
  const b = await t.mutation(api.tasks.create, { task: { ...base, title: 'Lockup review' } });
  const snap = () => t.query(api.data.snapshot, {});
  return { t, a: a.taskId!, b: b.taskId!, snap };
}

async function ask(t: ReturnType<typeof convexTest>, text: string, chatId?: string, context?: { kind: 'item'; label: string; ids: string[] }) {
  const sent = await t.mutation(api.agent.send, { text, today: '2026-10-21', timezone: 'America/New_York', ...(chatId ? { chatId } : {}), ...(context ? { context } : {}) });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const msgs = await t.query(api.agent.messages, { chatId: sent.chatId });
  return { ...sent, reply: msgs.find((m) => m._id === sent.messageId)! };
}

describe('Kepler Agent', () => {
  it('applies a small edit at once with a change card, and Undo puts it back', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    replies.push(
      '{"note": "Finding it", "calls": [{"tool": "findTasks", "args": {"text": "orbit"}}]}',
      '{"calls": [{"tool": "schedule", "args": {"task": "YJ-1", "day": "2026-10-24"}}, {"tool": "updateTask", "args": {"task": "YJ-1", "priority": 2}}]}',
      '{"reply": "Moved it to Friday.", "sources": ["YJ-1"]}',
    );
    const { reply, messageId } = await ask(t, 'push orbit to friday, p2');
    expect(reply).toMatchObject({ status: 'done', text: 'Moved it to Friday.', steps: ['Found YJ-1'] });
    expect(reply.sources).toEqual([expect.objectContaining({ kind: 'task', label: 'YJ-1 Orbit launch' })]);
    expect(reply.cards).toHaveLength(1);
    expect(reply.cards[0]).toMatchObject({ state: 'applied', undoable: true, lines: [{ label: 'YJ-1', text: 'Date', from: 'Tue, Oct 20', to: 'Sat, Oct 24' }, { label: 'YJ-1', text: 'Priority', from: 'None', to: 'p2' }] });
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-24', priority: 2 });
    expect(await t.mutation(api.agent.undoCard, { messageId, cardId: reply.cards[0].id })).toEqual({ ok: true });
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-20', priority: 0 });
    const after = (await t.query(api.agent.messages, { chatId: reply.chatId })).find((m) => m._id === messageId)!;
    expect(after.cards[0]).toMatchObject({ state: 'undone', undoable: false });
    expect(await t.mutation(api.agent.undoCard, { messageId, cardId: reply.cards[0].id })).toEqual({ ok: false });
    vi.useRealTimers();
  });

  it('proposes a plan, applies only the ticked lines as one step, and undoes all of it', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    replies.push(
      '{"propose": true, "calls": [{"tool": "createProject", "args": {"name": "Launches"}}, {"tool": "createTask", "args": {"title": "Orbit 2.0 launch", "project": "Launches", "day": "2026-11-12", "subtasks": [{"text": "Brief", "date": "2026-10-29"}, {"text": "Product Hunt listing"}, {"text": "Recap", "date": "2026-11-14"}]}}]}',
      '{"reply": "Here is the plan.", "choices": ["Save as playbook"]}',
    );
    const { reply, messageId } = await ask(t, 'plan the orbit 2.0 launch for nov 12');
    const card = reply.cards[0];
    expect(card).toMatchObject({ state: 'proposed', kind: 'edit' });
    expect(card.lines.map((l) => [l.key, l.text])).toEqual([['0', 'Project Launches'], ['1', 'Orbit 2.0 launch'], ['1.0', 'Brief'], ['1.1', 'Product Hunt listing'], ['1.2', 'Recap']]);
    expect(reply.choices).toEqual(['Save as playbook']);
    expect((await snap()).tasks).toHaveLength(2);
    expect(await t.mutation(api.agent.applyCard, { messageId, cardId: card.id, skip: ['1.1'] })).toEqual({ ok: true });
    let s = await snap();
    const made = s.tasks.find((x) => x.title === 'Orbit 2.0 launch')!;
    expect(made).toMatchObject({ num: 3, day: '2026-11-12', project: s.projects[0]._id, checklist: [{ text: 'Brief', date: '2026-10-29', done: false }, { text: 'Recap', date: '2026-11-14', done: false }] });
    const applied = (await t.query(api.agent.messages, { chatId: reply.chatId })).find((m) => m._id === messageId)!.cards[0];
    expect(applied).toMatchObject({ state: 'applied', lines: expect.arrayContaining([expect.objectContaining({ key: '1', label: 'YJ-3', task: made._id })]) });
    await expect(t.mutation(api.agent.applyCard, { messageId, cardId: card.id, skip: [] })).rejects.toThrow('already handled');
    await t.mutation(api.agent.undoCard, { messageId, cardId: card.id });
    s = await snap();
    expect(s.tasks).toHaveLength(2);
    expect(s.projects).toHaveLength(0);
    expect(s.nextNum).toBe(3);
    vi.useRealTimers();
  });

  it('never applies a delete on its own, and keeps it apart from other changes', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    replies.push(
      '{"calls": [{"tool": "deleteTasks", "args": {"tasks": ["YJ-2"]}}, {"tool": "updateTask", "args": {"task": "YJ-1", "priority": 1}}]}',
      '{"calls": [{"tool": "deleteTasks", "args": {"tasks": ["YJ-2"]}}]}',
      '{"reply": "Delete YJ-2?"}',
    );
    const { reply, messageId } = await ask(t, 'delete the lockup review');
    expect(reply.cards).toHaveLength(1);
    expect(reply.cards[0]).toMatchObject({ kind: 'delete', state: 'proposed', lines: [{ label: 'YJ-2', text: 'Lockup review' }] });
    expect((await snap()).tasks).toHaveLength(2);
    await t.mutation(api.agent.discardCard, { messageId, cardId: reply.cards[0].id });
    expect((await t.query(api.agent.messages, { chatId: reply.chatId })).find((m) => m._id === messageId)!.cards[0].state).toBe('discarded');
    expect((await snap()).tasks).toHaveLength(2);
    vi.useRealTimers();
  });

  it('tells the model what it got wrong and changes nothing', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    const { generate } = await import('./ai');
    replies.push('not json', '{"calls": [{"tool": "updateTask", "args": {"task": "YJ-1", "labels": ["nope"]}}]}', '{"reply": "That label doesn’t exist."}');
    const { reply } = await ask(t, 'label it nope');
    expect(reply).toMatchObject({ status: 'done', text: 'That label doesn’t exist.', cards: [] });
    const last = vi.mocked(generate).mock.calls.at(-1)![1];
    expect(last.at(-1)!.content).toContain('No label "nope"');
    expect(last.some((m) => m.content.includes('wasn’t one JSON object'))).toBe(true);
    expect((await snap()).tasks.every((x) => x.tags.length === 0)).toBe(true);
    vi.useRealTimers();
  });

  it('keeps chats with their history, and won’t take a second message mid-answer', async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    const first = await ask(t, 'hello');
    replies.push('{"reply": "Second answer"}');
    await ask(t, 'again', first.chatId);
    const { generate } = await import('./ai');
    const history = vi.mocked(generate).mock.calls.at(-1)![1];
    expect(history.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(await t.query(api.agent.chats, {})).toEqual([expect.objectContaining({ title: 'hello' })]);
    await t.mutation(api.agent.send, { chatId: first.chatId, text: 'one', today: '2026-10-21', timezone: 'UTC' });
    await expect(t.mutation(api.agent.send, { chatId: first.chatId, text: 'two', today: '2026-10-21', timezone: 'UTC' })).rejects.toThrow('still answering');
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
  });

  it('lists each chat as working while its reply goes, then with when the reply landed; a stopped reply is no reply', async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    const first = await ask(t, 'hello');
    const row = async (chatId: string) => (await t.query(api.agent.chats, {})).find((c) => c._id === chatId)!;
    expect(await row(first.chatId)).toEqual({ _id: first.chatId, title: 'hello', updatedAt: expect.any(Number), working: false, repliedAt: first.reply.doneAt });
    const next = await t.mutation(api.agent.send, { text: 'plan Thursday', today: '2026-10-21', timezone: 'UTC' });
    expect(await row(next.chatId)).toMatchObject({ working: true });
    expect(await row(next.chatId)).not.toHaveProperty('repliedAt');
    expect(await row(first.chatId)).toMatchObject({ working: false, repliedAt: first.reply.doneAt });
    await t.mutation(api.agent.stop, { chatId: next.chatId });
    expect(await row(next.chatId)).toMatchObject({ working: false });
    expect(await row(next.chatId)).not.toHaveProperty('repliedAt');
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
  });

  it('puts a task on the calendar at a time, and Undo restores the day it had', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    replies.push(
      '{"calls": [{"tool": "scheduleAt", "args": {"task": "YJ-1", "day": "2026-10-26", "time": "12:00"}}]}',
      '{"reply": "YJ-1 is on Monday at 12."}',
    );
    const { reply, messageId } = await ask(t, 'put orbit on monday at noon');
    expect(reply.cards[0]).toMatchObject({ state: 'applied', undoable: true, lines: [{ label: 'YJ-1', text: 'Time', to: 'Mon, Oct 26 · 12pm' }] });
    expect(reply.cards[0].appliedAt).toBeUndefined();
    const { generate } = await import('./ai');
    expect(vi.mocked(generate).mock.calls.at(-1)![1].at(-1)!.content).toContain('Applied now, not a proposal: nothing waits for Apply');
    const s = await snap();
    const task = s.tasks.find((x) => x.num === 1)!;
    expect(task.day).toBeUndefined();
    expect(s.sessions.find((x) => x._id === task.sessionId)).toMatchObject({ day: '2026-10-26', start: 720, end: 780, title: '' });
    expect(await t.mutation(api.agent.undoCard, { messageId, cardId: reply.cards[0].id })).toEqual({ ok: true });
    const back = await snap();
    const restored = back.tasks.find((x) => x.num === 1)!;
    expect(restored).toMatchObject({ day: '2026-10-20' });
    expect(restored.sessionId).toBeUndefined();
    expect(back.sessions).toHaveLength(0);
    vi.useRealTimers();
  });

  it('proposes a time block, and once Apply is pressed the card reads Applied and the next turn knows it was applied', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    const { generate } = await import('./ai');
    replies.push(
      '{"propose": true, "calls": [{"tool": "scheduleAt", "args": {"task": "YJ-1", "day": "2026-12-01", "time": "13:00", "duration": 120}}]}',
      '{"reply": "I proposed a 2 hour block on Tue Dec 1 at 1pm. It waits for you to press Apply."}',
    );
    const { reply, messageId, chatId } = await ask(t, 'block 2 hours for orbit on dec 1 at 1pm');
    expect(reply.cards[0]).toMatchObject({ state: 'proposed', lines: [{ label: 'YJ-1', text: 'Time', from: 'Tue, Oct 20', to: 'Tue, Dec 1 · 1pm' }] });
    expect(reply.cards[0].appliedAt).toBeUndefined();
    expect(vi.mocked(generate).mock.calls.at(-1)![1].at(-1)!.content).toContain('not applied');
    expect((await snap()).sessions).toHaveLength(0);
    expect(await t.mutation(api.agent.applyCard, { messageId, cardId: reply.cards[0].id, skip: [] })).toEqual({ ok: true });
    const applied = (await t.query(api.agent.messages, { chatId })).find((m) => m._id === messageId)!.cards[0];
    expect(applied).toMatchObject({ state: 'applied', undoable: true, after: reply.cards[0].after, appliedAt: expect.any(Number), lines: [{ text: 'Time', to: 'Tue, Dec 1 · 1pm' }] });
    expect((await snap()).sessions).toEqual([expect.objectContaining({ day: '2026-12-01', start: 780, end: 900 })]);
    await ask(t, 'thanks', chatId);
    const past = vi.mocked(generate).mock.calls.at(-1)![1].find((m) => m.role === 'assistant')!.content;
    expect(past).toContain('[proposal they applied with Apply]');
    expect(past).not.toContain('proposal waiting for Apply');
    vi.useRealTimers();
  });

  it('saves a playbook, and Undo removes it', async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    replies.push('{"calls": [{"tool": "savePlaybook", "args": {"name": "launch", "instructions": "Product launches", "steps": [{"text": "Teaser", "offsetDays": -5}]}}]}', '{"reply": "Saved."}');
    const { reply, messageId } = await ask(t, 'save that as my launch playbook');
    expect(reply.cards[0]).toMatchObject({ state: 'proposed', lines: [{ text: 'Save playbook /launch · 1 steps' }] });
    expect(await t.run((ctx) => ctx.db.query('playbooks').collect())).toHaveLength(0);
    expect(await t.mutation(api.agent.applyCard, { messageId, cardId: reply.cards[0].id, skip: [] })).toEqual({ ok: true });
    expect(await t.run((ctx) => ctx.db.query('playbooks').collect())).toHaveLength(1);
    await t.mutation(api.agent.undoCard, { messageId, cardId: reply.cards[0].id });
    expect(await t.run((ctx) => ctx.db.query('playbooks').collect())).toHaveLength(0);
    void internal;
    vi.useRealTimers();
  });
});

async function withInbox() {
  const s = await setup();
  const ids = await s.t.run(async (ctx) => {
    const now = Date.now();
    const canvasConn = await ctx.db.insert('connections', { provider: CANVAS, agent: canvasAgent(), accountId: 'u1', label: CANVAS_NAME, status: 'active', accessToken: await sealedBefore('a'), createdAt: now });
    const slackConn = await ctx.db.insert('connections', { provider: 'slack', accountId: 'T1:U1', label: 'Slack', status: 'active', accessToken: await sealedBefore('s'), createdAt: now, meta: { userId: 'U1', users: {} } });
    const mention = await ctx.db.insert('inbox', { provider: 'slack', connectionId: slackConn, externalId: 'T1:U1:C1:1.0', kind: 'mention', title: 'Reveal + sound kit', body: 'Could the reveal take its cues from the sound kit you’re building, so the timing lives in one place?', author: 'Theo Park', context: '#orbit', url: 'https://example.slack.com/archives/C1/p10', createdAt: now, read: false, archived: false });
    return { canvasConn, mention };
  });
  return { ...s, ...ids };
}

describe('Kepler Agent v1.1: Inbox and the built-in docs', () => {
  it('answers from the deployment’s docs with links, drafts a reply it never sends, and makes a linked spike task', async () => {
    vi.useFakeTimers();
    const { t, mention, snap } = await withInbox();
    await t.mutation(api.prefs.set, { name: 'profileName', value: 'Ada Lovelace' });
    const slack = await import('./providers/slack'), asana = await import('./providers/asana'), canvasAgent = await import('./providers/canvas');
    const context = { kind: 'item' as const, label: 'Theo Park: Reveal + sound kit', ids: [mention] };
    const cues = { key: 'notes/decisions/0007-cues-live-in-the-sound-kit.md', label: 'Cues live in the sound kit', url: 'https://docs.example/notes/decisions/0007-cues-live-in-the-sound-kit.md' }, sheet = { key: 'skills/cue-sheet-builder/SKILL.md', label: 'cue-sheet-builder', url: 'https://docs.example/skills/cue-sheet-builder/SKILL.md' };
    docAnswers.push(
      { text: '- Cues live in the sound kit\n- cue-sheet-builder', docs: [cues, sheet], step: 'Searched the team docs for “reveal sound cues”' },
      { text: '# Cues live in the sound kit\nEvery cue is read from the cue sheet.', docs: [cues], step: 'Read Cues live in the sound kit' },
    );
    replies.push(
      '{"calls": [{"tool": "getItem", "args": {"item": "' + mention + '"}}]}',
      '{"calls": [{"tool": "searchDocs", "args": {"query": "reveal sound cues", "kinds": ["brain-doc", "skill"]}}]}',
      '{"calls": [{"tool": "readDoc", "args": {"path": "notes/decisions/0007-cues-live-in-the-sound-kit.md"}}]}',
      '{"reply": "The reveal can read the [cue sheet](https://docs.example/notes/decisions/0007-cues-live-in-the-sound-kit.md).", "choices": ["Draft a reply to Theo", "Make a spike task with subtasks"], "sources": ["skills/cue-sheet-builder/SKILL.md"]}',
    );
    const first = await ask(t, 'how could the reveal use the sound kit’s cues?', undefined, context);
    expect(first.reply.status).toBe('done');
    expect(first.reply.steps).toEqual(['Read Theo Park’s message', 'Searched the team docs for “reveal sound cues”', 'Read Cues live in the sound kit']);
    expect(first.reply.sources).toEqual([
      { kind: 'url', id: 'https://docs.example/skills/cue-sheet-builder/SKILL.md', label: 'cue-sheet-builder' },
      { kind: 'url', id: 'https://docs.example/notes/decisions/0007-cues-live-in-the-sound-kit.md', label: 'Cues live in the sound kit' },
    ]);
    expect(docCalls).toEqual([
      { tool: 'searchDocs', args: { query: 'reveal sound cues', kinds: ['brain-doc', 'skill'] } },
      { tool: 'readDoc', args: { path: 'notes/decisions/0007-cues-live-in-the-sound-kit.md' } },
    ]);
    const { generate } = await import('./ai');
    const seen = vi.mocked(generate).mock.calls.at(-3)![1];
    expect(seen.at(-1)!.content).toContain('Theo Park: For me a lightweight cue sheet shared with the edit');
    expect(seen[0].content).toContain("inside Kepler, Ada Lovelace's personal task and calendar app. Call them Ada.");
    expect(seen[1].content).toMatch(/^\[Ada is looking at Inbox item i:\S+ \(Slack, Theo Park in #orbit/);
    const user = (await t.query(api.agent.messages, { chatId: first.chatId })).find((m) => m.role === 'user')!;
    expect(user.context).toEqual(context);

    replies.push(
      '{"calls": [{"tool": "draftReply", "args": {"item": "' + mention + '", "text": "Agreed on a shared cue sheet. I’ll spike it this week."}}]}',
      '{"reply": "Drafted it for you to send."}',
    );
    const second = await ask(t, 'Draft a reply to Theo', first.chatId, context);
    expect(second.reply.cards).toEqual([expect.objectContaining({ kind: 'reply', state: 'drafted', undoable: false, draft: { item: mention, provider: 'slack', to: 'Theo Park in #orbit', text: 'Agreed on a shared cue sheet. I’ll spike it this week.' } })]);
    expect(vi.mocked(slack.reply)).not.toHaveBeenCalled();
    expect(vi.mocked(slack.upload)).not.toHaveBeenCalled();
    expect(vi.mocked(asana.reply)).not.toHaveBeenCalled();
    expect(vi.mocked(canvasAgent.send)).not.toHaveBeenCalled();
    const after = await t.run((ctx) => ctx.db.get(mention as never));
    expect(after).toMatchObject({ read: false });
    expect(after).not.toHaveProperty('comments');
    await expect(t.mutation(api.agent.applyCard, { messageId: second.messageId, cardId: second.reply.cards[0].id, skip: [] })).rejects.toThrow(/already handled/);
    await t.mutation(api.agent.discardCard, { messageId: second.messageId, cardId: second.reply.cards[0].id });
    expect((await t.query(api.agent.messages, { chatId: first.chatId })).find((m) => m._id === second.messageId)!.cards[0].state).toBe('discarded');

    replies.push(
      '{"calls": [{"tool": "taskFromItem", "args": {"item": "' + mention + '", "title": "Spike a cue sheet for the reveal", "notes": "Shared with the edit", "subtasks": ["List the cues the reveal needs", "Prototype the cue sheet"]}}]}',
      '{"reply": "Here’s the spike task."}',
    );
    const third = await ask(t, 'Make a spike task with subtasks', first.chatId, context);
    expect(third.reply.cards[0]).toMatchObject({ kind: 'edit', state: 'proposed' });
    expect((await snap()).tasks).toHaveLength(2);
    expect(await t.mutation(api.agent.applyCard, { messageId: third.messageId, cardId: third.reply.cards[0].id, skip: [] })).toEqual({ ok: true });
    const made = (await snap()).tasks.find((x) => x.title === 'Spike a cue sheet for the reveal')!;
    expect(made).toMatchObject({ link: 'https://example.slack.com/archives/C1/p10', aiDraft: 'claude', checklist: [{ text: 'List the cues the reveal needs', done: false }, { text: 'Prototype the cue sheet', done: false }] });
    expect(await t.run((ctx) => ctx.db.get(mention as never))).toMatchObject({ taskId: made._id, read: true });
    expect(await t.mutation(api.agent.undoCard, { messageId: third.messageId, cardId: third.reply.cards[0].id })).toEqual({ ok: true });
    expect((await snap()).tasks.some((x) => x.title === 'Spike a cue sheet for the reveal')).toBe(false);
    expect((await t.run((ctx) => ctx.db.get(mention as never)) as { taskId?: string }).taskId).toBeUndefined();
    vi.useRealTimers();
  });

  it('tells the model when the docs refuse or fail, and still answers', async () => {
    vi.useFakeTimers();
    const { t } = await withInbox();
    docAnswers.push(new Error(`${CANVAS_NAME}: 403 kinds not allowed`));
    replies.push('{"calls": [{"tool": "searchDocs", "args": {"query": "cue sheet"}}]}', `{"reply": "I couldn’t reach the docs.", "choices": ["Ask ${CANVAS_NAME}", "Ask a Capy thread"]}`);
    const { reply } = await ask(t, 'what is a cue sheet?');
    expect(reply).toMatchObject({ status: 'done', text: 'I couldn’t reach the docs.' });
    expect(docCalls).toHaveLength(1);
    const { generate } = await import('./ai');
    expect(vi.mocked(generate).mock.calls.at(-1)![1].at(-1)!.content).toContain(`Team docs didn’t answer (${CANVAS_NAME}: 403 kinds not allowed)`);
    vi.useRealTimers();
  });

  it('holds every change for Apply once the turn has read text from outside Kepler, and in later turns of that chat', async () => {
    vi.useFakeTimers();
    const { t, mention, snap } = await withInbox();
    replies.push(
      '{"calls": [{"tool": "getItem", "args": {"item": "' + mention + '"}}]}',
      '{"calls": [{"tool": "schedule", "args": {"task": "YJ-1", "day": "2026-10-24"}}]}',
      '{"reply": "Moved it."}',
    );
    const first = await ask(t, 'what does Theo want? then push orbit to friday');
    expect(first.reply.cards).toEqual([expect.objectContaining({ kind: 'edit', state: 'proposed' })]);
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-20' });
    const { generate } = await import('./ai');
    expect(vi.mocked(generate).mock.calls.at(-1)![1].at(-1)!.content).toContain('Shown to');

    replies.push('{"calls": [{"tool": "updateTask", "args": {"task": "YJ-1", "priority": 2}}]}', '{"reply": "Done."}');
    const second = await ask(t, 'and make it p2', first.chatId);
    expect(second.reply.cards).toEqual([expect.objectContaining({ kind: 'edit', state: 'proposed' })]);
    expect(await t.mutation(api.agent.applyCard, { messageId: second.messageId, cardId: second.reply.cards[0].id, skip: [] })).toEqual({ ok: true });
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ priority: 2 });
    vi.useRealTimers();
  });

  it(`drafts a handoff question for ${CANVAS_NAME} or Capy without sending it`, async () => {
    vi.useFakeTimers();
    const { t } = await withInbox();
    const canvasAgent = await import('./providers/canvas');
    replies.push('{"calls": [{"tool": "handoff", "args": {"to": "capy", "question": "Where does the reveal load its cues?"}}]}', '{"reply": "Drafted for a Capy thread."}');
    const { reply } = await ask(t, 'Ask a Capy thread');
    expect(reply.cards).toEqual([expect.objectContaining({ kind: 'handoff', state: 'drafted', draft: { to: 'Capy', text: 'Where does the reveal load its cues?' } })]);
    expect(vi.mocked(canvasAgent.send)).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('Kepler Agent: work line and Stop', () => {
  it('records when a reply finished and where each card came among its steps', async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    replies.push(
      '{"calls": [{"tool": "findTasks", "args": {"text": "orbit"}}]}',
      '{"calls": [{"tool": "schedule", "args": {"task": "YJ-1", "day": "2026-10-24"}}]}',
      '{"calls": [{"tool": "getTask", "args": {"task": "YJ-1"}}]}',
      '{"reply": "Moved it to Friday."}',
    );
    const { reply } = await ask(t, 'push orbit to friday');
    expect(reply.steps).toEqual(['Found YJ-1', 'Read YJ-1']);
    expect(reply.cards[0]).toMatchObject({ state: 'applied', after: 1 });
    expect(reply.doneAt).toBeTypeOf('number');
    expect(reply.stopped).toBeUndefined();
    vi.useRealTimers();
  });

  it('Stop ends a working reply where it is: it keeps what it did, changes nothing more and never answers over it', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    replies.push('{"calls": [{"tool": "schedule", "args": {"task": "YJ-1", "day": "2026-10-24"}}]}', '{"reply": "Moved it."}');
    const sent = await t.mutation(api.agent.send, { text: 'push orbit to friday', today: '2026-10-21', timezone: 'UTC' });
    await t.mutation(api.agent.stop, { chatId: sent.chatId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const reply = (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)!;
    expect(reply).toMatchObject({ status: 'done', stopped: true, text: '', cards: [] });
    expect(reply.doneAt).toBeTypeOf('number');
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-20' });
    expect(replies).toHaveLength(2);
    await t.mutation(api.agent.stop, { chatId: sent.chatId });
    expect((await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)).toMatchObject({ stopped: true, status: 'done' });
    replies.length = 0;
    replies.push('{"reply": "Here again."}');
    const next = await ask(t, 'still there?', sent.chatId);
    expect(next.reply).toMatchObject({ status: 'done', text: 'Here again.' });
    vi.useRealTimers();
  });

  it('a question sent again under its requestId (a relaunch, Retry) makes one turn, in a new chat or an old one', async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    const args = { text: 'what is due today?', today: '2026-10-21', timezone: 'UTC', requestId: 'rq-1' };
    const first = await t.mutation(api.agent.send, args);
    const again = await t.mutation(api.agent.send, args);
    expect(again).toEqual(first);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const msgs = await t.query(api.agent.messages, { chatId: first.chatId });
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[0]).toMatchObject({ requestId: 'rq-1' });
    expect(await t.query(api.agent.chats, {})).toHaveLength(1);
    const next = { ...args, chatId: first.chatId, text: 'and tomorrow?', requestId: 'rq-2' };
    const second = await t.mutation(api.agent.send, next);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.mutation(api.agent.send, next)).toEqual(second);
    expect((await t.query(api.agent.messages, { chatId: first.chatId })).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    vi.useRealTimers();
  });

  it('a Stop pressed offline that lands after the reply finished takes back what came after: changes undone, answer dropped', async () => {
    vi.useFakeTimers();
    const { t, snap } = await setup();
    replies.push(
      '{"calls": [{"tool": "getTask", "args": {"task": "YJ-1"}}]}',
      '{"calls": [{"tool": "schedule", "args": {"task": "YJ-1", "day": "2026-10-24"}}]}',
      '{"reply": "Moved it to Friday.", "choices": ["Undo"]}',
    );
    const sent = await t.mutation(api.agent.send, { text: 'push orbit to friday', today: '2026-10-21', timezone: 'UTC' });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const done = (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)!;
    expect(done).toMatchObject({ status: 'done', text: 'Moved it to Friday.', steps: ['Read YJ-1'] });
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-24' });
    vi.advanceTimersByTime(5000);
    const pressed = done.createdAt + 1500;
    await t.mutation(api.agent.stop, { chatId: sent.chatId, messageId: sent.messageId, seen: { steps: 1, cards: 0, at: pressed } });
    const stopped = (await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)!;
    expect(stopped).toMatchObject({ status: 'done', stopped: true, text: '', doneAt: pressed, steps: ['Read YJ-1'] });
    expect(stopped.choices).toBeUndefined();
    expect(stopped.cards).toEqual([expect.objectContaining({ state: 'undone', undoable: false })]);
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-20' });
    await t.mutation(api.agent.stop, { chatId: sent.chatId, messageId: sent.messageId, seen: { steps: 0, cards: 0, at: pressed } });
    expect((await snap()).tasks.find((x) => x.num === 1)).toMatchObject({ day: '2026-10-20' });
    await t.mutation(api.agent.stop, { chatId: sent.chatId });
    expect((await t.query(api.agent.messages, { chatId: sent.chatId })).find((m) => m._id === sent.messageId)).toMatchObject({ stopped: true, doneAt: pressed });
    vi.useRealTimers();
  });

  it('a finished reply nobody stopped ignores a Stop without what was seen', async () => {
    vi.useFakeTimers();
    const { t } = await setup();
    const { chatId, messageId } = await ask(t, 'hello');
    await t.mutation(api.agent.stop, { chatId });
    expect((await t.query(api.agent.messages, { chatId })).find((m) => m._id === messageId)).toMatchObject({ status: 'done', text: 'Done.' });
    expect((await t.query(api.agent.messages, { chatId })).find((m) => m._id === messageId)!.stopped).toBeUndefined();
    vi.useRealTimers();
  });
});
