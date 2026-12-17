/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { captainWord, faceColor, sendLanded } from '../src/shared/captains';
import { sealedBefore } from './sealed.fixture';
import { CANVAS_NAME } from '../src/shared/canvasAgent';

const modules = import.meta.glob('./**/*.ts');

/** A deployment with Capy connected in Settings → Agents, under the key the fake Capy here expects. */
async function capyTest() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret: await sealedBefore('capy-test'), status: 'active', createdAt: 0, updatedAt: 0 }));
  return t;
}

const items = [
  { id: 'm1', source: 'user', text: 'what are you working on', authorName: 'Mara Quinn', sender: null, createdAt: '2026-10-21T17:00:00Z' },
  { id: 'm2', source: 'user', text: 'Heads-up from ORB-16 on the deploy guard.', authorName: null, sender: { id: 'jam_peer', relation: 'peer' }, createdAt: '2026-10-21T17:01:00Z' },
  { id: 'm3', source: 'assistant', text: 'Thanks, noted.', createdAt: '2026-10-21T17:02:00Z' },
  { id: 'toolu_1', source: 'tool', tool: 'clarify_questions', text: '', createdAt: '2026-10-21T17:03:00Z' },
  { id: 'm3b', source: 'user', text: 'Bramble here.', authorName: null, sender: { id: 'jam_peer', relation: 'peer' }, createdAt: '2026-10-21T17:03:30Z' },
  { id: 'm4', source: 'user', text: '**Q:** How should we restart?\n**A:** Wait, then restart once', authorName: 'Mara Quinn', sender: null, createdAt: '2026-10-21T17:04:00Z' },
];

function capy(crew: object[] = []) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.pathname);
    const p = url.pathname.replace('/api/v1', '');
    const body = p === '/captains/cap1' ? { id: 'cap1', name: 'Halcyon', authorId: 'u', status: 'idle', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: '2026-10-21T17:04:00Z' }
      : p.endsWith('/digest') ? { markdown: '' }
      : p.endsWith('/crew') ? { items: crew }
      : p.endsWith('/messages') ? { items }
      : p === '/threads/jam_peer' ? { id: 'jam_peer', title: `New ${CANVAS_NAME} chat from Kepler` }
      : null;
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('captain view', () => {
  it('draws only your own messages as yours, names agent senders, and reads a clarify answer as question and answer', async () => {
    const t = await capyTest();
    const calls = capy();
    const view = await t.action(api.capy.view, { id: 'cap1' });
    expect(view.messages).toEqual([
      { id: 'm1', mine: true, text: 'what are you working on', at: Date.parse('2026-10-21T17:00:00Z') },
      { id: 'm2', mine: false, from: `New ${CANVAS_NAME} chat from Kepler → Halcyon`, sender: { name: `New ${CANVAS_NAME} chat from Kepler`, color: faceColor('jam_peer') }, senderId: 'jam_peer', text: 'Heads-up from ORB-16 on the deploy guard.', at: Date.parse('2026-10-21T17:01:00Z') },
      { id: 'm3', mine: false, text: 'Thanks, noted.', at: Date.parse('2026-10-21T17:02:00Z') },
      { id: 'm3b', mine: false, from: `New ${CANVAS_NAME} chat from Kepler → Halcyon`, sender: { name: `New ${CANVAS_NAME} chat from Kepler`, color: faceColor('jam_peer') }, senderId: 'jam_peer', text: 'Bramble here.', at: Date.parse('2026-10-21T17:03:30Z') },
      { id: 'm4', mine: true, qa: [{ q: 'How should we restart?', a: 'Wait, then restart once' }], text: '**Q:** How should we restart?\n**A:** Wait, then restart once', at: Date.parse('2026-10-21T17:04:00Z') },
    ]);
    expect(calls.filter((c) => c.endsWith('/threads/jam_peer'))).toHaveLength(1);
    await t.action(api.capy.view, { id: 'cap1' });
    expect(calls.filter((c) => c.endsWith('/threads/jam_peer'))).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith('/captains/jam_peer'))).toHaveLength(1);
  });

  it('gives a Captain sender its own avatar: yours from the stored list, any other read from Capy once', async () => {
    const t = await capyTest();
    const calls = capy();
    const peerCaptain = { id: 'jam_peer', name: 'Bramble', authorId: 'u', status: 'working', archived: false, member: false, needsYou: false, crewNeedsYou: 0, crewCount: 19, hasUnreads: false, lastActivityAt: '2026-10-21T17:04:00Z', avatar: { kind: 'preset', value: 'capy-avatar-3', background: '#AAA344', image: 'https://api.capy.ai/pr-assets/bramble' } };
    const inner = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/captains/jam_peer')) {
        calls.push('/captains/jam_peer');
        return new Response(JSON.stringify(peerCaptain), { status: 200 });
      }
      return inner(input, init);
    }));
    const first = await t.action(api.capy.view, { id: 'cap1' });
    expect(first.messages[1]).toMatchObject({ from: 'Bramble → Halcyon', sender: { name: 'Bramble', color: '#AAA344', avatar: { image: 'https://api.capy.ai/pr-assets/bramble' } } });
    await t.action(api.capy.view, { id: 'cap1' });
    expect(calls.filter((c) => c.endsWith('/captains/jam_peer'))).toHaveLength(1);
    expect(calls.filter((c) => c.endsWith('/threads/jam_peer'))).toHaveLength(0);
    await t.run(async (ctx) => {
      await ctx.db.insert('captains', { id: 'jam_peer', name: 'Bramble', color: '#123456', avatar: { emoji: '⚙️' }, status: 'working', needsYou: false, crewNeedsYou: 0, crewCount: 19, unread: false, lastActivityAt: 0 });
    });
    const later = await t.action(api.capy.view, { id: 'cap1' });
    expect(later.messages[1]!.sender).toEqual({ name: 'Bramble', color: '#123456', avatar: { emoji: '⚙️' } });
  });

  it('lists the crew threads still running as what the Captain waits on, apart from the ones asking you', async () => {
    const t = await capyTest();
    capy([
      { id: 'j43', title: 'Phone: collapsible subtasks', status: 'working', archived: false, needsYou: false },
      { id: 'j44', title: 'Needs a pick', status: 'waiting', archived: false, needsYou: true, mentionCount: 1 },
      { id: 'j41', title: 'Done', status: 'idle', archived: false, needsYou: false },
      { id: 'j40', title: 'Archived', status: 'working', archived: true, needsYou: false },
    ]);
    const view = await t.action(api.capy.view, { id: 'cap1' });
    expect(view.waitingOn).toEqual([{ id: 'j43', title: 'Phone: collapsible subtasks' }, { id: 'j44', title: 'Needs a pick' }]);
    expect(view.crew).toEqual([{ id: 'j44', title: 'Needs a pick' }]);
  });
});

describe('captain attachments', () => {
  function capyFiles(keyed = false) {
    const posts: { path: string; body: any }[] = [];
    const listed = [
      { id: 'p1', source: 'user', text: '', authorName: 'Mara Quinn', sender: null, createdAt: '2026-10-21T17:00:00Z', attachments: [{ file: { fileId: 'f1', name: 'shot.png', mediaType: 'image/png', sizeBytes: 10 } }] },
      { id: 'p2', source: 'user', text: 'see clip', authorName: 'Mara Quinn', sender: null, createdAt: '2026-10-21T17:01:00Z', attachments: [{ file: { fileId: 'f2', name: 'clip.mov', mediaType: 'video/quicktime', sizeBytes: 10 } }] },
    ];
    if (keyed) listed.push({ id: 'p3', source: 'user', text: 'Ship it, as written', authorName: 'Mara Quinn', sender: null, createdAt: '2026-10-21T17:02:00Z', clientKey: 'k-ship', attachments: [] } as (typeof listed)[number]);
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push({ path: p, body });
        if (p === '/files') return new Response(JSON.stringify({ targets: [{ fileId: 'file_9', url: 'https://uploads.capy.ai/put?sig=1', expiresAt: '2026-10-21T18:00:00Z' }] }), { status: 200 });
        return new Response(JSON.stringify({ id: 'msg' }), { status: 200 });
      }
      const body = p === '/captains/cap1' ? { id: 'cap1', name: 'Halcyon', authorId: 'u', status: 'idle', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: '2026-10-21T17:04:00Z' }
        : p.endsWith('/digest') ? { markdown: '' }
        : p.endsWith('/crew') ? { items: [] }
        : p.endsWith('/messages') ? { items: listed }
        : p === '/threads/cap1/attachments/f2/download' ? { url: 'https://files.capy.ai/f2?sig=1', expiresAt: '2026-10-21T18:00:00Z' }
        : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
    }));
    return posts;
  }

  it('reserves a file in Capy and sends its id with the message, never the bytes', async () => {
    const t = await capyTest();
    const posts = capyFiles();
    const target = await t.action(api.capy.upload, { name: 'shot.png', mediaType: 'image/png', sizeBytes: 2048 });
    expect(target).toEqual({ fileId: 'file_9', url: 'https://uploads.capy.ai/put?sig=1', expiresAt: '2026-10-21T18:00:00Z' });
    expect(posts[0]).toEqual({ path: '/files', body: { files: [{ name: 'shot.png', mediaType: 'image/png', sizeBytes: 2048 }] } });
    await t.action(api.capy.send, { id: 'cap1', text: ' look ', clientKey: 'k1', files: [{ fileId: 'file_9', name: 'shot.png' }] });
    expect(posts[1]).toEqual({ path: '/threads/cap1/message', body: { text: 'look', delivery: 'steer', clientKey: 'k1', files: [{ fileId: 'file_9', name: 'shot.png' }] } });
    await t.action(api.capy.send, { id: 'cap1', text: '', clientKey: 'k2', files: [{ fileId: 'file_9', name: 'shot.png' }] });
    expect(posts[2]!.body).toMatchObject({ text: '', files: [{ fileId: 'file_9' }] });
    await expect(t.action(api.capy.send, { id: 'cap1', text: ' ', clientKey: 'k3' })).rejects.toThrow(/Write something/);
  });

  it('sends the picked model with the message, and nothing extra without one', async () => {
    const t = await capyTest();
    const posts = capyFiles();
    await t.action(api.capy.send, { id: 'cap1', text: 'go', clientKey: 'k1', model: { modelId: 'openai/gpt-6.2-sol', reasoningMode: 'high', modes: { fast: true } } });
    await t.action(api.capy.send, { id: 'cap1', text: 'go', clientKey: 'k2' });
    expect(posts.map((p) => p.body)).toEqual([
      { text: 'go', delivery: 'steer', clientKey: 'k1', model: { modelId: 'openai/gpt-6.2-sol', reasoningMode: 'high', modes: { fast: true } } },
      { text: 'go', delivery: 'steer', clientKey: 'k2' },
    ]);
  });

  it('refuses only what Capy wouldn’t take before asking it: over 250 MB, or empty', async () => {
    const t = await capyTest();
    const posts = capyFiles();
    await expect(t.action(api.capy.upload, { name: 'big.mov', mediaType: 'video/quicktime', sizeBytes: 250 * 1024 * 1024 + 1 })).rejects.toThrow(/over the 250 MB limit/);
    await expect(t.action(api.capy.upload, { name: 'empty.txt', mediaType: 'text/plain', sizeBytes: 0 })).rejects.toThrow(/empty/);
    expect(posts).toEqual([]);
  });

  it('reserves any kind of file, typed by its extension when the system gave none', async () => {
    const t = await capyTest();
    const posts = capyFiles();
    await t.action(api.capy.upload, { name: 'notes.txt', mediaType: 'text/plain', sizeBytes: 5 });
    await t.action(api.capy.upload, { name: 'Q3 plan.docx', mediaType: '', sizeBytes: 48_000 });
    await t.action(api.capy.upload, { name: 'export.bin', mediaType: 'application/octet-stream', sizeBytes: 9 });
    expect(posts.map((p) => (p.body as { files: unknown[] }).files[0])).toEqual([
      { name: 'notes.txt', mediaType: 'text/plain', sizeBytes: 5 },
      { name: 'Q3 plan.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 48_000 },
      { name: 'export.bin', mediaType: 'application/octet-stream', sizeBytes: 9 },
    ]);
  });

  it('shows your messages’ files, including one sent with no text', async () => {
    const t = await capyTest();
    capyFiles();
    const view = await t.action(api.capy.view, { id: 'cap1' });
    expect(view.messages).toEqual([
      { id: 'p1', mine: true, text: '', at: Date.parse('2026-10-21T17:00:00Z'), files: [{ name: 'shot.png', mediaType: 'image/png', fileId: 'f1' }] },
      { id: 'p2', mine: true, text: 'see clip', at: Date.parse('2026-10-21T17:01:00Z'), files: [{ name: 'clip.mov', mediaType: 'video/quicktime', fileId: 'f2' }] },
    ]);
  });

  it('links a sent file for the lightbox through Capy’s download endpoint', async () => {
    const t = await capyTest();
    capyFiles();
    expect(await t.action(api.capy.fileUrl, { id: 'cap1', fileId: 'f2' })).toEqual({ url: 'https://files.capy.ai/f2?sig=1', expiresAt: '2026-10-21T18:00:00Z' });
    await expect(t.action(api.capy.fileUrl, { id: 'cap1', fileId: '../captains' })).rejects.toThrow(/isn’t one Capy knows/);
  });

  it('knows a sent message by its clientKey even when Capy keeps different text', async () => {
    const t = await capyTest();
    capyFiles(true);
    const view = await t.action(api.capy.view, { id: 'cap1', landing: { text: 'Ship it', before: [], key: 'k-ship' } });
    expect(view.messages.at(-1)).toMatchObject({ id: 'p3', mine: true, key: 'k-ship' });
    expect(sendLanded({ text: 'Ship it', before: ['p1', 'p2'], key: 'k-ship' }, view.messages)).toBe(true);
    expect(sendLanded({ text: 'Ship it', before: ['p1', 'p2'], key: 'k-other' }, view.messages)).toBe(false);
  });
});

describe('projects', () => {
  it("lists Capy's projects by id and name, for project drive links", async () => {
    const t = await capyTest();
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const p = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname.replace('/api/v1', '');
      calls.push(p);
      return new Response(JSON.stringify({ items: [{ id: 'proj_1', name: 'Lumen Site', description: null, code: 'LUM', visibility: 'org', repos: [], createdAt: '', updatedAt: '' }] }), { status: 200 });
    }));
    expect(await t.action(api.capy.projects, {})).toEqual([{ id: 'proj_1', name: 'Lumen Site' }]);
    expect(calls).toEqual(['/projects']);
  });
});

describe('resolveCode', () => {
  function capyCodes() {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const p = url.pathname.replace('/api/v1', '');
      calls.push(p);
      if (p === '/issues/BUSY-1') return new Response(JSON.stringify({ _tag: 'capy/RateLimited' }), { status: 429 });
      const body = p === '/issues/LUM-7302' ? { id: 'iss_1', code: 'LUM-7302', title: 'Links 404' }
        : p === '/threads/ORB-4' ? { id: 'jam_01KCAPTAIN', title: 'Halcyon' }
        : null;
      return new Response(body ? JSON.stringify(body) : JSON.stringify({ _tag: p.startsWith('/issues') ? 'capy/IssueNotFound' : 'capy/ThreadNotFound' }), { status: body ? 200 : 404 });
    }));
    return calls;
  }

  it('finds an issue by its code, else a thread’s jam id, else nothing', async () => {
    const t = await capyTest();
    const calls = capyCodes();
    expect(await t.action(api.capy.resolveCode, { code: 'LUM-7302' })).toEqual({ issue: 'LUM-7302' });
    expect(await t.action(api.capy.resolveCode, { code: 'ORB-4' })).toEqual({ thread: 'jam_01KCAPTAIN' });
    expect(await t.action(api.capy.resolveCode, { code: 'ZZZ-9' })).toBeNull();
    expect(calls).toEqual(['/issues/LUM-7302', '/issues/ORB-4', '/threads/ORB-4', '/issues/ZZZ-9', '/threads/ZZZ-9']);
  });

  it('asks nothing for what isn’t a code, and passes on Capy failing so the app asks again later', async () => {
    const t = await capyTest();
    const calls = capyCodes();
    expect(await t.action(api.capy.resolveCode, { code: '../captains' })).toBeNull();
    expect(calls).toEqual([]);
    await expect(t.action(api.capy.resolveCode, { code: 'BUSY-1' })).rejects.toThrow(/429/);
  });
});

describe('captain status words', () => {
  it('gives the Mac each Captain’s own Capy status from agentThreads, Queued included, with no transcript reads', async () => {
    const t = await capyTest();
    const calls: string[] = [];
    const listed = [
      { id: 'cap1', name: 'Halcyon', status: 'working', queuedAt: null },
      { id: 'cap2', name: 'Bramble', status: 'waiting', queuedAt: null },
      { id: 'cap3', name: 'Juniper', status: 'idle', queuedAt: null },
      { id: 'cap4', name: 'Quill', status: 'waiting', queuedAt: '2026-11-18T21:00:00Z' },
      { id: 'cap5', name: 'Sorrel', status: 'failed', queuedAt: null },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push(url.pathname);
      const body = url.pathname.replace('/api/v1', '') === '/captains' ? { items: listed.map((c) => ({ authorId: 'u', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 3, hasUnreads: false, lastActivityAt: '2026-11-18T21:00:00Z', ...c })) } : null;
      return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
    }));
    await t.action(api.capy.list, {});
    const mac = await t.query(api.agents.captains, {});
    expect(Object.fromEntries(mac.map((c) => [c.name, captainWord(c)]))).toEqual({ Halcyon: 'Working', Bramble: 'Waiting', Juniper: 'Idle', Quill: 'Queued', Sorrel: 'Idle' });
    expect(mac).toEqual(await t.query(api.capy.captains, {}));
    expect(calls.filter((c) => c.endsWith('/messages'))).toEqual([]);
  });
});
