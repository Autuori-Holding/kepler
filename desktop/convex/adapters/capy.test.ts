import { afterEach, describe, expect, it, vi } from 'vitest';
import { capyAdapter, type CapyConn } from './capy';

type Call = { method: string; path: string; body: unknown; auth: string | null };

function fake(bodies: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace('/api/v1', '');
    calls.push({ method: init.method ?? 'GET', path: path + url.search, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get('Authorization') });
    const body = bodies[path];
    return new Response(body === undefined ? '' : JSON.stringify(body), { status: body === undefined ? 404 : 200 });
  }));
  return calls;
}

const conn = (): CapyConn => ({ id: 'capy', kind: 'capy', label: 'Capy', config: {}, secret: 'capy-test' });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('capy adapter', () => {
  it('sends the key with a time limit and never after a redirect', async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string, init: RequestInit) => (seen.push(init), new Response('', { status: 307, headers: { location: 'https://elsewhere.example/captains' } }))));
    await expect(capyAdapter.sync(conn())).rejects.toThrow('Capy answered with a redirect, which Kepler doesn’t follow');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ redirect: 'manual' });
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses to call Capy without a key', async () => {
    const calls = fake({});
    await expect(capyAdapter.sync({ id: 'capy', kind: 'capy', label: 'Capy', config: {} })).rejects.toThrow('Capy isn’t connected yet');
    expect(calls).toEqual([]);
  });

  it('offers crews, work items, questions and needs-you, and no start or cancel yet', () => {
    expect(capyAdapter.capabilities({})).toEqual({ start: false, attachments: true, media: true, questions: true, needsYou: true, crew: true, workItems: true, cancel: false });
  });

  it('syncs your Captains as threads with their full state, leaving out archived ones and ones you are not in', async () => {
    const calls = fake({
      '/captains': {
        items: [
          { id: 'cap1', name: 'Quill Keeper', authorId: 'u', status: 'waiting', archived: false, member: true, needsYou: true, ask: { kind: 'conversation', text: 'Ship #12?' }, crewNeedsYou: 0, crewCount: 2, hasUnreads: true, lastActivityAt: '2026-11-15T10:00:00Z', avatar: { kind: 'emoji', value: '🦫', background: '#4471D0' } },
          { id: 'cap2', title: 'Old one', authorId: 'u', status: 'idle', archived: true, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: '2026-11-01T10:00:00Z' },
          { id: 'cap3', name: 'Someone else', authorId: 'v', status: 'working', archived: false, member: false, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: '2026-11-15T09:00:00Z' },
          { id: 'cap4', authorId: 'u', status: 'mystery', archived: false, member: true, needsYou: false, crewNeedsYou: 0, crewCount: 0, hasUnreads: false, lastActivityAt: 'not a date' },
        ],
      },
    });
    const { threads, events } = await capyAdapter.sync(conn());
    expect(calls).toEqual([{ method: 'GET', path: '/captains', body: undefined, auth: 'Bearer capy-test' }]);
    expect(events).toEqual([]);
    expect(threads).toEqual([
      { externalId: 'cap1', title: 'Quill Keeper', status: 'waiting', needsYou: true, ask: 'Ship #12?', unread: true, lastActivityAt: Date.parse('2026-11-15T10:00:00Z'), avatar: { emoji: '🦫' }, color: '#4471D0' },
      { externalId: 'cap4', title: 'Captain', status: 'idle', needsYou: false, unread: false, lastActivityAt: 0, avatar: { image: 'https://capy.ai/avatars/capy-avatar-1.png' }, color: '#5AAB6B' },
    ]);
  });

  it('reads a transcript as events: yours, the agent’s and other agents’ messages with files and clientKey, without tool rows', async () => {
    const calls = fake({
      '/threads/cap1/messages': {
        beforeCursor: '01KA0000000000000000000000',
        items: [
          { id: '01KA0000000000000000000001', source: 'user', text: 'Hi', clientKey: 'k1', createdAt: '2026-11-15T10:00:00Z', attachments: [{ file: { fileId: 'f1', name: 'shot.png', mediaType: 'image/png' } }, { file: { name: 'no-id.txt' } }] },
          { id: 'toolu_1', source: 'tool', tool: 'clarify_questions', text: '', createdAt: '2026-11-15T10:00:01Z' },
          { id: '01KA0000000000000000000002', source: 'user', text: 'Peer note', sender: { id: 'jam_peer', relation: 'peer' }, createdAt: '2026-11-15T10:00:02Z' },
          { id: '01KA0000000000000000000003', source: 'assistant', text: 'Done', createdAt: '2026-11-15T10:00:03Z' },
        ],
      },
    });
    const page = await capyAdapter.read!(conn(), 'cap1');
    expect(calls[0]!.path).toBe('/threads/cap1/messages?limit=200&before=7ZZZZZZZZZZZZZZZZZZZZZZZZZ');
    expect(page).toEqual({
      before: '01KA0000000000000000000000',
      events: [
        { externalId: '01KA0000000000000000000001', role: 'user', text: 'Hi', at: Date.parse('2026-11-15T10:00:00Z'), files: [{ fileId: 'f1', name: 'shot.png', mediaType: 'image/png' }], clientKey: 'k1' },
        { externalId: '01KA0000000000000000000002', role: 'other', text: 'Peer note', at: Date.parse('2026-11-15T10:00:02Z'), senderId: 'jam_peer' },
        { externalId: '01KA0000000000000000000003', role: 'agent', text: 'Done', at: Date.parse('2026-11-15T10:00:03Z') },
      ],
    });
    await expect(capyAdapter.read!(conn(), 'cap1', 'nope')).rejects.toThrow('That isn’t a place in the Captain’s history');
  });

  it('sends as a steer under a clientKey of at most 64 characters, and refuses an empty message', async () => {
    const calls = fake({ '/threads/cap1/message': { ok: true } });
    await expect(capyAdapter.send(conn(), 'cap1', { text: '  ship it  ', clientKey: 'k'.repeat(80), files: [{ fileId: 'f1', name: 'a.png' }] })).resolves.toEqual({ kind: 'sent' });
    expect(calls).toEqual([{ method: 'POST', path: '/threads/cap1/message', auth: 'Bearer capy-test', body: { text: 'ship it', delivery: 'steer', clientKey: 'k'.repeat(64), files: [{ fileId: 'f1', name: 'a.png' }] } }]);
    await expect(capyAdapter.send(conn(), 'cap1', { text: '   ', clientKey: 'k' })).rejects.toThrow('Write something first');
    expect(calls).toHaveLength(1);
  });

  it('reserves an upload with a cleaned name, and refuses an empty file before calling Capy', async () => {
    const calls = fake({ '/files': { targets: [{ fileId: 'f9', url: 'https://put.example/f9', expiresAt: '2026-11-15T11:00:00Z' }] } });
    await expect(capyAdapter.upload!(conn(), { name: 'a\u0001b.png', mimeType: 'image/png', bytes: 10.4 })).resolves.toEqual({ fileId: 'f9', url: 'https://put.example/f9', expiresAt: '2026-11-15T11:00:00Z' });
    expect(calls[0]!.body).toEqual({ files: [{ name: 'a_b.png', mediaType: 'image/png', sizeBytes: 10 }] });
    await expect(capyAdapter.upload!(conn(), { name: 'empty.txt', mimeType: 'text/plain', bytes: 0 })).rejects.toThrow('empty.txt is empty.');
    expect(calls).toHaveLength(1);
  });

  it('signs a file link only for ids Capy could have made, and marks read up to one event', async () => {
    const calls = fake({ '/threads/cap1/attachments/f1/download': { url: 'https://get.example/f1', expiresAt: 'x' }, '/threads/cap1/read': { ok: true } });
    await expect(capyAdapter.mediaUrl!(conn(), 'cap1', 'f1')).resolves.toEqual({ url: 'https://get.example/f1', expiresAt: 'x' });
    await expect(capyAdapter.mediaUrl!(conn(), 'cap1', '../users')).rejects.toThrow('That file isn’t one Capy knows');
    await capyAdapter.markRead!(conn(), 'cap1', '01KA0000000000000000000003');
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ['GET', '/threads/cap1/attachments/f1/download', undefined],
      ['PUT', '/threads/cap1/read', { eventId: '01KA0000000000000000000003' }],
    ]);
  });

  it('turns Capy’s refusals into errors the apps show', async () => {
    fake({});
    await expect(capyAdapter.sync(conn())).rejects.toThrow('Capy 404');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    await expect(capyAdapter.sync(conn())).rejects.toThrow('Capy turned the API key down; add a new one');
  });
});
