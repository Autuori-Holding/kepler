import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { AuthStatus, GoogleSignInConfig } from '../api/types';
import { useAuth, type AuthMode } from '../auth/AuthProvider';
import { googleSignInAvailable, preloadGoogleSignIn } from '../auth/firebaseGoogle';
import { Brand } from '../components/Brand';
import { AlertIcon } from '../components/Icons';

export function AuthPage() {
  const { signIn, signInWithGoogle, pending, error, clearError } = useAuth();
  const [mode, setMode] = useState<AuthMode>('login');
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [google, setGoogle] = useState<GoogleSignInConfig | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Closed registration (claimed workspace, or KEPLER_ALLOW_SIGNUP=false) hides the second tab. Until the server answers, or if
  // it cannot be asked, the tab stays: a failed lookup must not lock a first owner out of creating the account.
  const [signupOpen, setSignupOpen] = useState(true);

  useEffect(() => {
    let live = true;
    api
      .authStatus()
      .then((next) => {
        if (!live) return;
        setStatus(next);
        setSignupOpen(next.signupOpen);
        if (!next.signupOpen) setMode('login');
      })
      .catch(() => {});
    api
      .googleConfig()
      .then((config) => {
        if (live && googleSignInAvailable(config)) setGoogle(config);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  function switchMode(next: AuthMode) {
    setMode(next);
    clearError();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      await signIn(mode, email, password);
    } catch {
      // The provider exposes the error message above the form.
    }
  }

  async function onGoogle(): Promise<void> {
    if (!google) return;
    try {
      await signInWithGoogle(google);
    } catch {
      // The provider exposes the error message above the form.
    }
  }

  function onGitHub(): void {
    clearError();
    window.location.assign(api.oidcLoginUrl('github'));
  }

  const githubConfigured = Boolean(status?.oidcProviders?.some((provider) => provider.id === 'github' && provider.configured));
  const hasExternalProviders = Boolean(google) || githubConfigured;

  return (
    <div className="k-auth">
      <div className="k-auth__glow" aria-hidden />
      <section className="k-auth__intro">
        <Brand width={148} />
        <h1 className="k-auth__headline">A workspace for engineering with coding agents.</h1>
        <p className="k-auth__lede">
          You describe a change. An orchestrator writes the orders, workers carry them out in isolated
          worktrees, a second model reviews, and the result lands on a branch.
        </p>
        <ul className="k-auth__points">
          <li>Projects, runs and orders in one place.</li>
          <li>Every result comes with commands, exit codes and evidence.</li>
          <li>Open source. Self-hosted. No cloud account required.</li>
        </ul>
        <p className="k-auth__foot">Kepler · open source</p>
      </section>

      <section className="k-auth__panel" aria-labelledby="auth-title">
        <div className="k-auth__panel-head">
          <p className="k-eyebrow">Welcome back</p>
          <h2 id="auth-title" className="k-auth__title">
            {mode === 'login' ? 'Sign in to your workspace' : 'Create your workspace'}
          </h2>
          <p className="k-description">
            {mode === 'login'
              ? 'Use the account that owns this Kepler instance.'
              : 'One account creates an organization and its first project space.'}
          </p>
        </div>

        {hasExternalProviders && (
          <div className="k-auth__providers">
            {google && (
              <button
                type="button"
                className="k-social-btn"
                onClick={() => void onGoogle()}
                onPointerDown={preloadGoogleSignIn}
                disabled={pending}
              >
                Continue with Google
              </button>
            )}
            {githubConfigured && (
              <button type="button" className="k-social-btn" onClick={onGitHub} disabled={pending}>
                Continue with GitHub
              </button>
            )}
            <div className="k-auth__divider"><span>or continue with email</span></div>
          </div>
        )}

        {signupOpen && (
          <div className="k-tabs" role="tablist" aria-label="Authentication">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={mode === 'login' ? 'is-active' : ''}
              onClick={() => switchMode('login')}
            >
              Sign in
            </button>
          {signupOpen && (
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'register'}
              className={mode === 'register' ? 'is-active' : ''}
              onClick={() => switchMode('register')}
            >
              Create account
            </button>
          )}
          </div>
        )}

        <form className="k-form" onSubmit={onSubmit}>
          <label className="k-field">
            <span className="k-field__label">Email</span>
            <input
              className="k-input"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@company.com"
            />
          </label>

          <label className="k-field">
            <span className="k-field__label">Password</span>
            <input
              className="k-input"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required
              minLength={mode === 'register' ? 8 : 1}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={mode === 'register' ? 'At least 8 characters' : 'Your password'}
            />
          </label>

          {error && (
            <div className="k-auth__error" role="alert">
              <AlertIcon size={16} />
              <span>{error}</span>
            </div>
          )}

          <button type="submit" className="k-button k-button--primary k-button--wide" disabled={pending}>
            {pending ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create workspace'}
          </button>
        </form>

        <p className="k-auth__note">
          Sessions stay in this tab. Close it and the token is gone.
        </p>
        <p className="k-auth__note">
          Built by <a href="https://studiocentos.com" target="_blank" rel="noopener">StudioCentOS</a>
        </p>
      </section>
    </div>
  );
}
