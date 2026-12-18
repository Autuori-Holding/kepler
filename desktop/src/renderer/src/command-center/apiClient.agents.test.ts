import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './apiClient';

const registration = {
  id: 'a1',
  organization_id: 'o1',
  project_id: 'p1',
  name: 'Backend',
  slug: 'v02-backend',
  system_prompt: 'Own the server side.',
  runtime: 'opencode',
  command: 'opencode',
  args: [],
  env: {},
  allowed_tools: ['git', 'tests'],
  disallowed_tools: [],
  model: 'auto',
  enabled: true,
  assigned_vertical_ids: [],
  assigned_skill_slugs: ['skill-a'],
  assigned_mcp_server_ids: [],
  assigned_plugin_ids: [],
  preferred_cli_id: 'codex',
  max_concurrent_runs: 4,
  max_cost_per_run_usd: 12.5,
  project_permissions: [],
  created_at: '2026-12-18T00:00:00Z',
  updated_at: '2026-12-18T00:00:00Z',
};

interface Call {
  path: string;
  method: string;
  body?: string;
}

let calls: Call[] = [];
let response: unknown = null;

beforeEach(() => {
  calls = [];
  response = null;
  (globalThis as unknown as { window: unknown }).window = {
    kepler: {
      requestCommandCenter: vi.fn(async (request: Call) => {
        calls.push(request);
        return { status: 200, text: JSON.stringify(response) };
      }),
    },
  };
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('agent API client', () => {
  it('reads the single /agents DTO for both list shapes', async () => {
    response = { agents: [registration] };
    const result = await api.getAgents();
    expect(calls.at(-1)?.path).toBe('/agents');
    expect(result.agents[0]).toMatchObject({
      id: 'a1',
      name: 'Backend',
      type: 'coding',
      provider: 'herdr',
      supportedTools: ['git', 'tests'],
      assignedVerticalIds: ['v02-backend'],
      assignedProjectId: 'p1',
      maxConcurrentRuns: 4,
      preferredCliId: 'codex',
    });

    const assignable = await api.getOrganisationAgents();
    expect(calls.at(-1)?.path).toBe('/agents');
    expect(assignable.agents[0]).toMatchObject({
      id: 'a1',
      runtime: 'opencode',
      system_prompt: 'Own the server side.',
    });
  });

  it('sends canonical snake_case requests to /agents for create, update, install and remove', async () => {
    response = registration;
    const created = await api.registerAgent({
      name: 'UI Bot',
      provider: 'herdr',
      type: 'coding',
      model: 'auto',
      systemPrompt: 'Be helpful',
      assignedProjectId: 'p1',
      assignedVerticalIds: ['v02-backend'],
      supportedTools: ['git'],
    });
    expect(calls.at(-1)?.path).toBe('/agents');
    expect(calls.at(-1)?.method).toBe('POST');
    expect(JSON.parse(calls.at(-1)?.body ?? '{}')).toMatchObject({
      name: 'UI Bot',
      runtime: 'opencode',
      command: 'opencode',
      system_prompt: 'Be helpful',
      allowed_tools: ['git'],
      project_id: 'p1',
      assigned_vertical_ids: ['v02-backend'],
    });
    expect(created.agent.id).toBe('a1');

    await api.updateAgent('a1', {
      name: 'Renamed',
      systemPrompt: 'New prompt',
      supportedTools: ['tests'],
      preferredCliId: undefined,
      projectPermissions: [],
    });
    expect(calls.at(-1)?.path).toBe('/agents/a1');
    expect(calls.at(-1)?.method).toBe('PATCH');
    expect(JSON.parse(calls.at(-1)?.body ?? '{}')).toMatchObject({
      name: 'Renamed',
      system_prompt: 'New prompt',
      allowed_tools: ['tests'],
      preferred_cli_id: null,
      project_permissions: [],
      project_id: null,
    });

    const installed = await api.installAgent({
      name: 'Reviewer',
      slug: 'catalog-test-reviewer',
      instructions: 'Review every diff.',
    });
    expect(calls.at(-1)?.path).toBe('/agents');
    expect(JSON.parse(calls.at(-1)?.body ?? '{}')).toMatchObject({
      name: 'Reviewer',
      slug: 'catalog-test-reviewer',
      system_prompt: 'Review every diff.',
      runtime: 'opencode',
      command: 'opencode',
    });
    expect(installed.id).toBe('a1');

    await api.removeAgent('a1');
    expect(calls.at(-1)?.path).toBe('/agents/a1');
    expect(calls.at(-1)?.method).toBe('DELETE');
    expect(calls.every((call) => !call.path.includes('team-agents'))).toBe(true);
  });
});
