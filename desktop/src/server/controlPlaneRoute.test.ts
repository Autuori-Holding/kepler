import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiRouter } from './api';
import { withAttachedFiles } from './brain/orchestratorStream';
import { resetControlPlaneTokenCache } from './controlPlane';
import { controlPlaneClient } from './controlPlaneClient';
import { CommandCenterStore } from './store';

describe('GET /api/v1/brain/project/:projectId', () => {
  let tmpDir: string;
  let store: CommandCenterStore;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    resetControlPlaneTokenCache();
    tmpDir = mkdtempSync(join(tmpdir(), 'kepler-probe-'));
    store = new CommandCenterStore(join(tmpDir, 'state.json'));
    const app = express();
    app.use('/api/v1', createApiRouter(store));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetControlPlaneTokenCache();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function login(): Promise<string> {
    const response = await fetch(`${baseUrl}/auth/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'probe-owner@kepler.invalid', name: 'Probe', password: 'Local-Probe-2026!' }),
    });
    const body = (await response.json()) as { token: string };
    return body.token;
  }

  it('answers 501 without the env vars', async () => {
    const token = await login();
    const response = await fetch(`${baseUrl}/brain/project/abc`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({ error: 'control plane not configured' });
  });

  it('proxies to the control plane and requires the brain permission', async () => {
    vi.stubEnv('KEPLER_CONTROL_PLANE_URL', 'http://127.0.0.1:7717');
    vi.stubEnv('KEPLER_DESKTOP_CREDENTIAL', 'probe-credential');
    const realFetch = globalThis.fetch;
    const controlPlaneCalls: string[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith('http://127.0.0.1:7717')) return realFetch(input, init);
      controlPlaneCalls.push(url);
      if (url.endsWith('/api/v1/desktop/session')) {
        return Promise.resolve(new Response(JSON.stringify({ token: 'probe-token' }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ decisions: [], lessons: [] }), { status: 200 }));
    });
    const token = await login();
    const response = await fetch(`${baseUrl}/brain/project/abc?q=team`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ decisions: [], lessons: [] });
    expect(controlPlaneCalls).toEqual([
      'http://127.0.0.1:7717/api/v1/desktop/session',
      'http://127.0.0.1:7717/api/v1/projects/abc/brain/search?q=team',
    ]);

    const anonymous = await fetch(`${baseUrl}/brain/project/abc`);
    expect(anonymous.status).toBe(401);
  });
});

describe('GET /api/v1/runs/:runId/events', () => {
  let tmpDir: string;
  let store: CommandCenterStore;
  let server: Server;
  let baseUrl: string;
  const runId = '9f3c2a70-7c1e-4a55-9c3e-222222222222';

  beforeEach(async () => {
    resetControlPlaneTokenCache();
    tmpDir = mkdtempSync(join(tmpdir(), 'kepler-run-events-'));
    store = new CommandCenterStore(join(tmpDir, 'state.json'));
    const app = express();
    app.use('/api/v1', createApiRouter(store));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetControlPlaneTokenCache();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function login(): Promise<string> {
    const response = await fetch(`${baseUrl}/auth/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'probe-run@kepler.invalid', name: 'Probe', password: 'Local-Probe-2026!' }),
    });
    const body = (await response.json()) as { token: string };
    return body.token;
  }

  it('forwards the control plane stream frame by frame', async () => {
    vi.stubEnv('KEPLER_CONTROL_PLANE_URL', 'http://127.0.0.1:7718');
    vi.stubEnv('KEPLER_DESKTOP_CREDENTIAL', 'probe-credential');
    const requested: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith('http://127.0.0.1:7718')) return realFetch(input, init);
      requested.push(url);
      if (url.endsWith('/api/v1/desktop/session')) {
        return Promise.resolve(new Response(JSON.stringify({ token: 'probe-token' }), { status: 200 }));
      }
      const frames = [
        'id: 1\nevent: task_dispatched\ndata: {"id":1,"run_id":"9f3c2a70-7c1e-4a55-9c3e-222222222222","agent":"worker","kind":"task_dispatched","payload":{"task_id":"task-1","status":"done","summary":"changed one file"}}\n\n',
        'id: 2\nevent: run_finished\ndata: {"id":2,"run_id":"9f3c2a70-7c1e-4a55-9c3e-222222222222","agent":"orchestrator","kind":"run_finished","payload":{"status":"done","cost_usd":0.25}}\n\n',
      ];
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
          controller.close();
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    });

    const token = await login();
    const response = await fetch(`${baseUrl}/runs/${runId}/events`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = await response.text();
    expect(text).toContain('event: task_dispatched');
    expect(text).toContain('changed one file');
    expect(text).toContain('event: run_finished');
    expect(requested).toContain(`http://127.0.0.1:7718/api/v1/runs/${runId}/events`);
  });

  it('refuses an id that is not a run and answers 501 without a control plane', async () => {
    const token = await login();
    const unknown = await fetch(`${baseUrl}/runs/not-a-run/events`, { headers: { Authorization: `Bearer ${token}` } });
    expect(unknown.status).toBe(400);

    const unconfigured = await fetch(`${baseUrl}/runs/${runId}/events`, { headers: { Authorization: `Bearer ${token}` } });
    expect(unconfigured.status).toBe(501);
  });
});

describe('what the chat composer sends to the control plane', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetControlPlaneTokenCache();
  });

  it('carries the conversation, the model, the effort and the agent', async () => {
    vi.stubEnv('KEPLER_CONTROL_PLANE_URL', 'http://127.0.0.1:7717');
    vi.stubEnv('KEPLER_DESKTOP_CREDENTIAL', 'probe-credential');
    let sent: unknown;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/v1/desktop/session')) {
        return Promise.resolve(new Response(JSON.stringify({ token: 'probe-token' }), { status: 200 }));
      }
      sent = JSON.parse(String(init?.body));
      return Promise.resolve(new Response('', { status: 200 }));
    });
    const agent = '0b8a2f60-7c1e-4a55-9c3e-111111111111';

    await controlPlaneClient.sendMessageStream(agent, 'Hello', undefined, undefined, {
      conversationId: 'stream-1234',
      model: 'claude:opus',
      effort: 'high',
      asAgent: agent,
    });

    expect(sent).toEqual({ content: 'Hello', conversation_id: 'stream-1234', model: 'claude:opus', effort: 'high', as_agent: agent });
  });

  it('puts the text of an attached file into the message and says what it cannot read', () => {
    const file = (name: string, mimeType: string, text: string) => ({
      name,
      mimeType,
      sizeBytes: text.length,
      dataBase64: Buffer.from(text).toString('base64'),
    });

    const message = withAttachedFiles('Review this', [file('notes.md', 'text/markdown', 'the launch is on Friday'), file('shot.png', 'image/png', 'x')]);

    expect(message).toContain('the launch is on Friday');
    expect(message).toContain('shot.png: not text');
    expect(withAttachedFiles('x', [file('big.txt', 'text/plain', 'a'.repeat(50_000))]).length).toBeLessThanOrEqual(32_000);
  });
});
