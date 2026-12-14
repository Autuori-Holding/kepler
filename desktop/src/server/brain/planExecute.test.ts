import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiRouter } from '../api';
import { CommandCenterStore } from '../store';

async function jsonReq(baseUrl: string, path: string, options: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  return { status: res.status, data: (await res.json().catch(() => null)) as Record<string, unknown> };
}

describe('plan step routing in chat answers', () => {
  let server: Server;
  let tmpDir: string;
  let store: CommandCenterStore;
  let baseUrl: string;
  let token: string;
  let projectId: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kepler-plan-execute-'));
    store = new CommandCenterStore(join(tmpDir, 'state.json'));
    const app = express();
    app.use('/api/v1', createApiRouter(store));
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/v1`;
        resolve();
      });
    });
    const claim = await jsonReq(baseUrl, '/auth/claim', {
      method: 'POST',
      body: { email: 'owner@kepler.test', name: 'Owner', password: 'OwnerPassword123!' },
    });
    token = String(claim.data.token);
    const prj = await jsonReq(baseUrl, '/projects', {
      method: 'POST',
      token,
      body: { name: 'Docs', key: 'DOC', environment: 'development' },
    });
    projectId = (prj.data.project as { id: string }).id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });


  it('shows the chosen model of every step in the plan and in the chat answer (KS-2)', async () => {
    const tablePath = join(tmpDir, 'instradamento.json');
    writeFileSync(
      tablePath,
      JSON.stringify({ rotte: { 'testi:medio:breve': [{ agente: 'opencode', modello: 'opencode/big-pickle' }], 'testi:facile:breve': [{ agente: 'opencode', modello: 'opencode/big-pickle' }] } }),
    );
    const previous = process.env.KEPLER_ROUTE_TABLE;
    process.env.KEPLER_ROUTE_TABLE = tablePath;
    try {
      const ses = await jsonReq(baseUrl, '/brain/sessions', { method: 'POST', token, body: { projectId } });
      const sessionId = (ses.data.session as { id: string }).id;
      const msg = await jsonReq(baseUrl, `/brain/sessions/${sessionId}/messages`, {
        method: 'POST',
        token,
        body: { content: 'Update README documentation guide' },
      });
      const steps = (msg.data.plan as { steps: Array<{ kind?: string; level?: string; route?: { note: string } }> }).steps;
      expect(steps.length).toBeGreaterThan(0);
      for (const s of steps) {
        expect(s.kind).toBeTruthy();
        expect(s.level).toBeTruthy();
      }
      const routed = steps.filter((s) => s.route);
      for (const s of routed) expect(s.route?.note).toMatch(/^model .+ chosen by route /);
      const session = msg.data.session as { messages: Array<{ role: string; content: string }> };
      const reply = session.messages.filter((m) => m.role === 'brain').at(-1)?.content ?? '';
      expect(reply).toMatch(/Step 1 \(/);
    } finally {
      if (previous === undefined) delete process.env.KEPLER_ROUTE_TABLE;
      else process.env.KEPLER_ROUTE_TABLE = previous;
    }
  });


});
