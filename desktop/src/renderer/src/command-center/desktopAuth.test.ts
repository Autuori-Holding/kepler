// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetModules();
  fetchMock.mockReset();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/app/');
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('browser desktop sign-in handoff', () => {
  it('remembers a loopback callback, cleans the query, and hands the token back', async () => {
    window.history.replaceState(
      null,
      '',
      '/app/?desktop_callback=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&state=abc',
    );
    const { completeBrowserAuth, handBackToDesktop } = await import('./desktopAuth');
    await completeBrowserAuth();
    expect(window.location.search).toBe('');
    const navigate = vi.fn();
    expect(handBackToDesktop('tok_123', navigate)).toBe(true);
    expect(navigate).toHaveBeenCalledWith('http://127.0.0.1:41234/callback?token=tok_123&state=abc');
  });

  it('ignores callbacks that do not point at a loopback listener', async () => {
    window.history.replaceState(null, '', '/app/?desktop_callback=https%3A%2F%2Fevil.test%2Fcallback&state=abc');
    const { completeBrowserAuth, handBackToDesktop } = await import('./desktopAuth');
    await completeBrowserAuth();
    expect(handBackToDesktop('tok_123', vi.fn())).toBe(false);
  });

  it('exchanges an OIDC login code and keeps the token in memory when no desktop callback is present', async () => {
    window.history.replaceState(null, '', '/app/?login_code=code_abc');
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ token: 'tok_oidc', user: { id: 'u1', email: 'a@b.c', name: 'A', role: 'owner' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { completeBrowserAuth } = await import('./desktopAuth');
    const auth = await completeBrowserAuth();
    expect(auth?.token).toBe('tok_oidc');
    expect(window.location.search).toBe('');
    const apiClient = await import('./apiClient');
    expect(apiClient.getSessionToken()).toBe('tok_oidc');
  });
});
