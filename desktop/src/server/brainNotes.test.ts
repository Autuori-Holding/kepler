import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountBrainNotes, type BrainNotesGateway } from './brainNotes';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const entry = (n: number, scope: string, scopeId: string, status = 'active') => ({
  id: id(n), scope, scope_id: scopeId, kind: 'context', title: `note ${n}`, content: 'x', tags: [], status,
  version: 1, source_entry_id: null, updated_at: '2026-12-14T00:00:00Z',
});

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

async function serve(role: string, brain: (path: string, method?: string, body?: unknown) => unknown) {
  const calls = vi.fn(brain);
  const gateway: BrainNotesGateway = {
    configured: () => true,
    projectId: async () => id(1),
    team: async () => ({ teamId: id(2), agents: [{ id: id(3), name: 'Programmer', role: 'worker' }] }),
    brain: (async (path: string, method?: string, body?: unknown) => calls(path, method, body)) as BrainNotesGateway['brain'],
  };
  const app = express();
  app.use(express.json());
  const router = express.Router();
  const pass: express.RequestHandler = (_req, _res, next) => next();
  mountBrainNotes(router, { gateway, read: pass, write: pass, project: () => ({ name: 'Shop' }), userOf: () => ({ id: 'u', role }) });
  app.use(router);
  const server = app.listen(0);
  closers.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/p/brain-notes`;
  const send = (path: string, method: string, body?: unknown) =>
    fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { send, calls };
}

describe('brain notes proxy', () => {
  it('reads each scope of the project and hides the owner Brain from members', async () => {
    const { send, calls } = await serve('member', () => []);
    const view = await (await send('', 'GET')).json();
    expect(view).toMatchObject({ teamId: id(2), ownerVisible: false, notes: [], unavailable: [] });
    expect(calls.mock.calls.map((call) => String(call[0]).match(/scope=(\w+)/)![1])).toEqual(['project', 'team', 'agent']);
  });

  it('reports a scope it could not read and drops archived notes', async () => {
    const { send } = await serve('owner', (path) => {
      if (path.includes('scope=team')) throw new Error('down');
      return path.includes('scope=project') ? [entry(4, 'project', id(1)), entry(5, 'project', id(1), 'archived')] : [];
    });
    const view = await (await send('', 'GET')).json();
    expect(view.unavailable).toEqual(['team']);
    expect(view.notes.map((note: { id: string }) => note.id)).toEqual([id(4)]);
  });

  it('refuses to write a Brain outside the project or an owner Brain for a member', async () => {
    const { send, calls } = await serve('member', () => entry(6, 'project', id(1)));
    expect((await send('', 'POST', { scope: 'owner', title: 't', content: 'c' })).status).toBe(403);
    expect((await send('', 'POST', { scope: 'agent', agentId: id(9), title: 't', content: 'c' })).status).toBe(403);
    expect(calls).not.toHaveBeenCalled();
    expect((await send('', 'POST', { scope: 'team', title: 't', content: 'c' })).status).toBe(201);
    expect(calls.mock.calls[0]![2]).toMatchObject({ scope: 'team', scope_id: id(2), kind: 'context' });
  });

  it('does not edit an entry that belongs to another project', async () => {
    const { send, calls } = await serve('owner', () => entry(7, 'project', id(8)));
    expect((await send(`/${id(7)}`, 'PATCH', { title: 'x' })).status).toBe(404);
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
