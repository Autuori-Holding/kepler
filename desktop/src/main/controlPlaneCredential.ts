// The control plane's credential, resolved at every launch.
//
// `scripts/start-local.sh` creates the local credential in `$XDG_RUNTIME_DIR/kepler/credential` at
// login and never writes it to disk. `~/.config/KEPLER/control-plane.env` can only hold the one a
// person typed for a remote control plane, so its copy goes stale at the next login: the API then
// answers every call with 403 and the window quietly falls back to the local store, where the model
// menu says "The engine offers no model" and the agent list is empty. For a loopback control plane
// the live runtime file wins; a remote one keeps the configured credential.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** True when the control plane runs on this machine, where the runtime credential is the real one. */
export function isLoopbackControlPlane(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  try {
    return LOOPBACK.has(new URL(url.trim()).hostname);
  } catch {
    return false;
  }
}

/** `$XDG_RUNTIME_DIR/kepler/credential`, the file `start-local.sh` creates and the API reads. */
export function runtimeCredentialPath(env: NodeJS.ProcessEnv): string {
  const runtime = env.XDG_RUNTIME_DIR?.trim();
  return join(runtime || `/run/user/${process.getuid?.() ?? 0}`, 'kepler', 'credential');
}

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/**
 * Replaces the credential with the runtime one when the control plane is local. Returns the value
 * it adopted, or `null` when nothing changed. The value is never logged.
 */
export function adoptRuntimeCredential(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string | null = readText,
): string | null {
  if (!isLoopbackControlPlane(env.KEPLER_CONTROL_PLANE_URL)) return null;
  const live = read(runtimeCredentialPath(env))?.trim();
  if (!live) return null;
  env.KEPLER_DESKTOP_CREDENTIAL = live;
  return live;
}
