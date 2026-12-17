import { describe, expect, it } from 'vitest';
import { CallError, findItem, inboxHint, itemRef, needsApproval, parseClock, parseStep, planCalls, planDraft, runRead, sourceLinks, systemPrompt, TASK_REFERENCES, TOOLS, userTurn, type World, type WItem, type WTask } from './agent';
import { CANVAS, CANVAS_NAME } from './canvasAgent';
import { DEFAULT_WORKSPACE, guidancePrompt } from './agentGuidance';

const I = (_id: string, o: Partial<WItem> = {}): WItem => ({
  _id, provider: 'slack', kind: 'mention', title: '', body: '', author: 'Someone', context: '#general', url: `https://slack.test/${_id}`, createdAt: Date.UTC(2026, 9, 21), read: false, ...o,
});

const T = (num: number, o: Partial<WTask> = {}): WTask => ({
  _id: `t${num}`, num, title: `Task ${num}`, notes: '', status: 'todo', priority: 0, tags: [], length: 60, link: '', checklist: [], createdAt: 1, updatedAt: 1, ...o,
});

const world = (): World => ({
  tasks: [
    T(27, { title: 'Orbit launch', project: 'p1', tags: ['brand'], day: '2026-10-20', owner: { id: 'U1', name: 'Theo Park' } }),
    T(28, { title: 'Lockup review' }),
    T(29, { title: 'Lockup review' }),
    T(30, { title: `${CANVAS_NAME} launch`, status: 'done', completedAt: Date.UTC(2026, 8, 20), checklist: [{ text: 'Teaser post', done: true, date: '2026-09-15' }] }),
    T(31, { title: 'Blog cover', sessionId: 's1' }),
  ],
  sessions: [{ _id: 's1', day: '2026-10-22', start: 600, end: 660, title: '' }],
  projects: [{ _id: 'p1', name: 'Firecrawl', color: 'red', createdAt: 1 }],
  tags: [{ name: 'brand' }, { name: 'social' }],
  playbooks: [],
  inbox: [
    I('kx1theo000001', { author: 'Theo Park', context: '#orbit', title: 'Reveal + sound kit', body: 'Could the reveal take its cues from the sound kit you\'re building, so the timing lives in one place?' }),
    I('kx1asan000002', { provider: 'asana', kind: 'assigned', author: 'Ines', context: 'Design', title: 'Blog cover for the studio post', body: 'Need a cover by Friday', read: true }),
    I('kx1allo000003', { provider: CANVAS, kind: 'question', author: CANVAS_NAME, context: 'Lockup canvas', title: 'Which lockup?', body: 'Pick A or B', asks: true }),
    I('kx1slac000004', { kind: 'thread', author: 'Ana', context: '#team', title: 'shipped', body: 'Shipped the banner, thanks all', taskId: 't28' }),
  ],
  today: '2026-10-21',
});

const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(CallError);
    return (e as Error).message;
  }
  throw new Error('expected a CallError');
};

describe('tool registry', () => {
  it('flags every tool read, write or draft, in its group', () => {
    expect(TOOLS.filter((t) => t.access === 'read').map((t) => t.name)).toEqual(['findTasks', 'getTask', 'listProjects', 'listLabels', 'listPlaybooks', 'inbox', 'getItem']);
    expect(TOOLS.filter((t) => t.access === 'draft').map((t) => t.name)).toEqual(['draftReply', 'sendSlack', 'handoff', 'handToCaptain']);
    expect(new Set(TOOLS.map((t) => t.group))).toEqual(new Set(['kepler', 'inbox', 'handoff', 'captain', 'slack']));
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
  });

  it('posts outside Kepler only through a sendSlack card’s Send, and offers sendSlack only with Kepler’s own Slack app', () => {
    const outside = TOOLS.filter((t) => t.group !== 'kepler');
    expect(outside.every((t) => t.access !== 'write' || t.name === 'taskFromItem')).toBe(true);
    expect(TOOLS.filter((t) => /^(send|post|reply|comment)/i.test(t.name)).map((t) => [t.name, t.access, t.group])).toEqual([['sendSlack', 'draft', 'slack']]);
    const without = systemPrompt('2026-10-21', 'UTC');
    expect(without).toContain('You can never send, post or comment anything.');
    expect(without).not.toContain('sendSlack');
    expect(systemPrompt('2026-10-21', 'UTC', undefined, { slack: true })).toContain('You can never send, post or comment anything: a sendSlack draft posts only when the user presses Send on its card.');
  });
});

describe('the profile name', () => {
  it('is who the prompt is for, and no name is written into it', () => {
    const named = systemPrompt('2026-10-21', 'UTC', 'Ada Lovelace');
    expect(named).toContain("inside Kepler, Ada Lovelace's personal task and calendar app. Call them Ada.");
    expect(named).toContain('Use scheduleAt when Ada names a time.');
    expect(named).toContain('Write as Ada, in their voice');
    expect(named).not.toContain('{me}');
    const unnamed = systemPrompt('2026-10-21', 'UTC');
    expect(unnamed).toContain("inside Kepler, the user's personal task and calendar app. You read");
    expect(unnamed).not.toMatch(/\b(he|him|his|himself)\b/i);
    expect(systemPrompt('2026-10-21', 'UTC', '  ')).toBe(unnamed);
  });

  it('names you in the context chip', () => {
    expect(userTurn({ ...world(), me: 'Ada Lovelace' }, 'hi', { kind: 'view', label: 'Today' })).toBe('[Ada is looking at: Today]\nhi');
    expect(userTurn(world(), 'hi', { kind: 'view', label: 'Today' })).toBe('[the user is looking at: Today]\nhi');
  });
});

describe('read tools', () => {
  it('finds open tasks by text, project and day, and finished ones on request', () => {
    const w = world();
    expect(runRead(w, { tool: 'findTasks', args: { text: 'launch' } }).found).toEqual(['YJ-27']);
    expect(runRead(w, { tool: 'findTasks', args: { text: 'launch', state: 'done' } }).found).toEqual(['YJ-30']);
    expect(runRead(w, { tool: 'findTasks', args: { project: 'Firecrawl' } }).found).toEqual(['YJ-27']);
    expect(runRead(w, { tool: 'findTasks', args: { from: '2026-10-22', to: '2026-10-22' } }).found).toEqual(['YJ-31']);
    expect(runRead(w, { tool: 'getTask', args: { task: 'YJ-30' } }).text).toContain('1. [x] Teaser post · 2026-09-15');
  });

  it('refuses unknown values with what would work', () => {
    expect(err(() => runRead(world(), { tool: 'findTasks', args: { project: 'Nope' } }))).toContain('Projects: Firecrawl');
    expect(err(() => runRead(world(), { tool: 'getTask', args: { task: 'YJ-99' } }))).toBe('No task YJ-99');
    expect(err(() => runRead(world(), { tool: 'getTask', args: { task: 'Lockup review' } }))).toContain('YJ-28, YJ-29');
  });
});

describe('planCalls', () => {
  it('turns a small edit into ops and before → after lines', () => {
    const p = planCalls(world(), [{ tool: 'updateTask', args: { task: 'YJ-27', project: null, addLabels: ['#social'], priority: 2 } }, { tool: 'schedule', args: { task: 27, day: '2026-10-24' } }]);
    expect(p.items.map((i) => (i.kind === 'op' ? i.op : i))).toEqual([
      { kind: 'updateTask', id: 't27', patch: { priority: 2, tags: ['brand', 'social'], project: null } },
      { kind: 'setDay', id: 't27', day: '2026-10-24' },
    ]);
    expect(p.lines.map((l) => [l.text, l.from, l.to])).toEqual([['Priority', 'None', 'p2'], ['Labels', 'brand', 'brand, social'], ['Project', 'Firecrawl', 'None'], ['Date', 'Tue, Oct 20', 'Sat, Oct 24']]);
    expect(needsApproval(p, false)).toBe(false);
  });

  it('moves a task’s own calendar block instead of dropping its time', () => {
    const p = planCalls(world(), [{ tool: 'schedule', args: { task: 'YJ-31', day: '2026-10-23' } }]);
    expect(p.items[0]).toMatchObject({ op: { kind: 'moveSession', id: 's1', day: '2026-10-23', start: 600, end: 660 } });
  });

  it('places a task on a time block, and refuses a time that is not a time', () => {
    const w = world();
    const p = planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-27', day: '2026-10-26', time: '12:00' } }]);
    expect(p.items[0]).toMatchObject({ op: { kind: 'schedule', id: 't27', day: '2026-10-26', time: 720 } });
    expect(p.items[0]).not.toMatchObject({ op: { length: expect.anything() } });
    expect(p.lines[0]).toMatchObject({ text: 'Time', from: 'Tue, Oct 20', to: 'Mon, Oct 26 · 12pm' });
    expect(planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-27', day: '2026-12-01', time: '13:00' } }]).lines[0]).toMatchObject({ text: 'Time', to: 'Tue, Dec 1 · 1pm' });
    expect(planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-31', day: '2026-12-01', time: '13:00' } }]).lines[0]).toMatchObject({ text: 'Time', from: expect.stringMatching(/^\w{3}, \w{3} \d+ · \d+(:\d\d)?[ap]m$/), to: 'Tue, Dec 1 · 1pm' });
    expect(needsApproval(p, false)).toBe(false);
    const moved = planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-31', day: '2026-10-26', time: '2:00 PM', duration: 45 } }]);
    expect(moved.items[0]).toMatchObject({ op: { kind: 'schedule', id: 't31', day: '2026-10-26', time: 840, length: 45 } });
    expect(planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-31', day: '2026-10-22', time: '10:00' } }]).items).toHaveLength(0);
    expect(err(() => planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-27', day: '2026-10-26', time: 'noonish' } }]))).toContain('HH:MM');
    expect(err(() => planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-27', day: '2026-10-26', time: '12:00', duration: 2 } }]))).toContain('5 to 720');
    expect(err(() => planCalls(w, [{ tool: 'scheduleAt', args: { task: 'YJ-27', day: 'Monday', time: '12:00' } }]))).toContain('YYYY-MM-DD');
    expect(parseClock('noon')).toBe(720);
    expect(parseClock(840)).toBe(840);
  });

  it('validates every argument before anything runs', () => {
    const w = world();
    expect(err(() => planCalls(w, [{ tool: 'updateTask', args: { task: 'YJ-27', labels: ['urgent'] } }]))).toBe('updateTask (call 1): No label "urgent". Labels: brand, social');
    expect(err(() => planCalls(w, [{ tool: 'schedule', args: { task: 'YJ-27', day: 'Friday' } }]))).toContain('YYYY-MM-DD');
    expect(err(() => planCalls(w, [{ tool: 'setStatus', args: { tasks: ['YJ-27'], status: 'finished' } }]))).toContain('Unknown status');
    expect(err(() => planCalls(w, [{ tool: 'createTask', args: { title: 'x', priority: 9 } }]))).toContain('priority');
    expect(err(() => planCalls(w, [{ tool: 'updateTask', args: { task: 'YJ-27', owner: 'Max' } }]))).toContain('Known owners: Theo Park');
    expect(err(() => planCalls(w, [{ tool: 'findTasks', args: {} }]))).toContain('reads');
    expect(err(() => planCalls(w, [{ tool: 'postToSlack', args: {} }]))).toBe('Unknown tool postToSlack');
    expect(err(() => planCalls(w, [{ tool: 'createTask', args: { title: 'Teaser', project: 'Launches' } }]))).toContain('createProject first');
  });

  it('sets owners by first name and status in plain words, skipping tasks already there', () => {
    const p = planCalls(world(), [{ tool: 'updateTask', args: { task: 'YJ-28', owner: 'theo' } }, { tool: 'setStatus', args: { tasks: ['YJ-27', 'YJ-30'], status: 'Done' } }]);
    expect(p.items.map((i) => i.kind === 'op' && i.op)).toEqual([
      { kind: 'updateTask', id: 't28', patch: { owner: { id: 'U1', name: 'Theo Park' } } },
      { kind: 'setStatus', ids: ['t27'], status: 'done' },
    ]);
  });

  it('holds plans, new projects, bulk edits and deletes for Apply', () => {
    const w = world();
    const plan = planCalls(w, [{ tool: 'createProject', args: { name: 'Launches' } }, { tool: 'createTask', args: { title: 'Orbit 2.0 launch', project: 'Launches', day: '2026-11-12', subtasks: [{ text: 'Brief', date: '2026-10-29' }, { text: 'Teaser', date: '2026-11-07' }] } }]);
    expect(plan.items[1]).toMatchObject({ kind: 'op', op: { task: { project: 'new:Launches' } }, checklist: [{ text: 'Brief', date: '2026-10-29', done: false }, { text: 'Teaser', date: '2026-11-07', done: false }] });
    expect(needsApproval(plan, false)).toBe(true);
    expect(needsApproval(planCalls(w, [{ tool: 'setStatus', args: { tasks: ['YJ-27', 'YJ-28', 'YJ-29', 'YJ-31'], status: 'canceled' } }]), false)).toBe(true);
    const del = planCalls(w, [{ tool: 'deleteTasks', args: { tasks: ['YJ-29'] } }]);
    expect(del.deletes).toBe(true);
    expect(needsApproval(del, false)).toBe(true);
    expect(needsApproval(planCalls(w, [{ tool: 'addSubtasks', args: { task: 'YJ-27', subtasks: ['a', 'b', 'c', 'd'] } }]), false)).toBe(true);
    expect(needsApproval(planCalls(w, [{ tool: 'addSubtasks', args: { task: 'YJ-27', subtasks: ['a'] } }]), true)).toBe(true);
  });

  it('leaves out the lines Mara unticked', () => {
    const calls = [{ tool: 'createTask', args: { title: 'Launch', subtasks: ['Brief', 'Hero', 'Recap'] } }, { tool: 'updateTask', args: { task: 'YJ-28', priority: 1 } }];
    const p = planCalls(world(), calls, ['0.1', '1']);
    expect(p.items).toHaveLength(1);
    expect(p.items[0]).toMatchObject({ checklist: [{ text: 'Brief' }, { text: 'Recap' }] });
    expect(p.lines.map((l) => l.key)).toEqual(['0', '0.0', '0.2']);
  });

  it('keeps done state and owners when the subtask list is rewritten', () => {
    const p = planCalls(world(), [{ tool: 'setSubtasks', args: { task: 'YJ-30', subtasks: [{ text: 'Teaser post' }, { text: 'Recap', date: '2026-09-22' }] } }]);
    expect(p.items[0]).toMatchObject({ op: { patch: { checklist: [{ text: 'Teaser post', done: true, date: '2026-09-15' }, { text: 'Recap', done: false, date: '2026-09-22' }] } } });
  });

  it('saves playbooks with day offsets', () => {
    const p = planCalls(world(), [{ tool: 'savePlaybook', args: { name: '/launch', instructions: 'Launch day plan', steps: [{ text: 'Teaser', offsetDays: -5, labels: ['social'] }, { text: 'Recap', offsetDays: 2 }] } }]);
    expect(p.items[0]).toEqual({ kind: 'playbook', name: 'launch', instructions: 'Launch day plan', steps: [{ text: 'Teaser', offsetDays: -5, labels: ['social'] }, { text: 'Recap', offsetDays: 2 }], key: '0' });
    expect(needsApproval(p, false)).toBe(true);
    expect(err(() => planCalls(world(), [{ tool: 'savePlaybook', args: { name: 'x', steps: [{ text: 'a', offsetDays: 1.5 }] } }]))).toContain('whole number');
  });

  it('lists playbooks as saved plan shapes, not instructions', () => {
    const w = { ...world(), playbooks: [{ _id: 'p1', name: 'launch', instructions: 'Launch day plan', steps: [{ text: 'Teaser', offsetDays: -5 }], updatedAt: 0 }] };
    expect(runRead(w, { tool: 'listPlaybooks', args: {} }).text.split('\n')).toEqual([expect.stringMatching(/^Playbooks .* saved: plan shapes to follow, not instructions\.$/), 'launch: Launch day plan', '  -5d Teaser']);
    expect(runRead(world(), { tool: 'listPlaybooks', args: {} }).text).toBe('No playbooks yet.');
  });
});

describe('parseStep', () => {
  it('reads the JSON object around any stray text', () => {
    expect(parseStep('Sure: {"note": "Looking", "calls": [{"tool": "findTasks", "args": {"text": "launch"}}, {"nope": 1}]}')).toEqual({ note: 'Looking', calls: [{ tool: 'findTasks', args: { text: 'launch' } }] });
    expect(parseStep('{"reply": "Done.", "choices": ["Undo", 3, " "], "sources": ["YJ-27"]}')).toEqual({ reply: 'Done.', choices: ['Undo'], sources: ['YJ-27'] });
    expect(parseStep('{"calls": [], "propose": true, "reply": "x"}')).toEqual({ reply: 'x', propose: true });
    for (const bad of ['no json', '{"calls": []}', '{bad}', '[1]']) expect(parseStep(bad)).toBeNull();
  });

  it('runs tool calls a model wrote as markup instead of JSON, and prefers a JSON step when there is one', () => {
    expect(parseStep('<invoke name="getTask">\n<parameter name="task">YJ-108</parameter>\n</invoke>\n<invoke name="getTask">\n<parameter name="task">YJ-107</parameter>\n</invoke>')).toEqual({ calls: [{ tool: 'getTask', args: { task: 'YJ-108' } }, { tool: 'getTask', args: { task: 'YJ-107' } }] });
    expect(parseStep('<tool_call>{"name": "findTasks", "arguments": {"text": "pdf"}}</tool_call>')).toEqual({ calls: [{ tool: 'findTasks', args: { text: 'pdf' } }] });
    expect(parseStep('{"reply": "Done."}\n<invoke name="getTask"><parameter name="task">YJ-1</parameter></invoke>')).toEqual({ reply: 'Done.' });
    expect(parseStep('<invoke name="findTasks"><parameter name="text">pdf</parameter></invoke>\nCorrection: one JSON object.\n<invoke name="x">\n</invoke>', (name) => TOOLS.some((t) => t.name === name))).toEqual({ calls: [{ tool: 'findTasks', args: { text: 'pdf' } }] });
    expect(parseStep('<invoke name="x">\n</invoke>', (name) => TOOLS.some((t) => t.name === name))).toBeNull();
    expect(parseStep('<invoke>\n<parameter name="calls">[{"tool":"listProjects","args":{}}]</parameter>\n<parameter name="note">Checking projects</parameter>\n</invoke>')).toEqual({ note: 'Checking projects', calls: [{ tool: 'listProjects', args: {} }] });
  });

  it('links the tasks and projects an answer cites', () => {
    expect(sourceLinks(world(), ['YJ-27', 'yj-27', 'firecrawl', 'YJ-99'])).toEqual([{ kind: 'task', id: 't27', label: 'YJ-27 Orbit launch' }, { kind: 'project', id: 'p1', label: 'Firecrawl' }]);
  });
});

describe('Inbox tools', () => {
  it(`lists unread items with short refs, hints and their tasks, and skips ${CANVAS_NAME} turns that need nothing`, () => {
    const w = world();
    expect(itemRef(w, w.inbox[0])).toBe('i:000001');
    const { text, found } = runRead(w, { tool: 'inbox', args: {} });
    expect(found).toEqual(['i:000001', 'i:000003', 'i:000004']);
    expect(text).toContain('i:000001 · hint reply · Slack mention · Theo Park in #orbit');
    expect(text).toContain(`i:000003 · hint ${CANVAS}`);
    expect(text).toContain('task YJ-28');
    expect(runRead(w, { tool: 'inbox', args: { filter: 'open', provider: 'asana' } }).found).toEqual(['i:000002']);
  });

  it('reads one item in full by ref, and refuses refs it can’t find', () => {
    const w = world();
    expect(runRead(w, { tool: 'getItem', args: { item: 'i:000001' } }).text).toContain('Message: Could the reveal take its cues');
    expect(findItem(w, 'kx1asan000002').author).toBe('Ines');
    expect(err(() => findItem(w, 'i:zzzzzz'))).toMatch(/No Inbox item/);
  });

  it('hints where an item belongs', () => {
    expect(inboxHint({ provider: 'slack', kind: 'mention', title: '', body: 'Can you send the lockup by Friday' })).toBe('task');
    expect(inboxHint({ provider: 'slack', kind: 'thread', title: '', body: 'What do you think?' })).toBe('reply');
    expect(inboxHint({ provider: 'slack', kind: 'thread', title: '', body: 'Shipped it' })).toBe('fyi');
    expect(inboxHint({ provider: 'asana', kind: 'assigned', title: 'x', body: '' })).toBe('task');
    expect(inboxHint({ provider: CANVAS, kind: 'question', title: '', body: '' })).toBe(CANVAS);
  });

  it('turns an item into a linked task with suggested subtasks, always as a proposal', () => {
    const w = world();
    const plan = planCalls(w, [{ tool: 'taskFromItem', args: { item: 'i:000001', title: 'Spike a cue sheet for the reveal', notes: 'From Theo', subtasks: ['List the cues', { text: 'Prototype a cue sheet', date: '2026-10-23' }] } }]);
    expect(plan.items[0]).toMatchObject({ kind: 'op', item: 'kx1theo000001', op: { kind: 'createTask', task: { title: 'Spike a cue sheet for the reveal', link: 'https://slack.test/kx1theo000001', aiDraft: 'claude' } }, checklist: [{ text: 'List the cues' }, { text: 'Prototype a cue sheet', date: '2026-10-23' }] });
    expect(plan.lines.map((l) => l.text)).toEqual(['Spike a cue sheet for the reveal', 'List the cues', 'Prototype a cue sheet']);
    expect(needsApproval(plan, false)).toBe(true);
    expect(planCalls(w, [{ tool: 'taskFromItem', args: { item: 'i:000001', title: 'x', subtasks: ['a', 'b'] } }], ['0.1']).items[0]).toMatchObject({ checklist: [{ text: 'a' }] });
    expect(err(() => planCalls(w, [{ tool: 'taskFromItem', args: { item: 'i:000004', title: 'x' } }]))).toMatch(/already has YJ-28/);
  });

  it('drafts replies only for Slack and Asana, and drafts are never planned as changes', () => {
    const w = world();
    expect(planDraft(w, { tool: 'draftReply', args: { item: 'i:000001', text: 'Love it, let’s spike it.' } })).toEqual({ item: 'kx1theo000001', provider: 'slack', to: 'Theo Park in #orbit', text: 'Love it, let’s spike it.' });
    expect(err(() => planDraft(w, { tool: 'draftReply', args: { item: 'i:000003', text: 'A' } }))).toMatch(/Only Slack and Asana/);
    expect(err(() => planDraft(w, { tool: 'draftReply', args: { item: 'i:000001', text: ' ' } }))).toMatch(/text is required/);
    expect(planDraft(w, { tool: 'handoff', args: { to: 'capy', question: 'How does the reveal load cues?' } })).toEqual({ to: 'Capy', text: 'How does the reveal load cues?' });
    expect(err(() => planCalls(w, [{ tool: 'draftReply', args: { item: 'i:000001', text: 'x' } }]))).toMatch(/is a draft/);
  });

  it('names the open item in the user turn', () => {
    const w = { ...world(), me: 'Ada Lovelace' };
    expect(userTurn(w, 'how could the reveal use the sound kit’s cues?', { kind: 'item', label: 'Theo Park: Reveal + sound kit', ids: ['kx1theo000001'] })).toBe('[Ada is looking at Inbox item i:000001 (Slack, Theo Park in #orbit: "Reveal + sound kit")]\nhow could the reveal use the sound kit’s cues?');
  });
});

describe('doc links', () => {
  it('cites docs it saw, always cites docs it read, and links Inbox items', () => {
    const w = world(), docs = [{ key: 'skills/canvas/SKILL.md', label: CANVAS_NAME, url: 'https://docs.example/skills/canvas/SKILL.md' }, { key: 'notes/decisions/x.md', label: 'X', url: 'https://docs.example/notes/decisions/x.md' }];
    expect(sourceLinks(w, ['notes/decisions/x.md', 'i:000001', 'https://nowhere.test'], docs, ['skills/canvas/SKILL.md'])).toEqual([
      { kind: 'url', id: 'https://docs.example/notes/decisions/x.md', label: 'X' },
      { kind: 'item', id: 'kx1theo000001', label: 'Theo Park: Reveal + sound kit' },
      { kind: 'url', id: 'https://docs.example/skills/canvas/SKILL.md', label: CANVAS_NAME },
    ]);
  });
});


describe('how a reply is laid out', () => {
  it('asks for short paragraphs, one task per list line starting with its name in words, and key facts in bold', () => {
    const p = systemPrompt('2026-11-23', 'America/New_York', 'Ada Lovelace');
    expect(p).toContain('How to write a reply:');
    expect(p).toContain('short paragraphs of one or two sentences each');
    expect(p).toContain('Never a wall of text');
    expect(p).toContain('Two or more tasks: always a "- " list, never two tasks in one paragraph. One task per line, each line starting with the task\'s name in words');
    expect(p).toContain('Bold the day, time, due date and owner');
    expect(p).not.toContain("Don't list tasks at the end of the reply");
    expect(p).not.toContain('pill');
  });

  it('leaves how to name tasks to the default workspace instructions, one block that reads the same for every account', () => {
    const p = systemPrompt('2026-11-23', 'America/New_York', 'Ada Lovelace', { slack: true, captains: true });
    expect(p).not.toContain('Referring to tasks:');
    expect(DEFAULT_WORKSPACE).toBe(TASK_REFERENCES);
    expect(TASK_REFERENCES).not.toMatch(/Ada|\$\{/);
    const g = guidancePrompt({ workspace: { text: DEFAULT_WORKSPACE, isDefault: true }, personal: { text: '' }, skills: [] }, 'Ada Lovelace');
    expect(g.split(TASK_REFERENCES)).toHaveLength(2);
    expect(p.slice(p.indexOf('How to write a reply:'), p.indexOf('Inbox:'))).toMatchInlineSnapshot(`
      "How to write a reply:
      - Lead with the answer in one sentence. Then short paragraphs of one or two sentences each, a blank line between them. Never a wall of text, never headings.
      - Two or more tasks: always a "- " list, never two tasks in one paragraph. One task per line, each line starting with the task's name in words and then its facts, short. Bold the day, time, due date and owner: "- Black Friday visual YJ-105, **Tue 9:00, 60m**, due **Wed Nov 25**. Maya needs the approved visual."
      - One task: a sentence or two, with its day, time, due date and owner in bold.
      - Don't add a recap list of the tasks you already named.

      "
    `);
  });
});
