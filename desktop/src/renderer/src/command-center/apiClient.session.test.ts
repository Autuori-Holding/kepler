import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadInitialWorkspaceSession } from './apiClient';

interface Call { path: string; method: string }

let calls: Call[] = [];
let responses: Record<string, { status: number; text: string }> = {};

beforeEach(() => {
  calls = [];
  responses = {};
  (globalThis as unknown as { window: unknown }).window = {
    kepler: {
      requestCommandCenter: vi.fn(async (request: Call) => {
        calls.push(request);
        return responses[request.path] ?? { status: 404, text: '{"error":"not found"}' };
      }),
    },
  };
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('desktop initial session', () => {
  it('falls through to the login screen when a remote control plane has no sidecar session route', async () => {
    responses['/auth/status'] = {
      status: 200,
      text: JSON.stringify({ claimed: true, organizationName: 'Remote org', oidcProviders: [], signupOpen: false }),
    };
    const result = await loadInitialWorkspaceSession(true);
    expect(calls.map((call) => call.path)).toEqual(['/desktop/session', '/auth/status']);
    expect(result.user).toBeNull();
    expect(result.authStatus.claimed).toBe(true);
    expect(result.authStatus.organizationName).toBe('Remote org');
  });

  it('keeps the sidecar session when the desktop control plane is loopback', async () => {
    responses['/desktop/session'] = {
      status: 200,
      text: JSON.stringify({
        token: 'session-token',
        user: { id: 'u1', email: 'owner@local.test', role: 'owner', organizationId: 'o1' },
      }),
    };
    responses['/auth/status'] = { status: 200, text: JSON.stringify({ claimed: true, organizationName: 'Local org' }) };
    const result = await loadInitialWorkspaceSession(true);
    expect(result.user?.id).toBe('u1');
    expect(calls.map((call) => call.path)).toEqual(['/desktop/session', '/auth/status']);
  });
});
