// The desktop app opens the system browser for sign-in and waits on a loopback listener. The page in
// the browser stores the listener and state while the sign-in runs, then hands the finished token back
// to the desktop app instead of keeping the browser signed in.
import { api, setSessionToken } from './apiClient';
import type { UserPublic } from '../../../shared/commandCenter';

const CALLBACK_KEY = 'kepler.auth.desktop.callback';
const STATE_KEY = 'kepler.auth.desktop.state';
const ERROR_KEY = 'kepler.auth.error';

function desktopCallback(value: string | null, state: string | null): { callback: string; state: string } | null {
  if (!value || !state || state.length > 160) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:') return null;
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) return null;
    if (!url.port || url.pathname !== '/callback') return null;
    url.search = '';
    url.hash = '';
    return { callback: url.toString(), state };
  } catch {
    return null;
  }
}

function loginErrorText(code: string): string {
  switch (code) {
    case 'not_allowed':
      return 'This account is not allowed for this workspace.';
    case 'cancelled':
      return 'Sign-in was cancelled.';
    case 'github_failed':
      return 'GitHub sign-in failed. Try again.';
    case 'missing_code':
    case 'state_mismatch':
      return 'The sign-in response was not valid. Try again.';
    default:
      return 'Sign-in could not be completed. Try again.';
  }
}

function cleanAuthParams(): void {
  const url = new URL(window.location.href);
  for (const key of ['login_code', 'login_error', 'desktop_callback', 'state']) {
    url.searchParams.delete(key);
  }
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

export function takeAuthError(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const error = window.sessionStorage.getItem(ERROR_KEY);
    if (error) window.sessionStorage.removeItem(ERROR_KEY);
    return error;
  } catch {
    return null;
  }
}

export function handBackToDesktop(
  token: string,
  navigate: (url: string) => void = (url) => window.location.replace(url),
): boolean {
  if (typeof window === 'undefined') return false;
  let callback: string | null = null;
  let state: string | null = null;
  try {
    callback = window.sessionStorage.getItem(CALLBACK_KEY);
    state = window.sessionStorage.getItem(STATE_KEY);
    window.sessionStorage.removeItem(CALLBACK_KEY);
    window.sessionStorage.removeItem(STATE_KEY);
  } catch {
    return false;
  }
  if (!callback || !state) return false;
  const target = new URL(callback);
  target.searchParams.set('token', token);
  target.searchParams.set('state', state);
  navigate(target.toString());
  return true;
}

/**
 * Reads the desktop callback and the OIDC login result from the URL, cleans the query string, and
 * either hands the exchanged token to the desktop listener or returns the new session for this page.
 */
export async function completeBrowserAuth(): Promise<{ token: string; user: UserPublic } | null> {
  const url = new URL(window.location.href);
  const params = url.searchParams;
  const callback = desktopCallback(params.get('desktop_callback'), params.get('state'));
  if (callback) {
    try {
      window.sessionStorage.setItem(CALLBACK_KEY, callback.callback);
      window.sessionStorage.setItem(STATE_KEY, callback.state);
    } catch {
      // Storage may be unavailable; sign-in still works in this tab.
    }
  }
  const loginError = params.get('login_error');
  if (loginError) {
    try {
      window.sessionStorage.setItem(ERROR_KEY, loginErrorText(loginError));
    } catch {
      // Ignore storage failures.
    }
  }
  const loginCode = params.get('login_code');
  if (['login_code', 'login_error', 'desktop_callback', 'state'].some((key) => params.has(key))) {
    cleanAuthParams();
  }
  if (!loginCode) return null;
  try {
    const auth = await api.exchangeOidcLogin(loginCode);
    setSessionToken(auth.token);
    handBackToDesktop(auth.token);
    return auth;
  } catch (err) {
    try {
      window.sessionStorage.setItem(
        ERROR_KEY,
        err instanceof Error && err.message ? err.message : 'The sign-in link expired. Try again.',
      );
    } catch {
      // Ignore storage failures.
    }
    return null;
  }
}
