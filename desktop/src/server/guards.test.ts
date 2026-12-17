import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../shared/commandCenter';
import { createApiRouter } from './api';
import { CommandCenterStore } from './store';

describe('role guards on host commands and conversations', () => {
  let tmpDir: string;
  let server: Server;
  let baseUrl: string;
  let ownerToken: string;

  async function call(path: string, method: string, token?: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${baseUrl}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  }

  async function memberToken(role: Role): Promise<string> {
    const email = `${role}@autcir.dev`;
    const password = `${role}-StrongPass-2026!`;
    const added = await call('/team/members', 'POST', ownerToken, { email, name: role, password, role });
    expect(added.status).toBe(201);
    const login = await call('/auth/login', 'POST', undefined, { email, password });
    return ((await login.json()) as { token: string }).token;
  }

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'autcir-guards-'));
    const app = express();
    app.use('/api/v1', createApiRouter(new CommandCenterStore(join(tmpDir, 'state.json'))));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
    baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    const claim = await call('/auth/claim', 'POST', undefined, {
      email: 'owner@autcir.dev',
      name: 'Owner',
      password: 'Owner-StrongPass-2026!',
    });
    ownerToken = ((await claim.json()) as { token: string }).token;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('lets only integration writers choose the command an MCP server runs', async () => {
    const custom = { name: 'Custom tool', transport: 'stdio', command: 'node -e 0' };
    for (const role of ['developer', 'reviewer'] as const) {
      const token = await memberToken(role);
      expect((await call('/store/mcp', 'POST', token, custom)).status).toBe(403);
    }

    const catalog = await call('/store/mcp', 'POST', await memberToken('tech_lead'), { curatedSlug: 'chrome-devtools-mcp' });
    // The catalog entry ships preinstalled: choosing it again answers 200.
    expect(catalog.status).toBe(200);
    const { server: installed } = (await catalog.json()) as { server: { id: string; command: string } };

    const developer = (await (
      await call('/auth/login', 'POST', undefined, { email: 'developer@autcir.dev', password: 'developer-StrongPass-2026!' })
    ).json()) as { token: string };
    const path = `/store/mcp/${installed.id}`;
    expect((await call(path, 'PATCH', developer.token, { command: 'python3 -c "0"' })).status).toBe(403);
    expect((await call(path, 'PATCH', developer.token, { command: installed.command, enabled: false })).status).toBe(200);
    expect((await call('/store/mcp', 'POST', await memberToken('devops'), custom)).status).toBe(201);
  });

  it('keeps an observer from changing conversations', async () => {
    const observer = await memberToken('observer');
    const path = '/brain/stream/sessions/stream-guard';
    expect((await call(path, 'PATCH', observer, { title: 'x' })).status).toBe(403);
    expect((await call(path, 'DELETE', observer)).status).toBe(403);
    expect((await call(`${path}/fork`, 'POST', observer, {})).status).toBe(403);
    expect((await call(path, 'DELETE', ownerToken)).status).toBe(200);
  });
});
