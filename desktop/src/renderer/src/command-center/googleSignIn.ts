// Firebase Authentication fills the Google popup and returns an ID token; the control plane verifies
// the token, so the browser keeps no Firebase session. The SDK is loaded from gstatic only when the
// Google button is used, and no dependency is added to the desktop bundle.

interface FirebaseProvider {
  setCustomParameters(params: Record<string, string>): void;
}

interface FirebaseUser {
  getIdToken(force?: boolean): Promise<string>;
}

interface FirebaseAuthInstance {
  signInWithPopup(provider: FirebaseProvider): Promise<{ user: FirebaseUser | null }>;
  signOut(): Promise<void>;
}

interface FirebaseApp {
  auth(): FirebaseAuthInstance;
}

interface FirebaseNamespace {
  apps: unknown[];
  app(name?: string): FirebaseApp;
  initializeApp(
    config: { apiKey: string; authDomain: string; projectId: string },
    name?: string,
  ): FirebaseApp;
  auth: { GoogleAuthProvider: new () => FirebaseProvider };
}

export interface GoogleSignInConfig {
  enabled: boolean;
  clientId?: string;
  projectId?: string;
  apiKey?: string;
  authDomain?: string;
}

const SDK = '10.14.1';
const scripts = new Map<string, Promise<void>>();

function loadScript(src: string): Promise<void> {
  const pending = scripts.get(src);
  if (pending) return pending;
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      scripts.delete(src);
      reject(new Error('Could not load Google sign-in. Check the network and try again.'));
    };
    document.head.appendChild(script);
  });
  scripts.set(src, promise);
  return promise;
}

/** firebase-auth-compat needs firebase-app-compat to have created firebase.INTERNAL first. */
async function loadFirebase(): Promise<FirebaseNamespace> {
  await loadScript(`https://www.gstatic.com/firebasejs/${SDK}/firebase-app-compat.js`);
  await loadScript(`https://www.gstatic.com/firebasejs/${SDK}/firebase-auth-compat.js`);
  const firebase = (window as unknown as { firebase?: FirebaseNamespace }).firebase;
  if (!firebase) throw new Error('Could not load Google sign-in. Try again.');
  return firebase;
}

export function googleSignInAvailable(config: GoogleSignInConfig | null | undefined): config is GoogleSignInConfig & {
  apiKey: string;
  authDomain: string;
  projectId: string;
} {
  return Boolean(config?.enabled && config.apiKey && config.authDomain && config.projectId);
}

/**
 * The control plane marks the Google provider as configured exactly when it serves the Google
 * config (`/auth/google/config` answers 404 otherwise). Asking anyway prints a failed request in the
 * console of every sign-in page and fails Lighthouse's errors-in-console audit.
 */
export function googleConfigAdvertised(
  providers: ReadonlyArray<{ id: string; configured: boolean }> | undefined,
): boolean {
  return (providers ?? []).some((provider) => provider.id === 'google' && provider.configured);
}

/** Start loading the SDK on the pointer down, before the click opens the popup. */
export function preloadGoogleSignIn(): void {
  if (typeof window === 'undefined') return;
  void loadFirebase().catch(() => undefined);
}

function errorCode(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

function messageFor(code: string | null): string {
  if (code === 'auth/popup-blocked') return 'The browser blocked the Google sign-in window. Allow popups for this site and try again.';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return 'Google sign-in was cancelled.';
  if (code === 'auth/unauthorized-domain') return 'This domain is not authorized for Google sign-in.';
  if (code === 'auth/network-request-failed') return 'Google sign-in could not reach the network. Try again.';
  if (code === 'auth/operation-not-allowed') return 'Google sign-in is not enabled for this project.';
  return 'Google sign-in failed. Try again.';
}

export async function requestGoogleIdToken(
  config: GoogleSignInConfig & { apiKey: string; authDomain: string; projectId: string },
): Promise<string> {
  const firebase = await loadFirebase();
  const name = `kepler-${config.projectId}`;
  let app: FirebaseApp;
  try {
    app = firebase.app(name);
  } catch {
    app = firebase.initializeApp(
      { apiKey: config.apiKey, authDomain: config.authDomain, projectId: config.projectId },
      name,
    );
  }
  const auth = app.auth();
  const provider = new firebase.auth.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const result = await auth.signInWithPopup(provider);
    const token = await result.user?.getIdToken(true);
    await auth.signOut().catch(() => undefined);
    if (!token) throw new Error('Google did not return an identity. Try again.');
    return token;
  } catch (error) {
    if (error instanceof Error && (error.message === 'Google did not return an identity. Try again.' || error.message.startsWith('Could not load Google sign-in'))) {
      throw error;
    }
    throw new Error(messageFor(errorCode(error)));
  }
}
