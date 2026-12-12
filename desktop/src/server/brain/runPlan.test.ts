import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetControlPlaneTokenCache } from '../controlPlane';
import { runPlan } from './runPlan';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const config = { url: 'http://cp.test', credential: 'test-credential' };

function fakeControlPlane(dispatch: { status: number; body: unknown }) {
  const calls: Array<{ path: string; body: unknown }> = [];
  vi.stubEnv('KEPLER_CONTROL_PLANE_URL', config.url);
  vi.stubEnv('KEPLER_DESKTOP_CREDENTIAL', config.credential);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = url.slice(config.url.length);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === '/api/v1/desktop/session') return Response.json({ token: 't' });
    calls.push({ path, body });
    if (path === '/api/v1/projects') return Response.json(body ? { id: PROJECT } : { items: [] });
    if (path === '/api/v1/knowledge/index') return Response.json({});
    if (path === '/api/v1/runs') return Response.json({ id: RUN });
    return Response.json(dispatch.body, { status: dispatch.status });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetControlPlaneTokenCache();
});

describe('runPlan', () => {
  const input = { projectName: 'Prova', rootPath: '/repo', goal: 'una riga', orders: ['---\n---'] };

  it('creates the project, indexes its folder, opens a run and dispatches the orders', async () => {
    const calls = fakeControlPlane({ status: 200, body: { tasks: [{ task_id: RUN, title: 'readme', agent: 'opencode/x' }] } });
    const run = await runPlan(config, input);
    expect(run).toEqual({ runId: RUN, tasks: [{ taskId: RUN, title: 'readme', agent: 'opencode/x' }] });
    expect(calls.map((call) => call.path)).toEqual([
      '/api/v1/projects',
      '/api/v1/projects',
      '/api/v1/knowledge/index',
      '/api/v1/runs',
      `/api/v1/runs/${RUN}/dispatch`,
    ]);
    expect(calls[2].body).toEqual({ project_id: PROJECT, name: 'Prova', root_path: '/repo' });
  });

  it('reports the reason of the control plane when it refuses', async () => {
    fakeControlPlane({ status: 422, body: { code: 'validation_error', message: 'no free model' } });
    await expect(runPlan(config, input)).rejects.toThrow('no free model');
  });
});
