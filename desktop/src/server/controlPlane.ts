
/**
 * Client for the Rust control plane (`crates/control-plane`).
 *
 * The desktop is not a backend for the domains any more: it opens a local session with
 * `POST /api/v1/desktop/session` (header `x-kepler-desktop-credential`) and then calls the
 * Rust API with the returned bearer token.
 *
 * Neither the credential nor the token is ever written to a log or an error message.
 */

export interface ControlPlaneConfig {
  readonly url: string;
  readonly credential: string;
}

const SESSION_PATH = '/api/v1/desktop/session';
const REQUEST_TIMEOUT_MS = 5_000;

export class ControlPlaneError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ControlPlaneError';
    this.status = status;
  }
}

/**
 * Reads `KEPLER_CONTROL_PLANE_URL` and `KEPLER_DESKTOP_CREDENTIAL`.
 * Missing or empty values mean "no control plane", not a broken one: the desktop keeps its
 * current local behaviour. The values are never logged.
 */
export function controlPlaneConfig(env: NodeJS.ProcessEnv = process.env): ControlPlaneConfig | null {
  const url = env.KEPLER_CONTROL_PLANE_URL?.trim();
  const credential = env.KEPLER_DESKTOP_CREDENTIAL?.trim();
  if (!url || !credential) return null;
  return { url: url.replace(/\/+$/, ''), credential };
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ControlPlaneError('control plane request timed out');
    }
    throw new ControlPlaneError('control plane request failed');
  } finally {
    clearTimeout(timer);
  }
}

// The token lives in memory for the lifetime of the process, and is dropped on a 401.
let cachedToken: string | null = null;

/** Test seam: forget the cached token and force the next call to open a session. */
export function resetControlPlaneTokenCache(): void {
  cachedToken = null;
}

async function createDesktopSession(config: ControlPlaneConfig): Promise<string> {
  const response = await fetchWithTimeout(`${config.url}${SESSION_PATH}`, {
    method: 'POST',
    headers: { 'x-kepler-desktop-credential': config.credential },
  });
  if (!response.ok) {
    throw new ControlPlaneError(`desktop session rejected (HTTP ${response.status})`, response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ControlPlaneError('desktop session returned invalid JSON');
  }
  const token = (body as { token?: unknown } | null)?.token;
  if (typeof token !== 'string' || !token) {
    throw new ControlPlaneError('desktop session returned no token');
  }
  return token;
}

/** Returns the control-plane token, or `null` when the control plane is not configured. */
export async function getDesktopToken(): Promise<string | null> {
  const config = controlPlaneConfig();
  if (!config) return null;
  if (cachedToken) return cachedToken;
  cachedToken = await createDesktopSession(config);
  return cachedToken;
}
