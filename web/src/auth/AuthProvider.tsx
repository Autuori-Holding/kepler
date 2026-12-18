import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, getToken, setToken, UNAUTHORIZED_EVENT } from '../api/client';
import type { AuthResponse, GoogleSignInConfig, Organization, User } from '../api/types';
import { googleSignInAvailable, requestGoogleIdToken } from './firebaseGoogle';

export type AuthMode = 'login' | 'register';

export interface Session {
  user: User;
  organization: Organization;
  role: string;
}

interface AuthValue {
  session: Session | null;
  ready: boolean;
  pending: boolean;
  error: string | null;
  signIn: (mode: AuthMode, email: string, password: string) => Promise<void>;
  signInWithGoogle: (config: GoogleSignInConfig) => Promise<void>;
  signOut: () => Promise<void>;
  clearError: () => void;
}

const SESSION_KEY = 'kepler.auth.session';
const DESKTOP_CALLBACK_KEY = 'kepler.auth.desktop.callback';
const DESKTOP_STATE_KEY = 'kepler.auth.desktop.state';

const AuthContext = createContext<AuthValue | null>(null);

function readSession(): Session | null {
  if (!getToken()) return null;
  const raw = sessionStorage.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Session;
  } catch {
    return null;
  }
}

function writeSession(session: Session | null): void {
  if (session) {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } else {
    sessionStorage.removeItem(SESSION_KEY);
  }
}

function sessionFor(auth: AuthResponse): Session {
  return { user: auth.user, organization: auth.organization, role: auth.role };
}

/** Loopback address the desktop app listens on for the browser sign-in return. */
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

function loginErrorText(code: string | null): string | null {
  if (!code) return null;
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

function forgetAuthParams(): void {
  const url = new URL(window.location.href);
  for (const key of ['login_code', 'login_error', 'desktop_callback', 'state']) {
    url.searchParams.delete(key);
  }
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

function handBackToDesktop(token: string): boolean {
  const callback = sessionStorage.getItem(DESKTOP_CALLBACK_KEY);
  const state = sessionStorage.getItem(DESKTOP_STATE_KEY);
  if (!callback || !state) return false;
  sessionStorage.removeItem(DESKTOP_CALLBACK_KEY);
  sessionStorage.removeItem(DESKTOP_STATE_KEY);
  const target = new URL(callback);
  target.searchParams.set('token', token);
  target.searchParams.set('state', state);
  window.location.replace(target.toString());
  return true;
}

const exchanges = new Map<string, Promise<AuthResponse>>();

function exchangeOnce(code: string): Promise<AuthResponse> {
  let pending = exchanges.get(code);
  if (!pending) {
    pending = api.exchangeOidcLogin(code);
    exchanges.set(code, pending);
    void pending.finally(() => exchanges.delete(code)).catch(() => undefined);
  }
  return pending;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(() => readSession());
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clear = useCallback(() => {
    setToken(null);
    writeSession(null);
    setSession(null);
  }, []);

  const applyAuth = useCallback((auth: AuthResponse): boolean => {
    if (handBackToDesktop(auth.token)) return true;
    const next = sessionFor(auth);
    setToken(auth.token);
    writeSession(next);
    setSession(next);
    return false;
  }, []);

  useEffect(() => {
    const onUnauthorized = () => {
      writeSession(null);
      setSession(null);
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const callback = desktopCallback(params.get('desktop_callback'), params.get('state'));
    if (callback) {
      sessionStorage.setItem(DESKTOP_CALLBACK_KEY, callback.callback);
      sessionStorage.setItem(DESKTOP_STATE_KEY, callback.state);
    }
    const loginCode = params.get('login_code');
    const loginError = params.get('login_error');
    if (loginCode || loginError || params.has('desktop_callback') || params.has('state')) forgetAuthParams();
    if (loginError) setError(loginErrorText(loginError));

    async function init() {
      if (loginCode) {
        try {
          const auth = await exchangeOnce(loginCode);
          if (cancelled) return;
          applyAuth(auth);
        } catch (cause) {
          if (!cancelled) {
            setError(cause instanceof Error && cause.message ? cause.message : 'The sign-in link expired. Try again.');
          }
        } finally {
          if (!cancelled) setReady(true);
        }
        return;
      }

      const current = readSession();
      if (!current) {
        const token = getToken();
        if (!token || !handBackToDesktop(token)) {
          if (!cancelled) setReady(true);
        }
        return;
      }

      try {
        const me = await api.me();
        if (cancelled) return;
        const next: Session = {
          user: me.user,
          organization: me.organization,
          role: me.role,
        };
        writeSession(next);
        setSession(next);
        const token = getToken();
        if (token) handBackToDesktop(token);
      } catch {
        if (!cancelled) clear();
      } finally {
        if (!cancelled) setReady(true);
      }
    }

    void init();
    return () => {
      cancelled = true;
    };
  }, [applyAuth, clear]);

  const signIn = useCallback(async (mode: AuthMode, email: string, password: string) => {
    setPending(true);
    setError(null);
    try {
      const auth = mode === 'login' ? await api.login(email, password) : await api.register(email, password);
      applyAuth(auth);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign in failed');
      throw cause;
    } finally {
      setPending(false);
    }
  }, [applyAuth]);

  const signInWithGoogle = useCallback(async (config: GoogleSignInConfig) => {
    if (!googleSignInAvailable(config)) {
      const cause = new Error('Google sign-in is not configured.');
      setError(cause.message);
      throw cause;
    }
    setPending(true);
    setError(null);
    try {
      const idToken = await requestGoogleIdToken(config);
      const auth = await api.googleSignIn(idToken);
      applyAuth(auth);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Google sign-in failed');
      throw cause;
    } finally {
      setPending(false);
    }
  }, [applyAuth]);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // The local session is cleared even when the server session is already gone.
    } finally {
      clear();
    }
  }, [clear]);

  const value = useMemo<AuthValue>(
    () => ({
      session,
      ready,
      pending,
      error,
      signIn,
      signInWithGoogle,
      signOut,
      clearError: () => setError(null),
    }),
    [session, ready, pending, error, signIn, signInWithGoogle, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
