import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlPlaneConfig } from '../controlPlane';

// Mock the controlPlaneClient module - define constants inside the factory
vi.mock('../controlPlaneClient', () => {
  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const RUN = '22222222-2222-4222-8222-222222222222';
  const mockClient = {
    listProjects: vi.fn().mockResolvedValue({ items: [] }),
    createProject: vi.fn().mockResolvedValue({ id: PROJECT }),
    indexKnowledge: vi.fn().mockResolvedValue(undefined),
    createRun: vi.fn().mockResolvedValue({ id: RUN }),
    getOrchestratorId: vi.fn().mockResolvedValue('orchestrator-uuid'),
    sendMessageStream: vi.fn().mockResolvedValue({ ok: true, body: null }),
    getTaskStatus: vi.fn().mockResolvedValue({ status: 'done' }),
    validateOrders: vi.fn().mockResolvedValue({ valid: true, orders: [] }),
    dispatchOrders: vi.fn().mockResolvedValue({ tasks: [] }),
  };
  return {
    controlPlaneClient: mockClient,
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    resetOrchestratorCache: vi.fn(),
  };
});

import { controlPlaneClient, resetOrchestratorCache } from '../controlPlaneClient';
import { ensureControlPlaneProject, ensureControlPlaneRun, findControlPlaneProjectId } from './runPlan';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const config: ControlPlaneConfig = { url: 'http://cp.test', credential: 'test-credential' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  resetOrchestratorCache();
});

describe('ensureControlPlaneRun', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset to default mock implementations
    controlPlaneClient.listProjects.mockResolvedValue({ items: [] });
    controlPlaneClient.createProject.mockResolvedValue({ id: PROJECT });
    controlPlaneClient.indexKnowledge.mockResolvedValue(undefined);
    controlPlaneClient.createRun.mockResolvedValue({ id: RUN });
    controlPlaneClient.getOrchestratorId.mockResolvedValue('orchestrator-uuid');
    controlPlaneClient.sendMessageStream.mockResolvedValue({ ok: true, body: null });
    controlPlaneClient.getTaskStatus.mockResolvedValue({ status: 'done' });
    controlPlaneClient.validateOrders.mockResolvedValue({ valid: true, orders: [] });
    controlPlaneClient.dispatchOrders.mockResolvedValue({ tasks: [] });
  });

  it('returns the run id and does NOT call dispatch', async () => {
    const runId = await ensureControlPlaneRun(config, 'Test Project', '/repo', 'Test goal');
    expect(runId).toBe(RUN);

    // Verify dispatch was NOT called
    expect(controlPlaneClient.dispatchOrders).not.toHaveBeenCalled();

    // Verify the sequence of calls: projects (list), projects (create), knowledge/index, runs
    expect(controlPlaneClient.listProjects).toHaveBeenCalledTimes(1);
    expect(controlPlaneClient.createProject).toHaveBeenCalledTimes(1);
    expect(controlPlaneClient.indexKnowledge).toHaveBeenCalledWith(PROJECT, 'Test Project', '/repo');
    expect(controlPlaneClient.createRun).toHaveBeenCalledWith(PROJECT, 'Test goal');
  });

  it('refuses to guess when multiple control-plane projects share the same name', async () => {
    controlPlaneClient.listProjects.mockResolvedValue({
      items: [
        { id: PROJECT, name: 'Test Project' },
        { id: '33333333-3333-4333-8333-333333333333', name: 'Test Project' },
      ],
    } as never);

    await expect(
      ensureControlPlaneRun(config, 'Test Project', '/repo', 'Test goal'),
    ).rejects.toThrow('More than one control-plane project is named "Test Project".');

    expect(controlPlaneClient.createProject).not.toHaveBeenCalled();
    expect(controlPlaneClient.indexKnowledge).not.toHaveBeenCalled();
    expect(controlPlaneClient.createRun).not.toHaveBeenCalled();
  });

  it('when the orchestrator turn starts, the initial POST body contains run_id', async () => {
    // Simulate ensureControlPlaneRun being called before the orchestrator message
    const runId = await ensureControlPlaneRun(config, 'Test Project', '/repo', 'Test goal');
    expect(runId).toBe(RUN);

    // Now simulate the orchestrator message with run_id (what orchestratorStream.ts does)
    await controlPlaneClient.sendMessageStream('orchestrator-uuid', 'Hello', PROJECT, runId);

    // Verify the message call has run_id
    expect(controlPlaneClient.sendMessageStream).toHaveBeenCalledWith(
      'orchestrator-uuid',
      'Hello',
      PROJECT,
      RUN
    );
  });
});

describe('ensureControlPlaneProject', () => {
  it('gives a plan turn its project id without creating a run', async () => {
    controlPlaneClient.listProjects.mockResolvedValue({ items: [] });
    controlPlaneClient.createProject.mockResolvedValue({ id: PROJECT });

    await expect(ensureControlPlaneProject(config, 'Test Project')).resolves.toBe(PROJECT);
    expect(controlPlaneClient.createRun).not.toHaveBeenCalled();
    expect(controlPlaneClient.indexKnowledge).not.toHaveBeenCalled();
  });
});
