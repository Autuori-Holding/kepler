import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HerdrSession, Role } from '../shared/commandCenter';
import { createApiRouter } from './api';
import { CommandCenterStore } from './store';

describe('AutCir /api/v1 Independent Verification Suite (Gates 2, 3, 4)', () => {
  let tmpDir: string;
  let store: CommandCenterStore;
  let server: Server;
  let baseUrl: string;

  async function apiCall(
    path: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    return fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  }

  async function startServer() {
    const app = express();
    app.use('/api/v1', createApiRouter(store));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  }

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'autcir-test-'));
    store = new CommandCenterStore(join(tmpDir, 'state.json'));
    await startServer();
  });

  afterEach(async () => {
    delete process.env.GITHUB_WEBHOOK_SECRET;
    delete process.env.EROS_WEBHOOK_SECRET;
    delete process.env.AUTCIR_TRUST_PROXY;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads a project team by matching its name in the control plane, not its local id', async () => {
    const cpUrl = 'http://control-plane.test';
    vi.stubEnv('KEPLER_CONTROL_PLANE_URL', cpUrl);
    vi.stubEnv('KEPLER_DESKTOP_CREDENTIAL', 'test-credential');
    const { token } = await apiCall('/auth/claim', { method: 'POST', body: {
      email: 'team-owner@autcir.dev', name: 'Team Owner', password: 'Local-Team-Test-2026!',
    } }).then((response) => response.json());
    const { project } = await apiCall('/projects', { method: 'POST', token, body: {
      name: 'Team-matched project',
    } }).then((response) => response.json());
    const { project: unmatched } = await apiCall('/projects', { method: 'POST', token, body: {
      name: 'Never run in the control plane',
    } }).then((response) => response.json());

    try {
      // Only a call to the control plane is faked: apiCall's own request to this test's local
      // Express server must still reach it, or every assertion below sees this stub instead.
      const realFetch = globalThis.fetch;
      const cpProjectId = '11111111-1111-4111-8111-111111111111';
      const provisionedProjectId = '22222222-2222-4222-8222-222222222222';
      const createdProjectNames: string[] = [];
      const teamProjectIds: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (!url.startsWith(cpUrl)) return realFetch(url, init);
        const path = url.slice(cpUrl.length);
        if (path === '/api/v1/desktop/session') return Response.json({ token: 'cp-token' });
        if (path === '/api/v1/projects' && init?.method === 'POST') {
          const payload = JSON.parse(String(init.body ?? '{}')) as { name?: string };
          createdProjectNames.push(String(payload.name ?? ''));
          return Response.json({ id: provisionedProjectId, name: payload.name }, { status: 201 });
        }
        if (path === '/api/v1/projects') {
          return Response.json({ items: [{ id: cpProjectId, name: 'Team-matched project' }] });
        }
        if (path.startsWith('/api/v1/agents?project_id=')) {
          return Response.json([]);
        }
        if (path === `/api/v1/projects/${provisionedProjectId}/team`) {
          teamProjectIds.push(provisionedProjectId);
          return Response.json({ team: { id: 'cp-team-created' }, members: [] });
        }
        if (path === `/api/v1/projects/${cpProjectId}/team`) {
          teamProjectIds.push(cpProjectId);
          return Response.json({ team: { id: 'cp-team-1' }, members: [] });
        }
        return new Response('not found', { status: 404 });
      });

      // The owner can open Team Builder before the first run. A missing control-plane
      // project is provisioned by name, and the local desktop id is never sent upstream.
      const provisioned = await apiCall(`/projects/${unmatched.id}/team`, { token });
      expect(provisioned.status).toBe(200);
      expect((await provisioned.json()).team).toMatchObject({ id: 'cp-team-created' });
      expect(createdProjectNames).toEqual(['Never run in the control plane']);
      expect(teamProjectIds).toEqual([provisionedProjectId]);

      // Existing control-plane projects are resolved by exact name and reused.
      const matched = await apiCall(`/projects/${project.id}/team`, { token });
      expect(matched.status).toBe(200);
      expect((await matched.json()).team).toMatchObject({ id: 'cp-team-1' });
      expect(createdProjectNames).toEqual(['Never run in the control plane']);
      expect(teamProjectIds).toEqual([provisionedProjectId, cpProjectId]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('persists plan feedback and rejects a different revision or mission', async () => {
    const { token } = await apiCall('/auth/claim', { method: 'POST', body: {
      email: 'review-owner@autcir.dev', name: 'Review Owner', password: 'Local-Review-Test-2026!',
    } }).then((response) => response.json());
    const { project } = await apiCall('/projects', { method: 'POST', token, body: {
      name: 'Review project',
    } }).then((response) => response.json());
    const { session } = await apiCall('/brain/sessions', { method: 'POST', token, body: {
      projectId: project.id, title: 'Review session',
    } }).then((response) => response.json());
    const planResponse = await apiCall(`/brain/sessions/${session.id}/messages`, { method: 'POST', token, body: {
      content: 'Plan a documentation update for this project.', projectId: project.id, createTasks: false,
    } });
    expect(planResponse.ok).toBe(true);
    const { plan } = await planResponse.json();
    const path = `/brain/plans/${plan.id}/review-comments`;
    const body = { planRevision: plan.createdAt, targetKey: 'objective', targetLabel: 'Objective', body: 'Describe the recovery procedure.' };
    expect((await apiCall(path, { method: 'POST', token, body: { ...body, planRevision: 'stale' } })).status).toBe(409);
    const saved = await apiCall(path, { method: 'POST', token, body });
    expect(saved.status).toBe(201);
    const { comment } = await saved.json();
    const persisted = new CommandCenterStore(join(tmpDir, 'state.json')).getState();
    expect(persisted.orchestrationPlans.find((item) => item.id === plan.id)?.reviewComments).toEqual([comment]);

    store.getState().herdrSessions.push({ id: 'hs-unrelated', projectId: project.id, planId: 'other-plan' } as
      (typeof persisted.herdrSessions)[number]);
    const wrongMission = await apiCall('/autonomous/herdr/sessions/hs-unrelated/send', {
      method: 'POST', token, body: { reviewCommentId: comment.id },
    });
    expect(wrongMission.status).toBe(404);
    const withoutRepository = await apiCall('/autonomous/herdr/sessions', {
      method: 'POST', token, body: { cliId: 'codex-cli', projectId: project.id, planId: plan.id },
    });
    expect(withoutRepository.status).toBe(409);
    expect((await withoutRepository.json()).error).toContain('attached local checkout');

    const statePlan = store.getState().orchestrationPlans.find((item) => item.id === plan.id)!;
    statePlan.securityPolicyGate.required = true;
    const unapproved = await apiCall('/autonomous/herdr/route-plan', {
      method: 'POST', token, body: { planId: plan.id, spawnSessions: true },
    });
    expect(unapproved.status).toBe(409);
    expect((await unapproved.json()).error).toContain('Approve the plan');

  });

  it('persists versioned workflow runs, rejects stale drafts, and isolates projects', async () => {
    const owner = await apiCall('/auth/claim', { method: 'POST', body: {
      email: 'workflow-owner@autcir.dev', name: 'Workflow Owner', password: 'Local-Workflow-Test-2026!',
    } }).then((response) => response.json());
    let token = owner.token as string;
    const projectResponse = await apiCall('/projects', { method: 'POST', token, body: { name: 'Workflow contract' } });
    expect(projectResponse.status).toBe(201);
    const { project } = await projectResponse.json();
    const trigger = randomUUID();
    const field = randomUUID();
    const output = randomUUID();
    const graph = {
      nodes: [
        { id: trigger, type: 'manual', version: 1, position: { x: 0, y: 0 }, config: {} },
        { id: field, type: 'field', version: 1, position: { x: 200, y: 0 }, config: { name: 'result' } },
        { id: output, type: 'output', version: 1, position: { x: 400, y: 0 }, config: {} },
      ],
      edges: [{ source: trigger, target: field }, { source: field, target: output }],
    };
    const validation = await apiCall('/workflows/validate', { method: 'POST', token, body: { projectId: project.id, graph } });
    expect(validation.status).toBe(200);
    expect(await validation.json()).toEqual({ nodeCount: 3 });
    expect((await apiCall('/workflows/validate', { method: 'POST', token, body: {
      projectId: project.id, graph: { ...graph, edges: [{ source: trigger, target: field }] },
    } })).status).toBe(400);
    const draft = { name: 'Select a result', projectId: project.id, revision: 0, graph };
    const save = await apiCall('/workflows', { method: 'PUT', token, body: draft });
    expect(save.status).toBe(200);
    const { workflow } = await save.json();
    const path = `/workflows/${workflow.id}`;
    expect((await apiCall(`${path}/publish`, { method: 'POST', token, body: { revision: 1 } })).status).toBe(200);

    graph.nodes[1].config.name = 'missing';
    expect((await apiCall('/workflows', { method: 'PUT', token, body: { ...draft, id: workflow.id } })).status).toBe(409);
    expect((await apiCall('/workflows', { method: 'PUT', token, body: { ...draft, id: workflow.id, revision: 1 } })).status).toBe(200);
    const input = JSON.stringify({ result: false });
    const runId = randomUUID();
    const request = { mode: 'published', input, revision: 2, runId };
    const result = await apiCall(`${path}/runs`, { method: 'POST', token, body: request });
    expect(result.status).toBe(202);
    await result.json();
    async function finishedRun(id: string) {
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = await apiCall(`${path}/runs/${id}`, { token });
        expect(response.status).toBe(200);
        const { run } = await response.json();
        if (run.status !== 'running') return run;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('Workflow run did not finish.');
    }
    const foreignMission = {
      id: 'hs-foreign', state: 'idle', projectId: 'other-project',
    } as HerdrSession;
    store.getState().herdrSessions.push(foreignMission);
    expect((await apiCall(`${path}/runs`, { method: 'POST', token, body: {
      ...request, runId: randomUUID(), missionSessionId: foreignMission.id,
    } })).status).toBe(404);

    const run = await finishedRun(runId);
    expect(run).toMatchObject({ version: 1, status: 'succeeded', id: runId });
    expect(run.events.at(-1)).toMatchObject({ status: 'succeeded', output: false });
    const retry = await apiCall(`${path}/runs`, { method: 'POST', token, body: request });
    expect(await retry.json()).toEqual({ run });

    const failed = await apiCall(`${path}/runs`, { method: 'POST', token, body: {
      ...request, mode: 'test', runId: randomUUID(),
    } }).then((response) => response.json());
    const failure = await finishedRun(failed.run.id);
    expect(failure).toMatchObject({ version: null, status: 'failed' });
    expect(failure.events.some((event: { nodeId: string }) => event.nodeId === output)).toBe(false);

    const restored = new CommandCenterStore(join(tmpDir, 'state.json')).getState();
    expect(restored.workflows[0].versions[0].graph.nodes[1].config.name).toBe('result');
    expect(restored.workflowRuns).toEqual([failure, run]);

    const failedPublishedId = randomUUID();
    expect((await apiCall(`${path}/runs`, { method: 'POST', token, body: {
      ...request, runId: failedPublishedId, input: 'false',
    } })).status).toBe(202);
    expect(await finishedRun(failedPublishedId)).toMatchObject({ status: 'failed', input: false });
    const retryId = randomUUID();
    const retryPath = `${path}/runs/${failedPublishedId}/retry`;
    expect((await apiCall(retryPath, { method: 'POST', token, body: { runId: retryId } })).status).toBe(202);
    expect(await finishedRun(retryId)).toMatchObject({ version: 1, status: 'failed', input: false, retryOf: failedPublishedId });
    expect((await apiCall(retryPath, { method: 'POST', token, body: { runId: retryId } })).status).toBe(200);

    const inboundId = randomUUID();
    const event = { revision: 2, runId: inboundId, input: { result: 0 } };
    expect((await apiCall(`${path}/inbound`, { method: 'POST', body: event })).status).toBe(401);
    expect((await apiCall(`${path}/inbound`, { method: 'POST', token, body: event })).status).toBe(202);
    expect(await finishedRun(inboundId)).toMatchObject({ trigger: 'inbound', status: 'succeeded' });
    expect((await apiCall(`${path}/inbound`, { method: 'POST', token, body: event })).status).toBe(200);
    expect((await apiCall(`${path}/schedule`, { method: 'PUT', token, body: {
      revision: 2, intervalMinutes: 0, input,
    } })).status).toBe(400);
    const scheduled = await apiCall(`${path}/schedule`, { method: 'PUT', token, body: {
      revision: 2, intervalMinutes: 1, input,
    } });
    expect(scheduled.status).toBe(200);
    expect((await scheduled.json()).workflow.schedule).toMatchObject({ version: 1, intervalMinutes: 1, input: { result: false } });
    const scheduledWorkflow = store.getState().workflows.find((item) => item.id === workflow.id)!;
    scheduledWorkflow.schedule!.nextAt = new Date(Date.now() - 1_000).toISOString();
    store.save();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store = new CommandCenterStore(join(tmpDir, 'state.json'));
    await startServer();
    const login = await apiCall('/auth/login', { method: 'POST', body: {
      email: 'workflow-owner@autcir.dev', password: 'Local-Workflow-Test-2026!',
    } }).then((response) => response.json());
    token = login.token;
    let scheduledRun;
    for (let attempt = 0; attempt < 30; attempt++) {
      scheduledRun = store.getState().workflowRuns.find((item) => item.trigger === 'scheduled');
      if (scheduledRun && scheduledRun.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(scheduledRun).toMatchObject({ status: 'succeeded', version: 1, input: { result: false } });
    expect(store.getState().workflowRuns.filter((item) => item.trigger === 'scheduled')).toHaveLength(1);
    expect(Date.parse(store.getState().workflows[0].schedule!.nextAt)).toBeGreaterThan(Date.now());
    expect((await apiCall(`${path}/schedule`, { method: 'DELETE', token })).status).toBe(200);

    const previous = store.getState().workflowRuns.find((item) => item.id === inboundId)!;
    previous.status = 'interrupted';
    previous.events = previous.events.filter((event) => event.nodeId === trigger);
    store.save();
    const resumedId = randomUUID();
    expect((await apiCall(`${path}/runs/${inboundId}/retry`, {
      method: 'POST', token, body: { runId: resumedId, resume: true },
    })).status).toBe(202);
    const resumed = await finishedRun(resumedId);
    expect(resumed).toMatchObject({ status: 'succeeded', retryOf: inboundId, resumedFromCheckpoint: true });
    expect(resumed.events.filter((event: { nodeId: string; status: string }) =>
      event.nodeId === trigger && event.status === 'running')).toHaveLength(0);
    expect(resumed.events.at(-1)).toMatchObject({ status: 'succeeded', output: 0 });

    const condition = randomUUID();
    const conditionalGraph = {
      nodes: [...graph.nodes.filter((node) => node.id !== field), {
        id: condition, type: 'condition', version: 1, position: { x: 200, y: 0 },
        config: { name: 'result', operator: 'equal', expected: 'true' },
      }],
      edges: [{ source: trigger, target: condition }, { source: condition, target: output }],
    };
    expect((await apiCall('/workflows', { method: 'PUT', token, body: {
      ...draft, id: workflow.id, revision: 2, graph: conditionalGraph,
    } })).status).toBe(200);
    const branchId = randomUUID();
    expect((await apiCall(`${path}/runs`, { method: 'POST', token, body: {
      mode: 'test', input, revision: 3, runId: branchId,
    } })).status).toBe(202);
    const branched = await finishedRun(branchId);
    expect(branched.status).toBe('succeeded');
    expect(branched.events.at(-1)).toMatchObject({ nodeId: output, status: 'skipped' });

    const merge = randomUUID();
    const mergeGraph = {
      nodes: [...conditionalGraph.nodes, {
        id: merge, type: 'merge', version: 1, position: { x: 300, y: 0 }, config: {},
      }],
      edges: [
        { source: trigger, target: condition },
        { source: condition, target: merge },
        { source: trigger, target: merge },
        { source: merge, target: output },
      ],
    };
    expect((await apiCall('/workflows', { method: 'PUT', token, body: {
      ...draft, id: workflow.id, revision: 3, graph: mergeGraph,
    } })).status).toBe(200);
    const mergeRunId = randomUUID();
    expect((await apiCall(`${path}/runs`, { method: 'POST', token, body: {
      mode: 'test', input, revision: 4, runId: mergeRunId,
    } })).status).toBe(202);
    const merged = await finishedRun(mergeRunId);
    expect(merged.events.at(-1)).toMatchObject({ nodeId: output, status: 'succeeded', output: [{ result: false }] });
    const cycle = { ...mergeGraph, edges: [...mergeGraph.edges, { source: merge, target: merge }] };
    expect((await apiCall('/workflows/validate', { method: 'POST', token, body: { projectId: project.id, graph: cycle } })).status).toBe(400);

    const runningId = randomUUID();
    store.saveWorkflowState({ workflowRuns: [{ ...branched, id: runningId, status: 'running', finishedAt: undefined }, ...store.getState().workflowRuns] });
    expect(new CommandCenterStore(join(tmpDir, 'state.json')).getState().workflowRuns[0])
      .toMatchObject({ id: runningId, status: 'interrupted' });

    const email = 'workflow-observer@autcir.dev';
    const password = 'Local-Observer-Test-2026!';
    expect((await apiCall('/team/members', { method: 'POST', token, body: { email, password, name: 'Observer', role: 'observer' } })).status).toBe(201);
    const observer = await apiCall('/auth/login', { method: 'POST', body: { email, password } }).then((response) => response.json());
    expect((await apiCall(`${path}/runs`, { token: observer.token })).status).toBe(404);
    expect((await apiCall(`${path}/runs`, { token: observer.token, method: 'POST', body: request })).status).toBe(403);
  });

  it('keeps every sub-card of a card, and links only cards of the same project', async () => {
    const { token } = await apiCall('/auth/claim', { method: 'POST', body: {
      email: 'owner@autcir.dev', name: 'Owner', password: 'Owner-Password-2026!',
    } }).then((r) => r.json());
    const project = async (name: string) =>
      (await apiCall('/projects', { method: 'POST', token, body: { name } }).then((r) => r.json())).project.id as string;
    const card = async (body: Record<string, unknown>) =>
      (await apiCall('/tasks', { method: 'POST', token, body }).then((r) => r.json())).task;
    const projectId = await project('Alpha');
    const foreign = await card({ projectId: await project('Beta'), title: 'Elsewhere' });
    const parent = await card({ projectId, title: 'Parent' });
    const first = await card({ projectId, title: 'First', parentId: parent.id });
    const second = await card({ projectId, title: 'Second', parentId: parent.id });

    const read = async () => (await apiCall(`/tasks/${parent.id}`, { token }).then((r) => r.json())).task;
    expect((await read()).dependencyTaskIds).toEqual([first.id, second.id]);

    await apiCall(`/tasks/${parent.id}`, { method: 'PATCH', token, body: { dependencyTaskIds: [second.id, foreign.id, parent.id] } });
    expect((await read()).dependencyTaskIds).toEqual([second.id]);
  });

  it('enforces full 7-role RBAC matrix across domains and rejects unauthorized actions', async () => {
    // 1. Unauthenticated access must return 401
    expect((await apiCall('/overview')).status).toBe(401);

    // 2. Claim initial owner account
    const claimRes = await apiCall('/auth/claim', {
      method: 'POST',
      body: {
        email: 'owner@autcir.dev',
        name: 'Lead Owner',
        password: 'Owner-Password-2026!',
        organizationName: 'AutCir Ops',
      },
    });
    expect(claimRes.status).toBe(201);
    const owner = (await claimRes.json()) as { token: string; user: { id: string; role: Role } };

    // 3. Second claim must fail with 409
    const secondClaim = await apiCall('/auth/claim', {
      method: 'POST',
      body: { email: 'attacker@autcir.dev', name: 'Attacker', password: 'Attacker-Password-2026!' },
    });
    expect(secondClaim.status).toBe(409);

    // 4. Create one user for each of the remaining 6 roles
    const roles: Role[] = ['admin', 'tech_lead', 'developer', 'devops', 'reviewer', 'observer'];
    const tokens: Record<Role, string> = {
      owner: owner.token,
      admin: '',
      tech_lead: '',
      developer: '',
      devops: '',
      reviewer: '',
      observer: '',
    };
    const userIds: Record<Role, string> = {
      owner: owner.user.id,
      admin: '',
      tech_lead: '',
      developer: '',
      devops: '',
      reviewer: '',
      observer: '',
    };

    for (const role of roles) {
      const addRes = await apiCall('/team/members', {
        method: 'POST',
        token: owner.token,
        body: {
          email: `${role}@autcir.dev`,
          name: `${role} User`,
          password: `${role}-StrongPass-2026!`,
          role,
        },
      });
      expect(addRes.status).toBe(201);
      const { member } = (await addRes.json()) as { member: { id: string } };
      userIds[role] = member.id;

      const loginRes = await apiCall('/auth/login', {
        method: 'POST',
        body: { email: `${role}@autcir.dev`, password: `${role}-StrongPass-2026!` },
      });
      expect(loginRes.status).toBe(200);
      const loginData = (await loginRes.json()) as { token: string };
      tokens[role] = loginData.token;
    }

    // Create a shared project with all users as members to test pure role permissions
    const projRes = await apiCall('/projects', {
      method: 'POST',
      token: owner.token,
      body: {
        name: 'Shared Core',
        key: 'CORE',
        memberIds: Object.values(userIds),
      },
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };

    // Projects:write -> owner, admin, tech_lead, devops allowed; developer, reviewer, observer denied (403)
    expect((await apiCall('/projects', { method: 'POST', token: tokens.admin, body: { name: 'Admin P' } })).status).toBe(201);
    expect((await apiCall('/projects', { method: 'POST', token: tokens.tech_lead, body: { name: 'TL P' } })).status).toBe(201);
    expect((await apiCall('/projects', { method: 'POST', token: tokens.devops, body: { name: 'DevOps P' } })).status).toBe(201);
    expect((await apiCall('/projects', { method: 'POST', token: tokens.developer, body: { name: 'Dev P' } })).status).toBe(403);
    expect((await apiCall('/projects', { method: 'POST', token: tokens.reviewer, body: { name: 'Rev P' } })).status).toBe(403);
    expect((await apiCall('/projects', { method: 'POST', token: tokens.observer, body: { name: 'Obs P' } })).status).toBe(403);

    // Tasks:write -> developer allowed; reviewer & observer denied (403)
    expect((await apiCall('/tasks', { method: 'POST', token: tokens.developer, body: { title: 'Dev Task', projectId: project.id } })).status).toBe(201);
    expect((await apiCall('/tasks', { method: 'POST', token: tokens.reviewer, body: { title: 'Rev Task', projectId: project.id } })).status).toBe(403);
    expect((await apiCall('/tasks', { method: 'POST', token: tokens.observer, body: { title: 'Obs Task', projectId: project.id } })).status).toBe(403);

    // Approvals:request & approvals:decide -> developer can request, CANNOT decide; reviewer & devops CAN decide; observer CANNOT request or decide
    expect((await apiCall('/approvals', { method: 'POST', token: tokens.observer, body: { title: 'Obs', resource: 'x', projectId: project.id } })).status).toBe(403);
    const aprRes = await apiCall('/approvals', {
      method: 'POST',
      token: tokens.developer,
      body: { type: 'deployment', title: 'Deploy v2', resource: 'prod-cluster', projectId: project.id },
    });
    expect(aprRes.status).toBe(201);
    const { approval } = (await aprRes.json()) as { approval: { id: string } };
    expect((await apiCall(`/approvals/${approval.id}/decide`, { method: 'POST', token: tokens.developer, body: { decision: 'approved' } })).status).toBe(403);
    expect((await apiCall(`/approvals/${approval.id}/decide`, { method: 'POST', token: tokens.observer, body: { decision: 'approved' } })).status).toBe(403);
    expect((await apiCall(`/approvals/${approval.id}/decide`, { method: 'POST', token: tokens.reviewer, body: { decision: 'approved', note: 'LGTM' } })).status).toBe(200);

    // Integrations:write -> owner, admin, devops allowed; tech_lead, developer, reviewer, observer denied
    expect((await apiCall('/integrations/eros', { method: 'PUT', token: tokens.devops, body: { endpointUrl: 'https://eros.example.com' } })).status).toBe(200);
    expect((await apiCall('/integrations/eros', { method: 'PUT', token: tokens.tech_lead, body: { endpointUrl: 'https://eros.example.com' } })).status).toBe(403);
    expect((await apiCall('/integrations/eros', { method: 'PUT', token: tokens.developer, body: { endpointUrl: 'https://eros.example.com' } })).status).toBe(403);

    // Governance:write (policies/budgets/members) -> owner & admin only; devops/tech_lead/developer/reviewer/observer denied
    expect((await apiCall('/policies', { method: 'POST', token: tokens.admin, body: { name: 'Prod Guard' } })).status).toBe(201);
    expect((await apiCall('/policies', { method: 'POST', token: tokens.devops, body: { name: 'Denied Pol' } })).status).toBe(403);
    expect((await apiCall('/policies', { method: 'POST', token: tokens.tech_lead, body: { name: 'Denied Pol' } })).status).toBe(403);

    // Audit:read -> owner, admin, tech_lead, devops, reviewer allowed; developer & observer denied
    expect((await apiCall('/audit-logs', { token: tokens.reviewer })).status).toBe(200);
    expect((await apiCall('/audit-logs', { token: tokens.developer })).status).toBe(403);
    expect((await apiCall('/audit-logs', { token: tokens.observer })).status).toBe(403);

    // NOT IMPLEMENTED adapters return 501 explicitly
    expect((await apiCall('/integrations/claude_code', { method: 'PUT', token: owner.token, body: { endpointUrl: 'https://x.example.com' } })).status).toBe(501);
    expect((await apiCall('/integrations/codex/test', { method: 'POST', token: owner.token })).status).toBe(501);
    expect((await apiCall('/integrations/monitoring/test', { method: 'POST', token: owner.token })).status).toBe(501);
  });

  it('prevents cross-project IDOR access by resource ID until user is explicitly assigned to the project', async () => {
    const claimRes = await apiCall('/auth/claim', {
      method: 'POST',
      body: { email: 'owner@autcir.dev', name: 'Owner', password: 'Owner-Password-2026!' },
    });
    const { token: ownerToken } = (await claimRes.json()) as { token: string };

    const addDev = await apiCall('/team/members', {
      method: 'POST',
      token: ownerToken,
      body: { email: 'dev@autcir.dev', name: 'Dev', password: 'Dev-Password-2026!', role: 'developer' },
    });
    const { member: devUser } = (await addDev.json()) as { member: { id: string } };
    const loginDev = await apiCall('/auth/login', {
      method: 'POST',
      body: { email: 'dev@autcir.dev', password: 'Dev-Password-2026!' },
    });
    const { token: devToken } = (await loginDev.json()) as { token: string };

    // Project A includes Dev; Project B is restricted to Owner only
    const projARes = await apiCall('/projects', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Project Alpha', key: 'ALPHA', memberIds: [devUser.id] },
    });
    const { project: projA } = (await projARes.json()) as { project: { id: string } };

    const projBRes = await apiCall('/projects', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Secret Beta', key: 'BETA' },
    });
    const { project: projB } = (await projBRes.json()) as { project: { id: string } };

    // Owner creates Task, Document, Incident, and Approval inside Project B
    const taskBRes = await apiCall('/tasks', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Confidential Beta Task', projectId: projB.id },
    });
    const { task: taskB } = (await taskBRes.json()) as { task: { id: string } };

    const docBRes = await apiCall('/documents', {
      method: 'POST',
      token: ownerToken,
      body: { title: 'Confidential Beta ADR', projectId: projB.id, contentMarkdown: '# Top Secret' },
    });
    const { document: docB } = (await docBRes.json()) as { document: { id: string } };

    // Developer list endpoints MUST only see Project A (not Project B, not Task B, not Doc B)
    const devProjects = (await (await apiCall('/projects', { token: devToken })).json()) as { projects: Array<{ id: string }> };
    expect(devProjects.projects.map((p) => p.id)).toEqual([projA.id]);

    const devTasks = (await (await apiCall('/tasks', { token: devToken })).json()) as { tasks: Array<{ id: string }> };
    expect(devTasks.tasks).toHaveLength(0);

    // Direct ID guessing (IDOR) on Project B and its resources MUST return 403
    expect((await apiCall(`/projects/${projB.id}`, { token: devToken })).status).toBe(403);
    expect((await apiCall(`/tasks/${taskB.id}`, { token: devToken })).status).toBe(403);
    expect((await apiCall(`/tasks/${taskB.id}`, { method: 'PATCH', token: devToken, body: { status: 'done' } })).status).toBe(403);
    expect((await apiCall(`/tasks/${taskB.id}`, { method: 'DELETE', token: devToken })).status).toBe(403);
    expect((await apiCall(`/documents/${docB.id}`, { token: devToken })).status).toBe(403);
    expect((await apiCall('/tasks', { method: 'POST', token: devToken, body: { title: 'Injected', projectId: projB.id } })).status).toBe(403);

    // After Owner assigns Dev to Project B, Dev gains authorized access
    const assignRes = await apiCall(`/projects/${projB.id}/members`, {
      method: 'POST',
      token: ownerToken,
      body: { userId: devUser.id },
    });
    expect(assignRes.status).toBe(200);
    expect((await apiCall(`/projects/${projB.id}`, { token: devToken })).status).toBe(200);
    expect((await apiCall(`/tasks/${taskB.id}`, { token: devToken })).status).toBe(200);
  });

  it('enforces brute-force login lockout, HMAC webhook verification, secret masking, and tamper-evident audit hash chain', async () => {
    const claimRes = await apiCall('/auth/claim', {
      method: 'POST',
      body: { email: 'admin@autcir.dev', name: 'Admin', password: 'Admin-Password-2026!' },
    });
    const { token } = (await claimRes.json()) as { token: string };

    // 1. Brute-force lockout after 5 consecutive bad password attempts
    for (let i = 0; i < 4; i += 1) {
      const bad = await apiCall('/auth/login', {
        method: 'POST',
        body: { email: 'admin@autcir.dev', password: `wrong-pass-${i}` },
      });
      expect(bad.status).toBe(401);
    }
    const fifth = await apiCall('/auth/login', {
      method: 'POST',
      body: { email: 'admin@autcir.dev', password: 'wrong-pass-4' },
    });
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get('retry-after')).toBeTruthy();

    // 2. SSRF blocked & secret never leaked in integration response
    expect(
      (await apiCall('/integrations/eros', { method: 'PUT', token, body: { endpointUrl: 'http://169.254.169.254/latest/meta-data' } })).status,
    ).toBe(400);
    const validInt = await apiCall('/integrations/eros', {
      method: 'PUT',
      token,
      body: { endpointUrl: 'https://eros.autcir.example', secret: 'eros_super_secret_token_999' },
    });
    expect(validInt.status).toBe(200);
    const validIntText = await validInt.text();
    expect(validIntText).not.toContain('eros_super_secret_token_999');
    expect(validIntText).toContain('"hasSecret":true');

    const savedMcp = await apiCall('/integrations/mcp', { method: 'PUT', token,
      body: { endpointUrl: 'https://tools.example.com/mcp', secret: 'example credential for this endpoint' } });
    expect(savedMcp.status).toBe(200);
    expect((await savedMcp.json()).integration).toMatchObject({ status: 'unverified', hasSecret: true });
    const movedMcp = await apiCall('/integrations/mcp', { method: 'PUT', token,
      body: { endpointUrl: 'https://other.example.com/mcp' } });
    expect(movedMcp.status).toBe(200);
    expect((await movedMcp.json()).integration).toMatchObject({ status: 'unverified', hasSecret: false });
    expect((await apiCall('/integrations/mcp', { method: 'PUT', token,
      body: { endpointUrl: 'http://tools.example.com/mcp' } })).status).toBe(400);

    // 3. Webhook HMAC verification: 503 when unset, 401 on bad signature, 200 on valid signature
    expect((await apiCall('/webhooks/github', { method: 'POST', body: { action: 'opened' } })).status).toBe(503);
    process.env.GITHUB_WEBHOOK_SECRET = ['fixture', 'webhook', 'signing'].join('-');
    const rawPayload = JSON.stringify({ action: 'opened', number: 42 });
    const badWh = await fetch(`${baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=0000000000000000000000000000000000000000000000000000000000000000' },
      body: rawPayload,
    });
    expect(badWh.status).toBe(401);
    const goodSig = `sha256=${createHmac('sha256', process.env.GITHUB_WEBHOOK_SECRET).update(rawPayload).digest('hex')}`;
    const goodWh = await fetch(`${baseUrl}/webhooks/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': goodSig, 'X-GitHub-Event': 'pull_request' },
      body: rawPayload,
    });
    expect(goodWh.status).toBe(200);

    // 4. Audit hash chain verifies cleanly, then detects tampering immediately
    const verifyOk = (await (await apiCall('/audit-logs/verify', { token })).json()) as { valid: boolean; totalEvents: number };
    expect(verifyOk.valid).toBe(true);
    expect(verifyOk.totalEvents).toBeGreaterThan(3);

    // Tamper directly with an audit entry in store
    const targetEntry = store.getState().auditLogs[1];
    targetEntry.details = 'TAMPERED BY ATTACKER';
    const verifyBroken = (await (await apiCall('/audit-logs/verify', { token })).json()) as {
      valid: boolean;
      brokenAtId?: string;
    };
    expect(verifyBroken.valid).toBe(false);
    expect(verifyBroken.brokenAtId).toBe(targetEntry.id);
  });

  it('blocks self-approval on approvals and governor decisions while another eligible approver exists', async () => {
    const claim = await apiCall('/auth/claim', {
      method: 'POST',
      body: { email: 'independence-owner@autcir.dev', name: 'Independence Owner', password: 'Independence-Owner-2026!' },
    });
    const { token: ownerToken } = (await claim.json()) as { token: string };
    const reviewerEmail = 'independence-reviewer@autcir.dev';
    const reviewerPassword = 'Independence-Reviewer-2026!';
    expect((await apiCall('/team/members', {
      method: 'POST',
      token: ownerToken,
      body: { email: reviewerEmail, name: 'Independent Reviewer', password: reviewerPassword, role: 'reviewer' },
    })).status).toBe(201);
    const reviewerLogin = await apiCall('/auth/login', {
      method: 'POST',
      body: { email: reviewerEmail, password: reviewerPassword },
    });
    const { token: reviewerToken } = (await reviewerLogin.json()) as { token: string };

    // 1. Generic approval: the requester cannot decide their own request even with approvals:decide.
    const created = await apiCall('/approvals', {
      method: 'POST',
      token: ownerToken,
      body: { type: 'deployment', title: 'Rotate production credentials', resource: 'prod-cluster', riskLevel: 'high' },
    });
    expect(created.status).toBe(201);
    const { approval } = (await created.json()) as { approval: { id: string } };
    const selfDecision = await apiCall(`/approvals/${approval.id}/decide`, {
      method: 'POST',
      token: ownerToken,
      body: { decision: 'approved' },
    });
    expect(selfDecision.status).toBe(403);
    expect((await selfDecision.json()).error).toContain('Self-approval is blocked');
    const denied = store.getState().auditLogs.find(
      (entry) => entry.action === 'approval:self_approval_denied' && entry.resourceId === approval.id,
    );
    expect(denied?.outcome).toBe('denied');
    const independentDecision = await apiCall(`/approvals/${approval.id}/decide`, {
      method: 'POST',
      token: reviewerToken,
      body: { decision: 'approved', note: 'Independent review complete' },
    });
    expect(independentDecision.status).toBe(200);

    // 2. Governor decision proposed by a person: the proposer cannot authorize it.
    const decisionRes = await apiCall('/governor/decisions', {
      method: 'POST',
      token: ownerToken,
      body: {
        title: 'Apply production firewall change',
        objective: 'Replace the ingress firewall rules with a reviewed rule set',
        responsibility: 'COMMAND',
        riskLevel: 'critical',
        destructive: true,
        proposedBy: 'human',
      },
    });
    expect(decisionRes.status).toBe(201);
    const { decision } = (await decisionRes.json()) as { decision: { id: string; status: string } };
    expect(decision.status).toBe('awaiting_approval');
    const selfAuthorize = await apiCall(`/governor/decisions/${decision.id}/authorize`, {
      method: 'POST',
      token: ownerToken,
      body: { decision: 'approve' },
    });
    expect(selfAuthorize.status).toBe(403);
    const independentAuthorize = await apiCall(`/governor/decisions/${decision.id}/authorize`, {
      method: 'POST',
      token: reviewerToken,
      body: { decision: 'approve', note: 'Independently authorized' },
    });
    expect(independentAuthorize.status).toBe(200);
  });

  it('lets the only eligible approver decide their own request, as one person working alone does', async () => {
    const claim = await apiCall('/auth/claim', {
      method: 'POST',
      body: { email: 'solo-owner@autcir.dev', name: 'Solo Owner', password: 'Solo-Owner-Password-2026!' },
    });
    const { token: ownerToken } = (await claim.json()) as { token: string };
    // An observer cannot decide approvals, so the owner stays the only eligible approver.
    expect((await apiCall('/team/members', {
      method: 'POST',
      token: ownerToken,
      body: { email: 'solo-observer@autcir.dev', name: 'Observer', password: 'Solo-Observer-Password-2026!', role: 'observer' },
    })).status).toBe(201);
    const created = await apiCall('/approvals', {
      method: 'POST',
      token: ownerToken,
      body: { type: 'deployment', title: 'Ship the weekly release', resource: 'prod-cluster', riskLevel: 'high' },
    });
    expect(created.status).toBe(201);
    const { approval } = (await created.json()) as { approval: { id: string } };
    const decided = await apiCall(`/approvals/${approval.id}/decide`, {
      method: 'POST',
      token: ownerToken,
      body: { decision: 'approved' },
    });
    expect(decided.status).toBe(200);
  });

  it('keys login lockout on the socket address so a spoofed X-Forwarded-For cannot reset it', async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await apiCall('/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': `203.0.113.${attempt + 1}` },
        body: { email: 'lockout-target@autcir.dev', password: 'Definitely-Wrong-Password-2026!' },
      });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(429);
  });

  it('honours X-Forwarded-For only when the deployment opts in to a trusted proxy', async () => {
    process.env.AUTCIR_TRUST_PROXY = 'true';
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await apiCall('/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': `198.51.100.${attempt + 1}` },
        body: { email: 'proxy-target@autcir.dev', password: 'Definitely-Wrong-Password-2026!' },
      });
      statuses.push(response.status);
    }
    // Each declared client address is its own bucket, so the lockout does not trip across them.
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401]);
  });

  it('answers malformed and oversized request bodies with a 4xx, not a generic 500', async () => {
    const malformed = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email":',
    });
    expect(malformed.status).toBe(400);
    const malformedBody = (await malformed.json()) as { error: string };
    expect(malformedBody.error).toBe('Bad request');

    const oversized = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'x@autcir.dev', pad: 'x'.repeat(1_100_000) }),
    });
    expect(oversized.status).toBe(413);
    const oversizedBody = (await oversized.json()) as { error: string };
    expect(oversizedBody.error).toBe('Payload too large');
  });
});
