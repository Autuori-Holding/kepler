/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { flightGroups } from '../src/shared/inFlight';
import { sealedBefore } from './sealed.fixture';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

const modules = import.meta.glob('./**/*.ts');

/** A deployment with Capy connected in Settings → Agents, under the key the fake Capy here expects. */
async function capyTest() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 }));
  return t;
}

const cap = (id: string, name: string, crewCount: number) => ({ id, name, authorId: 'u', status: 'waiting', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount, hasUnreads: false, lastActivityAt: '2026-11-11T17:00:00Z' });
const thread = (id: string, title: string, status: string, archived = false) => ({ id, title, status, archived, needsYou: false, lastActivityAt: '2026-11-11T17:05:00Z' });
const brief = 'New feature from Mara. Build a side panel that lists in-flight work grouped by Captain. Keep the diff tight.';

function capy(crews: Record<string, object[] | null>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const p = url.pathname.replace('/api/v1', '');
    calls.push(p + url.search);
    const crew = /^\/captains\/(\w+)\/crew$/.exec(p)?.[1];
    const body = p === '/captains' ? { items: [cap('cap1', 'Halcyon', 3), cap('cap2', 'Bramble', 1), cap('cap3', 'Quiet', 0)] }
      : crew ? (crews[crew] ? { items: crews[crew] } : null)
      : p.endsWith('/messages') ? { items: [{ id: '01A', source: 'user', text: brief, sender: { id: 'cap1', relation: 'captain' }, createdAt: '2026-11-11T17:00:00Z' }, { id: '01B', source: 'assistant', text: 'On it.', createdAt: '2026-11-11T17:01:00Z' }] }
      : null;
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
  }));
  return calls;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('in flight', () => {
  it('lists working, queued and waiting crew threads by Captain, not idle or archived ones, reads each brief once, and drops a thread that finishes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-11T17:10:00Z'));
    const t = await capyTest();
    const crews: Record<string, object[] | null> = {
      cap1: [thread('th_a', 'Kepler: in-flight panel', 'working'), thread('th_b', 'Kepler: focus mode', 'waiting'), thread('th_c', 'Kepler: pins', 'idle'), thread('th_d', 'Old', 'working', true)],
      cap2: [thread('th_e', `${CANVAS_NAME}: canvas drag`, 'working'), { ...thread('th_q', `${CANVAS_NAME}: queued`, 'idle'), queuedAt: '2026-11-11T17:06:00Z' }],
    };
    const calls = capy(crews);
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.filter((c) => c.endsWith('/crew'))).toEqual(['/captains/cap1/crew', '/captains/cap2/crew']);
    expect(calls.filter((c) => c.includes('/messages')).sort()).toEqual(['/threads/th_a/messages?after=00000000000000000000000000&limit=10', '/threads/th_b/messages?after=00000000000000000000000000&limit=10', '/threads/th_b/messages?limit=30&before=7ZZZZZZZZZZZZZZZZZZZZZZZZZ', '/threads/th_e/messages?after=00000000000000000000000000&limit=10', '/threads/th_q/messages?after=00000000000000000000000000&limit=10']);
    const rows = await t.query(api.capy.flight, {});
    expect(rows.map((r) => [r.id, r.captainId, r.status, r.queued ?? false, r.reason ?? '']).sort()).toEqual([['th_a', 'cap1', 'working', false, ''], ['th_b', 'cap1', 'waiting', false, 'Waiting'], ['th_e', 'cap2', 'working', false, ''], ['th_q', 'cap2', 'waiting', true, '']]);
    expect(rows.find((r) => r.id === 'th_a')!.summary).toBe('Build a side panel that lists in-flight work grouped by Captain.');
    expect((await t.query(api.capy.captains, {})).map((c) => c.id).sort()).toEqual(['cap1', 'cap2', 'cap3']);

    calls.length = 0;
    crews.cap1 = [thread('th_a', 'Kepler: in-flight panel', 'idle'), thread('th_b', 'Kepler: focus mode', 'working')];
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.filter((c) => c.includes('/messages'))).toEqual([]);
    expect((await t.query(api.capy.flight, {})).map((r) => [r.id, r.status, !!r.summary, r.reason ?? '']).sort()).toEqual([['th_b', 'working', true, ''], ['th_e', 'working', true, ''], ['th_q', 'waiting', true, '']]);
  });

  it('files the open issues assigned to each Captain or its crew under that Captain, in batches of 40 assignees', async () => {
    vi.useFakeTimers();
    const t = await capyTest();
    const many = Array.from({ length: 44 }, (_, n) => thread(`th_${n}`, `Crew ${n}`, 'idle'));
    const crews: Record<string, object[] | null> = { cap1: [thread('th_a', 'Kepler: in-flight panel', 'working'), thread('th_old', 'Old', 'idle', true), ...many], cap2: [thread('th_e', `${CANVAS_NAME}: canvas drag`, 'idle')] };
    const issue = (id: string, state: string, type: string, assignees: [string, string][]) => ({ id, code: id.toUpperCase(), title: `${id} title`, state: { id: `st_${state}`, name: state, type }, updatedAt: '2026-11-16T18:00:00Z', assignees: assignees.map(([kind, aid]) => ({ kind, id: aid, code: null })) });
    let issues = [
      issue('is1', 'In review', 'open', [['thread', 'th_a']]),
      issue('is2', 'In progress', 'open', [['thread', 'cap3']]),
      issue('is3', 'Waiting', 'open', [['user', 'u_sol'], ['thread', 'th_e']]),
      issue('is4', 'Todo', 'open', [['thread', 'th_a']]),
      issue('is5', 'Needs you', 'open', [['thread', 'th_43']]),
      issue('is6', 'In progress', 'open', [['thread', 'th_old']]),
      issue('is7', 'In progress', 'open', [['thread', 'th_elsewhere']]),
    ];
    const asked: string[][] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      const crew = /^\/captains\/(\w+)\/crew$/.exec(p)?.[1];
      const who = url.searchParams.getAll('assignee');
      if (p === '/issues' && who.length && !who.includes('me')) asked.push(who);
      const body = p === '/captains' ? { items: [cap('cap1', 'Halcyon', 3), cap('cap2', 'Bramble', 1), cap('cap3', 'Quiet', 0)] }
        : crew ? (crews[crew] ? { items: crews[crew] } : null)
        : p === '/issues' && who.length ? { items: issues.filter((i) => i.assignees.some((a) => who.includes(a.id))), cursor: null }
        : p === '/issues' ? { items: [], cursor: null }
        : p.endsWith('/messages') ? { items: [] }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const stored = async () => (await t.query(api.capy.crewIssues, {})).map((r) => [r.code, r.state, r.captainId, r.threads.join()]).sort();

    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(asked.map((a) => a.length)).toEqual([40, 9]);
    expect(asked.flat().sort()).toEqual(['cap1', 'cap2', 'cap3', 'th_a', 'th_e', ...many.map((m) => (m as { id: string }).id)].sort());
    expect(await stored()).toEqual([['IS1', 'In review', 'cap1', 'th_a'], ['IS2', 'In progress', 'cap3', ''], ['IS3', 'Waiting', 'cap2', 'th_e'], ['IS5', 'Needs you', 'cap1', 'th_43']]);

    issues = issues.map((i) => (i.id === 'is1' ? issue('is1', 'Done', 'closed', [['thread', 'th_a']]) : i));
    crews.cap2 = null;
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await stored()).toEqual([['IS2', 'In progress', 'cap3', ''], ['IS3', 'Waiting', 'cap2', 'th_e'], ['IS5', 'Needs you', 'cap1', 'th_43']]);
    expect(asked.slice(2).map((a) => a.length)).toEqual([40, 7]);
  });

  it('keeps every Captain’s stored crew issues when Capy’s issue list can’t be read', async () => {
    vi.useFakeTimers();
    const t = await capyTest();
    await t.run(async (ctx) => ctx.db.insert('crewIssues', { id: 'is1', code: 'IS1', title: 'Kept', state: 'In review', at: 1, captainId: 'cap1', threads: ['th_a'] }));
    capy({ cap1: [thread('th_a', 'Kepler: in-flight panel', 'idle')], cap2: [] });
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.query(api.capy.crewIssues, {})).map((r) => r.code)).toEqual(['IS1']);
  });

  it('keeps a Captain’s rows when its crew can’t be read', async () => {
    vi.useFakeTimers();
    const t = await capyTest();
    const crews: Record<string, object[] | null> = { cap1: [thread('th_a', 'Kepler: in-flight panel', 'working')], cap2: [thread('th_e', `${CANVAS_NAME}: canvas drag`, 'working')] };
    capy(crews);
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    crews.cap1 = null;
    crews.cap2 = [];
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.query(api.capy.flight, {})).map((r) => r.id)).toEqual(['th_a']);
  });

  it('lists your In progress Capy issues under your name and not your Todo ones, reads each description once, and moves one through Capy and back on undo', async () => {
    vi.useFakeTimers();
    const t = await capyTest();
    const steps = '1. Register the app:\n   - Scope: openid\n2. Connect design tool';
    const STATES = [['st_needs', 'Needs you', 'open'], ['st_todo', 'Todo', 'open'], ['st_prog', 'In progress', 'open'], ['st_review', 'In review', 'open'], ['st_done', 'Done', 'closed'], ['st_cancel', 'Canceled', 'closed']].map(([id, name, type]) => ({ id, name, type, icon: 'empty', color: 'gray', isDefault: id === 'st_todo' || id === 'st_done' }));
    const issue = (id: string, code: string, title: string, updatedAt: string, state: string, assignees = ['u_mara']) => {
      const st = STATES.find((s) => s.name === state)!;
      return { id, code, title, state: { id: st.id, name: st.name, type: st.type }, updatedAt, assignees: assignees.map((a) => ({ kind: 'user', id: a, code: null })) };
    };
    let listed: object[] | null = [issue('is1', 'LUM-6938', 'Design tool setup', '2026-11-12T16:00:00Z', 'In progress'), issue('is2', 'LUM-487', 'Older task', '2026-10-01T00:00:00Z', 'Todo'), issue('is3', 'LUM-999', 'Shared task', '2026-11-11T00:00:00Z', 'In progress', ['u_mara', 'u_sol'])];
    const descriptions: Record<string, string> = { 'LUM-6938': steps, 'LUM-999': 'Shared.' };
    const others = [issue('is9', 'LUM-6954', 'Someone else’s task', '2026-11-12T17:00:00Z', 'In review', ['u_sol'])];
    let refuse = false;
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      calls.push(`${init?.method ?? 'GET'} ${p}${url.search}${init?.body ? ` ${String(init.body)}` : ''}`);
      const one = /^\/issues\/([\w-]+)$/.exec(p)?.[1];
      const found = one ? [...(listed ?? []), ...others].find((i) => (i as { code: string }).code === one) as ReturnType<typeof issue> | undefined : undefined;
      const body = p === '/captains' ? { items: [] }
        : p === '/issues' ? (listed ? { items: listed, cursor: null } : null)
        : p === '/users' ? { items: [{ id: 'u_sol', email: 'sol@example.com', firstName: 'Sol', lastName: null }, { id: 'u_mara', email: 'mara@example.com', firstName: 'Mara', lastName: 'Quinn' }] }
        : p === '/issue-states' ? { items: STATES }
        : one && init?.method === 'PATCH' ? (refuse || !found ? null : { ...found, state: (({ id, name, type }) => ({ id, name, type }))(STATES.find((s) => s.id === JSON.parse(String(init.body)).stateId)!), updatedAt: '2026-11-12T18:00:00Z', description: descriptions[one] })
        : found ? { ...found, description: descriptions[one!] }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const refresh = async () => {
      await t.action(api.capy.refreshFlight, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    };
    const mine = (c: string[]) => c.filter((x) => !x.includes('/captains'));

    await refresh();
    expect(mine(calls)).toEqual(['GET /issues?assignee=me&status=open&limit=200', 'GET /users', 'GET /issue-states', 'GET /issues/LUM-6938', 'GET /issues/LUM-999']);
    expect((await t.query(api.capy.issues, {})).map((r) => [r.code, r.state, r.description]).sort()).toEqual([['LUM-6938', 'In progress', steps], ['LUM-999', 'In progress', 'Shared.']]);
    const meta = await t.query(api.capy.issueMeta, {});
    expect(meta.name).toBe('Mara Quinn');
    expect(meta.states.map((s) => [s.name, s.type, s.isDefault])).toEqual([['Needs you', 'open', false], ['Todo', 'open', true], ['In progress', 'open', false], ['In review', 'open', false], ['Done', 'closed', true], ['Canceled', 'closed', false]]);

    calls.length = 0;
    await refresh();
    expect(mine(calls)).toEqual(['GET /issues?assignee=me&status=open&limit=200']);

    calls.length = 0;
    await t.action(api.capy.setIssueState, { id: 'is1', code: 'LUM-6938', stateId: 'st_done' });
    expect(mine(calls)).toEqual(['PATCH /issues/LUM-6938 {"stateId":"st_done"}']);
    expect((await t.query(api.capy.issues, {})).map((r) => r.code)).toEqual(['LUM-999']);

    calls.length = 0;
    await t.action(api.capy.setIssueState, { id: 'is1', code: 'LUM-6938', stateId: 'st_prog' });
    expect(mine(calls)).toEqual(['PATCH /issues/LUM-6938 {"stateId":"st_prog"}']);
    expect((await t.query(api.capy.issues, {})).map((r) => [r.code, r.state, r.description]).sort()).toEqual([['LUM-6938', 'In progress', steps], ['LUM-999', 'In progress', 'Shared.']]);
    await t.action(api.capy.setIssueState, { id: 'is9', code: 'LUM-6954', stateId: 'st_prog' });
    expect((await t.query(api.capy.issues, {})).map((r) => r.code).sort()).toEqual(['LUM-6938', 'LUM-999']);
    await t.action(api.capy.setIssueState, { id: 'is1', code: 'LUM-6938', stateId: 'st_done' });

    refuse = true;
    await expect(t.action(api.capy.setIssueState, { id: 'is3', code: 'LUM-999', stateId: 'st_todo' })).rejects.toThrow(/Capy 500/);
    expect((await t.query(api.capy.issues, {})).map((r) => r.code)).toEqual(['LUM-999']);
    await expect(t.action(api.capy.setIssueState, { id: 'is3', code: 'not a code', stateId: 'st_todo' })).rejects.toThrow(/isn’t an issue/);

    listed = null;
    await refresh();
    expect((await t.query(api.capy.issues, {})).map((r) => r.code)).toEqual(['LUM-999']);

    listed = [issue('is3', 'LUM-999', 'Shared task', '2026-11-12T19:00:00Z', 'In review', ['u_mara', 'u_sol'])];
    await refresh();
    expect(await t.query(api.capy.issues, {})).toEqual([]);
  });

  it('lists your issues that are In progress or wait on you (Needs you, Waiting), keeps one moved between them, and drops one moved out', async () => {
    vi.useFakeTimers();
    const t = await capyTest();
    const STATES = [['st_needs', 'Needs you', 'open'], ['st_backlog', 'Backlog', 'open'], ['st_todo', 'Todo', 'open'], ['st_prog', 'In progress', 'open'], ['st_wait', 'Waiting', 'open'], ['st_review', 'In review', 'open'], ['st_done', 'Done', 'closed']].map(([id, name, type]) => ({ id, name, type, icon: 'empty', color: 'gray', isDefault: id === 'st_todo' || id === 'st_done' }));
    const issue = (id: string, code: string, state: string, assignees = ['u_mara']) => {
      const st = STATES.find((s) => s.name === state)!;
      return { id, code, title: `${state} task`, state: { id: st.id, name: st.name, type: st.type }, updatedAt: '2026-11-12T16:00:00Z', assignees: assignees.map((a) => ({ kind: 'user', id: a, code: null })) };
    };
    const listed = [issue('is1', 'LUM-1', 'Needs you'), issue('is2', 'LUM-2', 'Waiting'), issue('is3', 'LUM-3', 'In progress'), issue('is4', 'LUM-4', 'Todo'), issue('is5', 'LUM-5', 'Backlog'), issue('is6', 'LUM-6', 'In review')];
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      calls.push(`${init?.method ?? 'GET'} ${p}${url.search}`);
      const one = /^\/issues\/([\w-]+)$/.exec(p)?.[1];
      const found = one ? listed.find((i) => i.code === one) : undefined;
      const body = p === '/captains' ? { items: [] }
        : p === '/issues' ? { items: listed, cursor: null }
        : p === '/users' ? { items: [{ id: 'u_mara', email: 'mara@example.com', firstName: 'Mara', lastName: 'Quinn' }] }
        : p === '/issue-states' ? { items: STATES }
        : found && init?.method === 'PATCH' ? { ...found, state: (({ id, name, type }) => ({ id, name, type }))(STATES.find((s) => s.id === JSON.parse(String(init.body)).stateId)!), updatedAt: '2026-11-12T18:00:00Z', description: '' }
        : found ? { ...found, description: '' }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const codes = async () => (await t.query(api.capy.issues, {})).map((r) => [r.code, r.state]).sort();

    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.filter((c) => c.startsWith('GET /issues?'))).toEqual(['GET /issues?assignee=me&status=open&limit=200']);
    expect(await codes()).toEqual([['LUM-1', 'Needs you'], ['LUM-2', 'Waiting'], ['LUM-3', 'In progress']]);
    expect((await t.query(api.capy.issueMeta, {})).name).toBe('Mara Quinn');

    await t.action(api.capy.setIssueState, { id: 'is3', code: 'LUM-3', stateId: 'st_wait' });
    expect(await codes()).toEqual([['LUM-1', 'Needs you'], ['LUM-2', 'Waiting'], ['LUM-3', 'Waiting']]);
    await t.action(api.capy.setIssueState, { id: 'is1', code: 'LUM-1', stateId: 'st_review' });
    expect(await codes()).toEqual([['LUM-2', 'Waiting'], ['LUM-3', 'Waiting']]);
    await t.action(api.capy.setIssueState, { id: 'is4', code: 'LUM-4', stateId: 'st_needs' });
    expect(await codes()).toEqual([['LUM-2', 'Waiting'], ['LUM-3', 'Waiting'], ['LUM-4', 'Needs you']]);
  });

  it('never lets a refresh that read Capy before your move undo it, on the way out or back in', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-14T10:00:00Z'));
    const t = await capyTest();
    const STATES = [['st_prog', 'In progress', 'open'], ['st_done', 'Done', 'closed']].map(([id, name, type]) => ({ id, name, type, icon: 'empty', color: 'gray', isDefault: id === 'st_done' }));
    let capyState = 'st_prog', updatedAt = '2026-11-14T09:00:00Z';
    const issue = () => {
      const st = STATES.find((s) => s.id === capyState)!;
      return { id: 'is1', code: 'LUM-7301', title: 'Design tool setup', state: { id: st.id, name: st.name, type: st.type }, updatedAt, assignees: [{ kind: 'user', id: 'u_mara' }] };
    };
    let hold: Promise<void> | null = null, reading: () => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      if (p === '/issues') {
        const listed = capyState === 'st_prog' ? [issue()] : [];
        reading();
        if (hold) await hold;
        return new Response(JSON.stringify({ items: listed, cursor: null }));
      }
      if (p === '/issues/LUM-7301' && init?.method === 'PATCH') {
        capyState = JSON.parse(String(init.body)).stateId;
        updatedAt = new Date(Date.now()).toISOString();
        return new Response(JSON.stringify({ ...issue(), description: 'x' }));
      }
      const body = p === '/captains' ? { items: [] } : p === '/users' ? { items: [{ id: 'u_mara', email: 'r@x', firstName: 'Mara', lastName: 'Quinn' }] } : p === '/issue-states' ? { items: STATES } : p === '/issues/LUM-7301' ? { ...issue(), description: 'x' } : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const stored = async () => (await t.query(api.capy.issues, {})).map((i) => [i.code, i.state]);
    const staleRefresh = async (during: () => Promise<unknown>) => {
      let release!: () => void;
      hold = new Promise((ok) => (release = ok));
      const read = new Promise<void>((ok) => (reading = ok));
      const refresh = t.action(api.capy.refreshFlight, {});
      await read;
      vi.advanceTimersByTime(1500);
      await during();
      vi.advanceTimersByTime(1500);
      hold = null;
      release();
      await refresh;
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    };

    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await stored()).toEqual([['LUM-7301', 'In progress']]);

    await staleRefresh(() => t.action(api.capy.setIssueState, { id: 'is1', code: 'LUM-7301', stateId: 'st_done' }));
    expect(capyState).toBe('st_done');
    expect(await stored()).toEqual([]);

    await staleRefresh(() => t.action(api.capy.setIssueState, { id: 'is1', code: 'LUM-7301', stateId: 'st_prog' }));
    expect(capyState).toBe('st_prog');
    expect(await stored()).toEqual([['LUM-7301', 'In progress']]);

    vi.advanceTimersByTime(20_000);
    capyState = 'st_done';
    updatedAt = new Date(Date.now()).toISOString();
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await stored()).toEqual([]);
  });

  it('says when your tasks couldn’t be read, and still stores what could be', async () => {
    vi.useFakeTimers();
    capy({ cap1: [thread('th_a', 'Kepler: in-flight panel', 'working')], cap2: [] });
    const t = await capyTest();
    expect(await t.action(api.capy.refreshFlight, {})).toBe('Couldn’t read your Capy tasks');
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await t.query(api.capy.flight, {})).map((r) => r.id)).toEqual(['th_a']);
  });
});

describe('In flight Done', () => {
  it('moves a Captain’s issue to Done through Capy and drops it from its Captain, then files it back under the Captain on undo', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-16T18:00:00Z'));
    const t = await capyTest();
    await t.run(async (ctx) => ctx.db.insert('crewIssues', { id: 'is2', code: 'ORB-412', title: 'Social loop', state: 'In review', at: 1, captainId: 'cap1', threads: ['th_a'] }));
    const STATES: Record<string, [string, string]> = { st_done: ['Done', 'closed'], st_rev: ['In review', 'open'] };
    const patched: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.replace('/api/v1', '') !== '/issues/ORB-412' || init?.method !== 'PATCH') return new Response('', { status: 500 });
      const stateId = JSON.parse(String(init.body)).stateId as string;
      patched.push(stateId);
      const [name, type] = STATES[stateId]!;
      return new Response(JSON.stringify({ id: 'is2', code: 'ORB-412', title: 'Social loop', state: { id: stateId, name, type }, updatedAt: new Date(Date.now()).toISOString(), assignees: [{ kind: 'thread', id: 'th_a' }], description: 'x' }));
    }));
    const stored = async () => (await t.query(api.capy.crewIssues, {})).map((r) => [r.code, r.state, r.captainId, r.threads.join()]);
    const crew = { captainId: 'cap1', threads: ['th_a'] };

    await t.action(api.capy.setIssueState, { id: 'is2', code: 'ORB-412', stateId: 'st_done', crew });
    expect(await stored()).toEqual([]);
    expect(await t.query(api.capy.issues, {})).toEqual([]);
    vi.advanceTimersByTime(1000);
    await t.action(api.capy.setIssueState, { id: 'is2', code: 'ORB-412', stateId: 'st_rev', crew });
    expect(await stored()).toEqual([['ORB-412', 'In review', 'cap1', 'th_a']]);
    expect(await t.query(api.capy.issues, {})).toEqual([]);
    expect(patched).toEqual(['st_done', 'st_rev']);
  });

  it('keeps a hide for every device, one per row, until undo shows the row again, and forgets hides older than 14 days', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-16T18:00:00Z'));
    const t = await capyTest();
    const hides = async () => (await t.query(api.capy.flightHides, {})).map((h) => [h.row, h.at, h.status]).sort();

    await t.mutation(api.capy.hideFlight, { row: 'th_a', at: 5, status: 'waiting' });
    await t.mutation(api.capy.hideFlight, { row: `${CANVAS}:ch1`, at: 7, status: 'working' });
    await t.mutation(api.capy.hideFlight, { row: 'th_a', at: 9, status: 'working' });
    expect(await hides()).toEqual([[`${CANVAS}:ch1`, 7, 'working'], ['th_a', 9, 'working']]);

    await t.mutation(api.capy.showFlight, { row: 'th_a' });
    expect(await hides()).toEqual([[`${CANVAS}:ch1`, 7, 'working']]);

    vi.advanceTimersByTime(15 * 24 * 3_600_000);
    await t.mutation(api.capy.hideFlight, { row: 'th_b', at: 1, status: 'waiting' });
    expect(await hides()).toEqual([['th_b', 1, 'waiting']]);
  });

  it('keeps a crew thread’s hide while it stays in flight, however much it does, and drops it once the thread leaves, so its next run shows', async () => {
    vi.useFakeTimers();
    const t = await capyTest();
    const crews: Record<string, object[] | null> = { cap1: [thread('th_a', 'Kepler: in-flight panel', 'working'), thread('th_b', 'Kepler: focus mode', 'working')], cap2: [] };
    capy(crews);
    const hides = async () => (await t.query(api.capy.flightHides, {})).map((h) => h.row).sort();
    await t.action(api.capy.refreshFlight, {});
    await t.mutation(api.capy.hideFlight, { row: 'th_a', at: 1, status: 'working' });
    await t.mutation(api.capy.hideFlight, { row: 'th_b', at: 1, status: 'working' });
    await t.mutation(api.capy.hideFlight, { row: `${CANVAS}:ch1`, at: 7, status: 'working' });

    crews.cap1 = [{ ...thread('th_a', 'Kepler: in-flight panel', 'working'), lastActivityAt: '2026-11-11T17:09:00Z' }, thread('th_b', 'Kepler: focus mode', 'idle')];
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await hides()).toEqual([`${CANVAS}:ch1`, 'th_a']);
  });
});

describe('In flight crew issues, only while active', () => {
  it('reads whether an In review crew issue has an open pull request once per version, only when nothing else lists it, and keeps what it read when Capy fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-16T19:00:00Z'));
    const t = await capyTest();
    const crews: Record<string, object[] | null> = { cap1: [thread('th_a', 'Review loop', 'idle'), thread('th_w', 'Live one', 'working')], cap2: [] };
    const issue = (id: string, updatedAt: string, threadId: string) => ({ id, code: id.toUpperCase(), title: id, state: { id: 'st_rev', name: 'In review', type: 'open' }, updatedAt, assignees: [{ kind: 'thread', id: threadId }] });
    let issues = [issue('is1', '2026-11-16T18:00:00Z', 'th_a'), issue('is2', '2026-11-16T18:00:00Z', 'th_w'), issue('is3', '2026-11-12T18:00:00Z', 'th_a')];
    let prs: { state: string }[] | null = [{ state: 'merged' }, { state: 'open' }];
    const detail: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      const crew = /^\/captains\/(\w+)\/crew$/.exec(p)?.[1];
      const who = url.searchParams.getAll('assignee');
      const one = /^\/issues\/([A-Z0-9-]+)$/.exec(p)?.[1];
      if (one) detail.push(one);
      const body = p === '/captains' ? { items: [cap('cap1', 'Halcyon', 2), cap('cap2', 'Bramble', 0)] }
        : crew ? (crews[crew] ? { items: crews[crew] } : null)
        : p === '/issues' && who.length && !who.includes('me') ? { items: issues.filter((i) => i.assignees.some((a) => who.includes(a.id))), cursor: null }
        : p === '/issues' ? { items: [], cursor: null }
        : one && prs ? { ...issues.find((i) => i.code === one), description: '', pullRequests: prs.map((x, n) => ({ repoFullName: 'acme/app', number: n + 1, ...x })) }
        : p.endsWith('/messages') ? { items: [] }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const refresh = async () => {
      await t.action(api.capy.refreshFlight, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    };
    const stored = async () => (await t.query(api.capy.crewIssues, {})).map((r) => [r.code, r.prOpen ?? null]).sort();

    await refresh();
    expect(detail).toEqual(['IS1']);
    expect(await stored()).toEqual([['IS1', true], ['IS2', null], ['IS3', null]]);
    expect((await t.query(api.capy.flight, {})).map((r) => r.id)).toEqual(['th_w']);

    await refresh();
    expect(detail).toEqual(['IS1']);

    issues = issues.map((i) => (i.id === 'is1' ? issue('is1', '2026-11-16T18:30:00Z', 'th_a') : i));
    prs = [{ state: 'merged' }];
    await refresh();
    expect(detail).toEqual(['IS1', 'IS1']);
    expect(await stored()).toEqual([['IS1', false], ['IS2', null], ['IS3', null]]);

    issues = issues.map((i) => (i.id === 'is1' ? issue('is1', '2026-11-16T18:45:00Z', 'th_a') : i));
    prs = null;
    await refresh();
    expect(detail).toEqual(['IS1', 'IS1', 'IS1']);
    expect(await stored()).toEqual([['IS1', false], ['IS2', null], ['IS3', null]]);
  });
});

describe('In flight recreation threads outside every crew', () => {
  it('files the open sub-issues of a Captain’s issues assigned to threads in no crew under that Captain, each with its live thread, and lists a thread once it joins the crew only once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-16T21:35:00Z'));
    const t = await capyTest();
    const crews: Record<string, object[] | null> = { cap_rec: [] };
    const issue = (id: string, state: string, type: string, who: string, extra: object = {}) => ({ id, code: id.toUpperCase().replace('ORB', 'ORB-'), title: `${id} title`, state: { id: `st_${state}`, name: state, type }, updatedAt: '2026-11-16T20:40:00Z', assignees: [{ kind: 'thread', id: who, code: null }], subIssueCount: 0, closedSubIssueCount: 0, parentId: null, ...extra });
    const listed = [issue('orb700', 'In progress', 'open', 'cap_rec', { subIssueCount: 7, closedSubIssueCount: 5 }), issue('orb720', 'In progress', 'open', 'cap_rec', { subIssueCount: 8, closedSubIssueCount: 5 })];
    const subs: Record<string, object[]> = {
      'ORB-700': [issue('orb701', 'In progress', 'open', 'th_r01', { parentId: 'orb700' }), issue('orb702', 'Canceled', 'closed', 'th_r02', { parentId: 'orb700' }), issue('orb703', 'In progress', 'open', 'th_r03', { parentId: 'orb700' }), issue('orb704', 'Done', 'closed', 'th_r04', { parentId: 'orb700' })],
      'ORB-720': [issue('orb724', 'Backlog', 'open', 'th_r15', { parentId: 'orb720' }), issue('orb725', 'In progress', 'open', 'th_r16', { parentId: 'orb720' }), issue('orb726', 'Done', 'closed', 'th_r17', { parentId: 'orb720' }), issue('orb728', 'In progress', 'open', 'th_r19', { parentId: 'orb720' })],
    };
    const status: Record<string, string> = { th_r01: 'waiting', th_r03: 'working', th_r15: 'idle', th_r16: 'working', th_r19: 'waiting' };
    const calls: string[] = [];
    let captains = [cap('cap_rec', 'Recreations', 0)];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      calls.push(p);
      const crew = /^\/captains\/(\w+)\/crew$/.exec(p)?.[1];
      const one = /^\/issues\/([A-Z0-9-]+)$/.exec(p)?.[1];
      const th = /^\/threads\/(\w+)$/.exec(p)?.[1];
      const who = url.searchParams.getAll('assignee');
      const all = [...listed, ...Object.values(subs).flat()] as { assignees: { id: string }[] }[];
      const body = p === '/captains' ? { items: captains }
        : crew ? (crews[crew] ? { items: crews[crew] } : null)
        : p === '/issues' && who.length && !who.includes('me') ? { items: all.filter((i) => i.assignees.some((a) => who.includes(a.id))), cursor: null }
        : p === '/issues' ? { items: [], cursor: null }
        : one ? { ...listed.find((i) => i.code === one), description: '', pullRequests: [], subIssues: subs[one] ?? [] }
        : th ? { ...thread(th, `${th} title`, status[th]!), queuedAt: null }
        : p.endsWith('/messages') ? { items: [] }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const refresh = async () => {
      calls.length = 0;
      await t.action(api.capy.refreshFlight, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    };
    const shown = async () => flightGroups(await t.query(api.capy.captains, {}), await t.query(api.capy.flight, {}), [], Date.now(), [], null, await t.query(api.capy.crewIssues, {})).map((g) => [g.name, g.rows.map((r) => [r.issue?.code ?? r.key, r.status])]);

    await refresh();
    expect(calls.filter((c) => c.startsWith('/issues/')).sort()).toEqual(['/issues/ORB-700', '/issues/ORB-720']);
    expect(calls.filter((c) => /^\/threads\/\w+$/.test(c)).sort()).toEqual(['/threads/th_r01', '/threads/th_r03', '/threads/th_r15', '/threads/th_r16', '/threads/th_r19']);
    expect((await t.query(api.capy.crewIssues, {})).map((r) => [r.code, r.captainId, r.threads.join(), r.parent ?? null]).sort()).toEqual([
      ['ORB-700', 'cap_rec', '', null], ['ORB-701', 'cap_rec', 'th_r01', 'orb700'], ['ORB-703', 'cap_rec', 'th_r03', 'orb700'],
      ['ORB-720', 'cap_rec', '', null], ['ORB-725', 'cap_rec', 'th_r16', 'orb720'], ['ORB-728', 'cap_rec', 'th_r19', 'orb720'],
    ]);
    expect((await t.query(api.capy.flight, {})).map((r) => [r.id, r.captainId, r.status]).sort()).toEqual([['th_r03', 'cap_rec', 'working'], ['th_r16', 'cap_rec', 'working']]);
    expect(await shown()).toEqual([['Recreations', [['ORB-703', 'working'], ['ORB-725', 'working'], ['ORB-701', 'open'], ['ORB-728', 'open']]]]);

    status.th_r15 = 'working';
    await refresh();
    expect(await shown()).toEqual([['Recreations', [['ORB-703', 'working'], ['ORB-725', 'working'], ['th_r15', 'working'], ['ORB-701', 'open'], ['ORB-728', 'open']]]]);

    captains = [cap('cap_rec', 'Recreations', 1)];
    crews.cap_rec = [thread('th_r16', 'Card carousel debug tool', 'working')];
    await refresh();
    expect(calls).not.toContain('/threads/th_r16');
    expect((await t.query(api.capy.flight, {})).filter((r) => r.id === 'th_r16')).toHaveLength(1);
    expect((await t.query(api.capy.crewIssues, {})).find((r) => r.code === 'ORB-725')!.threads).toEqual(['th_r16']);
    expect((await shown())[0]![1]).toEqual([['ORB-703', 'working'], ['ORB-725', 'working'], ['th_r15', 'working'], ['ORB-701', 'open'], ['ORB-728', 'open']]);
  });
});

describe('in flight: crew threads resting on their own wake', () => {
  it('labels each with what it waits on, read once per park, and leaves out idle, failed, archived and long-parked ones', async () => {
    vi.useFakeTimers();
    const NOW = Date.parse('2026-11-17T22:20:00Z'), iso = (ago: number) => new Date(NOW - ago * 60_000).toISOString();
    vi.setSystemTime(NOW);
    const t = await capyTest();
    const crewThread = (id: string, status: string, ago: number, extra: object = {}) => ({ ...thread(id, id, status), lastActivityAt: iso(ago), ...extra });
    let crew = [
      crewThread('th_film', 'waiting', 2), crewThread('th_sub', 'waiting', 5), crewThread('th_ci', 'waiting', 9), crewThread('th_idle', 'idle', 1), crewThread('th_fail', 'failed', 1),
      crewThread('th_arch', 'waiting', 1, { archived: true }), crewThread('th_timer', 'waiting', 25 * 60), crewThread('th_q', 'idle', 1, { queuedAt: iso(1) }),
    ];
    const transcripts: Record<string, object[]> = {
      th_film: [{ id: 'U', source: 'user', text: 'Re-render film C.', createdAt: iso(60) }, { id: 'x1', source: 'tool', tool: 'execute', text: '', createdAt: iso(3) }, { id: 'w1', source: 'tool', tool: 'wait', text: 'Waiting for the debug render to finish', createdAt: iso(2) }],
      th_sub: [{ id: 'U', source: 'user', text: 'Split the audit.', createdAt: iso(60) }, { id: 'a1', source: 'assistant', text: 'Three subagents are on it.', createdAt: iso(5) }],
      th_ci: [{ id: 'U', source: 'user', text: 'Fix the retry.', createdAt: iso(60) }, { id: 'e1', source: 'tool', tool: 'end_turn', text: 'PR #12 is up; waiting for CI.', createdAt: iso(9) }],
    };
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      calls.push(p + url.search);
      const id = /^\/threads\/(\w+)\//.exec(p)?.[1] ?? '';
      const body = p === '/captains' ? { items: [cap('cap1', 'Halcyon', crew.length)] }
        : p === '/captains/cap1/crew' ? { items: crew }
        : p === '/issues' ? { items: [], cursor: null }
        : p.endsWith('/subagents') ? { items: id === 'th_sub' ? [{ status: 'working' }, { status: 'waiting' }, { status: 'done' }, { status: 'working', archived: true }] : [], cursor: null }
        : p.endsWith('/messages') ? { items: url.searchParams.get('before') ? (transcripts[id] ?? []) : [{ id: 'U', source: 'user', text: 'Build it.', createdAt: iso(60) }] }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 500 });
    }));
    const reasonReads = () => calls.filter((c) => c.includes('before=') || c.includes('/subagents')).sort();
    const stored = async () => (await t.query(api.capy.flight, {})).map((r) => [r.id, r.status, r.queued ? 'queued' : r.reason ?? '']).sort();

    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await stored()).toEqual([['th_ci', 'waiting', 'Waiting on CI'], ['th_film', 'waiting', 'Waiting for the debug render to finish'], ['th_q', 'waiting', 'queued'], ['th_sub', 'waiting', 'Waiting on 2 subagents']]);
    expect(reasonReads()).toEqual(['/threads/th_ci/messages?limit=30&before=7ZZZZZZZZZZZZZZZZZZZZZZZZZ', '/threads/th_ci/subagents?limit=100', '/threads/th_film/messages?limit=30&before=7ZZZZZZZZZZZZZZZZZZZZZZZZZ', '/threads/th_sub/messages?limit=30&before=7ZZZZZZZZZZZZZZZZZZZZZZZZZ', '/threads/th_sub/subagents?limit=100']);
    const groups = flightGroups(await t.query(api.capy.captains, {}), await t.query(api.agents.flight, {}), [], NOW);
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.wait)])).toEqual([['Halcyon', ['Queued to start', 'Waiting for the debug render to finish', 'Waiting on 2 subagents', 'Waiting on CI']]]);

    calls.length = 0;
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reasonReads()).toEqual([]);

    calls.length = 0;
    crew = crew.map((c) => (c.id === 'th_film' ? { ...c, status: 'working', lastActivityAt: iso(0) } : c));
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await stored())[1]).toEqual(['th_film', 'working', '']);
    expect(reasonReads()).toEqual([]);

    vi.setSystemTime(NOW + 60_000);
    crew = crew.map((c) => (c.id === 'th_film' ? { ...c, status: 'waiting', lastActivityAt: new Date(NOW + 30_000).toISOString() } : c));
    transcripts.th_film = [...transcripts.th_film!, { id: 'w2', source: 'tool', tool: 'wait', text: 'Waiting for the re-render with direct capture', createdAt: new Date(NOW + 30_000).toISOString() }];
    await t.action(api.capy.refreshFlight, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await stored())[1]).toEqual(['th_film', 'waiting', 'Waiting for the re-render with direct capture']);
    expect(reasonReads()).toEqual(['/threads/th_film/messages?limit=30&before=7ZZZZZZZZZZZZZZZZZZZZZZZZZ']);
  });
});
