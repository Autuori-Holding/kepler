import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiRouter } from '../api';
import { CommandCenterStore } from '../store';
import {
  classifyBrainRequest,
  detectProjectFromPrompt,
  retrieveScopedMemory,
  selectBestAgentForVertical,
  selectModelRoute,
} from './engine';
import { createDefaultVerticals } from './verticals';

async function jsonReq(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown>;
  return { status: res.status, data };
}

describe('Phase 8 — Central Brain Pure Engine Logic', () => {
  const verticals = createDefaultVerticals();

  it('seeds all 12 canonical engineering verticals (V01–V12) with V04 blocking authority', () => {
    expect(verticals).toHaveLength(12);
    expect(verticals.map((v) => v.code)).toEqual([
      'V01', 'V02', 'V03', 'V04', 'V05', 'V06', 'V07', 'V08', 'V09', 'V10', 'V11', 'V12',
    ]);
    const security = verticals.find((v) => v.id === 'v04-security');
    expect(security?.canBlockHighRisk).toBe(true);
  });

  it('classifies low-risk single-vertical prompt as System 1 and high-risk production/secret prompt as System 3', () => {
    const low = classifyBrainRequest('Update README documentation guide', verticals, []);
    expect(low.mode).toBe('system1_direct');
    expect(low.risk.requiresHumanApproval).toBe(false);
    expect(low.involvedVerticalIds).toContain('v11-documentation');

    const high = classifyBrainRequest(
      'Deploy auth service to production and rotate JWT secret keys',
      verticals,
      [],
      'system1_direct', // user hint CANNOT downgrade high-risk security gate
    );
    expect(high.mode).toBe('system3_supervised');
    expect(high.risk.requiresHumanApproval).toBe(true);
    expect(high.risk.securityPolicyBlocked).toBe(true);
    expect(high.risk.riskLevel).toBe('critical');
    expect(high.involvedVerticalIds).toContain('v04-security');
    expect(high.involvedVerticalIds).toContain('v05-devops');
  });

  it('auto-selects OpenHands before MCP/EROS and never selects NOT IMPLEMENTED providers', () => {
    const baseAgent = {
      type: 'coding' as const,
      model: 'configured',
      capabilities: ['code'],
      supportedTools: ['github.read'],
      assignedVerticalIds: ['v02-backend'],
      projectPermissions: [],
      repositoryPermissions: [],
      usage: { totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 },
      status: 'idle' as const,
      totalCostUsd: 0,
      totalRuns: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const selected = selectBestAgentForVertical('v02-backend', [
      { ...baseAgent, id: 'a-claude', name: 'Claude', provider: 'claude_code', adapterStatus: 'not_implemented', availability: 'not_implemented' },
      { ...baseAgent, id: 'a-codex', name: 'Codex', provider: 'codex', adapterStatus: 'not_implemented', availability: 'not_implemented' },
      { ...baseAgent, id: 'a-mcp', name: 'MCP', provider: 'mcp', adapterStatus: 'connected', availability: 'available' },
      { ...baseAgent, id: 'a-oh', name: 'OpenHands', provider: 'openhands', adapterStatus: 'connected', availability: 'available' },
    ]);
    expect(selected?.id).toBe('a-oh');

    const onlyNotImpl = selectBestAgentForVertical('v02-backend', [
      { ...baseAgent, id: 'a-claude', name: 'Claude', provider: 'claude_code', adapterStatus: 'not_implemented', availability: 'not_implemented' },
    ]);
    expect(onlyNotImpl).toBeNull();
  });

  it('returns null honestly when no configured model routes exist, and resolves fallback chain when configured', () => {
    const emptyRes = selectModelRoute([], { complexity: 'high', requireTools: true });
    expect(emptyRes.selected).toBeNull();

    const routes = [
      {
        id: 'r-unconf',
        name: 'Unconfigured',
        provider: 'openai_compatible' as const,
        modelId: 'm0',
        verticalIds: ['v04-security'],
        taskTypes: ['security'],
        complexity: 'high' as const,
        costTier: 'high' as const,
        latencyTier: 'deep' as const,
        contextWindowTokens: 128000,
        supportsTools: true,
        enabled: true,
        priority: 1,
        configured: false,
        totalRequests: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-primary',
        name: 'Primary Configured',
        provider: 'openhands' as const,
        modelId: 'runtime-primary',
        verticalIds: ['v04-security'],
        taskTypes: ['security'],
        complexity: 'high' as const,
        costTier: 'medium' as const,
        latencyTier: 'balanced' as const,
        contextWindowTokens: 128000,
        supportsTools: true,
        fallbackRouteId: 'r-fallback',
        enabled: true,
        priority: 5,
        configured: true,
        totalRequests: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'r-fallback',
        name: 'Fallback Configured',
        provider: 'eros' as const,
        modelId: 'runtime-fallback',
        verticalIds: [],
        taskTypes: [],
        complexity: 'any' as const,
        costTier: 'low' as const,
        latencyTier: 'fast' as const,
        contextWindowTokens: 64000,
        supportsTools: true,
        enabled: true,
        priority: 20,
        configured: true,
        totalRequests: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const resolved = selectModelRoute(routes, { verticalIds: ['v04-security'], complexity: 'high', requireTools: true });
    expect(resolved.selected?.id).toBe('r-primary');
    expect(resolved.fallbackChain.map((r) => r.id)).toEqual(['r-fallback']);
  });

  it('prevents cross-project memory leakage and excludes invalidated entries', () => {
    const entries = [
      {
        id: 'm1', type: 'engineering_decision' as const, title: 'Proj A ADR', content: 'Use scrypt v2',
        scope: 'project' as const, projectId: 'prj-a', source: 'adr', author: 'a@autcir.io',
        confidence: 1, version: 1, status: 'approved_decision' as const, evidenceRefs: [],
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'm2', type: 'engineering_decision' as const, title: 'Proj B Secret Decision', content: 'Internal B details',
        scope: 'project' as const, projectId: 'prj-b', source: 'adr', author: 'b@autcir.io',
        confidence: 1, version: 1, status: 'approved_decision' as const, evidenceRefs: [],
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'm3', type: 'operational_knowledge' as const, title: 'Obsolete Rule', content: 'Old',
        scope: 'project' as const, projectId: 'prj-a', source: 'old', author: 'a@autcir.io',
        confidence: 0.5, version: 1, status: 'invalidated' as const, evidenceRefs: [],
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const scoped = retrieveScopedMemory(entries, {
      projectId: 'prj-a',
      canAccessProjectId: () => true,
    });
    expect(scoped.map((m) => m.id)).toEqual(['m1']);
  });

  it('auto-detects target project by key or name', () => {
    const detected = detectProjectFromPrompt(
      'Audit API latency on PAY gateway',
      [
        {
          id: 'prj-1', organizationId: 'org', key: 'PAY', name: 'Payments Core', description: '',
          status: 'active', environment: 'production', ownerId: 'u1', memberIds: ['u1'],
          createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'prj-2', organizationId: 'org', key: 'WEB', name: 'Marketing Site', description: '',
          status: 'active', environment: 'staging', ownerId: 'u1', memberIds: ['u1'],
          createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      [],
    );
    expect(detected?.id).toBe('prj-1');
  });
});

describe('Phase 8 — Central Brain, Verticals, Memory & Model Router HTTP APIs', () => {
  let tmpDir: string;
  let server: Server;
  let baseUrl: string;
  let ownerToken: string;
  let devToken: string;
  let projectAId: string;
  let projectBId: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'autcir-phase8-'));
    const store = new CommandCenterStore(join(tmpDir, 'state.json'));
    const app = express();
    app.use('/api/v1', createApiRouter(store));
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}/api/v1`;
        resolve();
      });
    });

    const claim = await jsonReq(baseUrl, '/auth/claim', {
      method: 'POST',
      body: { email: 'owner@autcir.io', name: 'Owner Lead', password: 'OwnerPassword123!' },
    });
    ownerToken = String(claim.data.token);

    // Create a Developer member (cannot approve high-risk plans or edit verticals)
    const devRes = await jsonReq(baseUrl, '/team/members', {
      method: 'POST',
      token: ownerToken,
      body: { email: 'dev@autcir.io', name: 'Dev Member', password: 'DevPassword123!', role: 'developer' },
    });
    const devId = (devRes.data.member as { id: string }).id;
    const devLogin = await jsonReq(baseUrl, '/auth/login', {
      method: 'POST',
      body: { email: 'dev@autcir.io', password: 'DevPassword123!' },
    });
    devToken = String(devLogin.data.token);

    // Create Project A (with dev as member) and Project B (owner only)
    const prjA = await jsonReq(baseUrl, '/projects', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Core Billing API', key: 'BILL', environment: 'production', memberIds: [devId] },
    });
    projectAId = (prjA.data.project as { id: string }).id;

    const prjB = await jsonReq(baseUrl, '/projects', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Secret Infra Vault', key: 'VLT', environment: 'production' },
    });
    projectBId = (prjB.data.project as { id: string }).id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('lists all 12 core verticals, supports custom vertical CRUD, and protects core verticals from deletion', async () => {
    const list = await jsonReq(baseUrl, '/verticals', { token: ownerToken });
    expect(list.status).toBe(200);
    expect((list.data.verticals as unknown[]).length).toBe(12);

    // Core vertical cannot be deleted
    const delCore = await jsonReq(baseUrl, '/verticals/v04-security', { method: 'DELETE', token: ownerToken });
    expect(delCore.status).toBe(400);

    // Developer cannot create vertical (requires governance:write)
    const devCreate = await jsonReq(baseUrl, '/verticals', {
      method: 'POST',
      token: devToken,
      body: { name: 'FinOps', mission: 'Track cloud cost and token spending' },
    });
    expect(devCreate.status).toBe(403);

    // Owner registers & deletes custom vertical
    const created = await jsonReq(baseUrl, '/verticals', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'FinOps & Cost', mission: 'Track cloud cost and token spending across agents', routingKeywords: ['finops'] },
    });
    expect(created.status).toBe(201);
    const customId = (created.data.vertical as { id: string }).id;

    const deleted = await jsonReq(baseUrl, `/verticals/${customId}`, { method: 'DELETE', token: ownerToken });
    expect(deleted.status).toBe(200);
  });

  it('enforces System 3 Security Gate, prevents developer self-approval, and requires evidence before completion', async () => {
    const sesRes = await jsonReq(baseUrl, '/brain/sessions', {
      method: 'POST',
      token: devToken,
      body: { projectId: projectAId },
    });
    expect(sesRes.status).toBe(201);
    const sessionId = (sesRes.data.session as { id: string }).id;

    // Developer sends high-risk prompt -> System 3 Security Gate creates pending approval
    const msgRes = await jsonReq(baseUrl, `/brain/sessions/${sessionId}/messages`, {
      method: 'POST',
      token: devToken,
      body: { content: 'Deploy BILL service to production and rotate API secret key', createTasks: true },
    });
    expect(msgRes.status).toBe(201);
    const plan = msgRes.data.plan as { id: string; mode: string; securityPolicyGate: { required: boolean; approvalId: string } };
    const approval = msgRes.data.approval as { id: string; status: string };
    expect(plan.mode).toBe('system3_supervised');
    expect(plan.securityPolicyGate.required).toBe(true);
    expect(approval.status).toBe('pending');


    // Developer CANNOT approve their own high-risk plan (lacks approvals:decide)
    const devApprove = await jsonReq(baseUrl, `/approvals/${approval.id}/decide`, {
      method: 'POST',
      token: devToken,
      body: { decision: 'approved' },
    });
    expect(devApprove.status).toBe(403);

    // Owner approves the System 3 gate
    const ownerApprove = await jsonReq(baseUrl, `/approvals/${approval.id}/decide`, {
      method: 'POST',
      token: ownerToken,
      body: { decision: 'approved', note: 'Reviewed rollout checklist' },
    });
    expect(ownerApprove.status).toBe(200);


    // Completion WITHOUT verifiable evidence -> 400 blocked!
    const completeWithoutEvidence = await jsonReq(baseUrl, `/brain/plans/${plan.id}/complete`, {
      method: 'POST',
      token: ownerToken,
    });
    expect(completeWithoutEvidence.status).toBe(400);

    // Attach verifiable evidence -> completion succeeds and writes run_history memory!
    const evRes = await jsonReq(baseUrl, `/brain/plans/${plan.id}/evidence`, {
      method: 'POST',
      token: ownerToken,
      body: {
        kind: 'test_run',
        title: 'Production smoke & security suite passed',
        summary: 'vitest exited 0 with 0 failures',
      },
    });
    expect(evRes.status).toBe(201);

    const completeOk = await jsonReq(baseUrl, `/brain/plans/${plan.id}/complete`, {
      method: 'POST',
      token: ownerToken,
    });
    expect(completeOk.status).toBe(200);
    expect((completeOk.data.plan as { stage: string }).stage).toBe('completion');
    expect((completeOk.data.memoryEntry as { type: string }).type).toBe('run_history');

    // The gate the Brain opens for a person names that person as requester. The developer here cannot decide
    // approvals, so the owner is the only eligible approver and still clears the gate (single-person rule);
    // the 403 with a second approver is covered in api.test.ts.
    const ownerSes = await jsonReq(baseUrl, '/brain/sessions', {
      method: 'POST',
      token: ownerToken,
      body: { projectId: projectAId },
    });
    expect(ownerSes.status).toBe(201);
    const ownerSessionId = (ownerSes.data.session as { id: string }).id;
    const ownerMsg = await jsonReq(baseUrl, `/brain/sessions/${ownerSessionId}/messages`, {
      method: 'POST',
      token: ownerToken,
      body: { content: 'Deploy payments service to production and rotate JWT secret keys' },
    });
    expect(ownerMsg.status).toBe(201);
    const ownerGate = ownerMsg.data.approval as { id: string } | null;
    expect(ownerGate?.id).toBeTruthy();
    const ownerSelfApprove = await jsonReq(baseUrl, `/approvals/${ownerGate!.id}/decide`, {
      method: 'POST',
      token: ownerToken,
      body: { decision: 'approved' },
    });
    expect(ownerSelfApprove.status).toBe(200);
  });

  it('enforces Brain Memory immutability (409 on overwrite, supersede creates v2), secret redaction, and project IDOR isolation', async () => {
    // Owner creates approved decision in Project B with an embedded secret
    const created = await jsonReq(baseUrl, '/memory', {
      method: 'POST',
      token: ownerToken,
      body: {
        type: 'engineering_decision',
        title: 'Vault Signing Standard',
        content: `Use AES-256-GCM; never expose token ${'gh' + 'p_' + '1234567890abcdef1234567890abcdef1234'}`,
        projectId: projectBId,
        status: 'approved_decision',
        source: 'ADR-099',
      },
    });
    expect(created.status).toBe(201);
    const entry = created.data.entry as { id: string; content: string; version: number };
    expect(entry.content).not.toContain('ghp_1234567890');
    expect(entry.content).toContain('[REDACTED_GITHUB_TOKEN]');

    // Developer (not member of Project B) CANNOT read Project B memory or context
    const devMemList = await jsonReq(baseUrl, '/memory', { token: devToken });
    expect((devMemList.data.entries as Array<{ id: string }>).some((e) => e.id === entry.id)).toBe(false);
    const devCtxB = await jsonReq(baseUrl, `/brain/context?projectId=${projectBId}`, { token: devToken });
    expect(devCtxB.status).toBe(403);

    // Silent overwrite of approved_decision -> 409 Conflict
    const silentOverwrite = await jsonReq(baseUrl, `/memory/${entry.id}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { content: 'Silently replaced decision' },
    });
    expect(silentOverwrite.status).toBe(409);

    // Explicit supersede: true -> 201 creates version 2 and marks v1 invalidated
    const superseded = await jsonReq(baseUrl, `/memory/${entry.id}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { content: 'Updated to AES-256-GCM with HSM rotation', supersede: true },
    });
    expect(superseded.status).toBe(201);
    expect((superseded.data.entry as { version: number }).version).toBe(2);
    expect((superseded.data.supersededEntry as { status: string }).status).toBe('invalidated');
  });

  it('supports configurable Model Router CRUD + resolution and preserves SHA-256 audit chain integrity', async () => {
    const r1 = await jsonReq(baseUrl, '/model-routes', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Primary OpenHands Route',
        provider: 'openhands',
        modelId: 'configured-runtime-model',
        complexity: 'high',
        configured: true,
        priority: 1,
      },
    });
    expect(r1.status).toBe(201);

    const resolved = await jsonReq(baseUrl, '/model-routes/resolve', {
      method: 'POST',
      token: ownerToken,
      body: { complexity: 'high', requireTools: true },
    });
    expect(resolved.status).toBe(200);
    expect((resolved.data.selected as { modelId: string }).modelId).toBe('configured-runtime-model');

    const audit = await jsonReq(baseUrl, '/audit-logs/verify', { token: ownerToken });
    expect(audit.status).toBe(200);
    expect(audit.data.valid).toBe(true);
  });
});
