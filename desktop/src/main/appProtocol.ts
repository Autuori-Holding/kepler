// Kepler's page loads from app://kepler, served from out/renderer, rather than from file://. It is an origin of its own, so
// script in it can't read local files, and 'self' in its Content-Security-Policy is Kepler's renderer and nothing else.
// Every response carries that policy as a header (csp.ts), for the deployment this computer is on.
import { net, protocol, type Session } from 'electron';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rendererCsp } from './csp';

export const APP_PAGE = 'app://kepler/index.html';
/** An empty page on Kepler's origin, for the windows that only copy its storage (fileStorage.ts). */
export const BLANK_PAGE = 'app://kepler/blank.html';

/** Where app://kepler/ is served from. */
export const rendererDir = (): string => join(__dirname, '../renderer');

/** Makes app: a standard, secure scheme that fetch and the code cache work on. Call before `ready`. */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);
}

/**
 * The file under `root` that `url` names: only app://kepler/ URLs, and never anything outside `root`. A backslash, which
 * Windows reads as a separator, is never in a renderer file's name. Null for the rest.
 */
export function appFile(url: string, root: string): string | null {
  let u: URL, path: string;
  try {
    u = new URL(url);
    path = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  if (u.protocol !== 'app:' || u.host !== 'kepler' || /[\0\\]/.test(path)) return null;
  const dir = resolve(root), file = resolve(dir, `.${path}`);
  return file.startsWith(dir + sep) ? file : null;
}

let held: Promise<unknown> = Promise.resolve();

/** Holds Kepler's pages, though not the blank one, until `until` settles: the first launch copies storage before them. */
export const holdPages = (until: Promise<unknown>): void => {
  held = until.catch(() => undefined);
};

let policy = rendererCsp('');

/**
 * Points the policy Kepler's pages get at the deployment at `url`. Answers whether that changed it: a page that is
 * already open keeps the policy it loaded with, so it needs a reload to reach the new deployment.
 */
export function pagesReach(url: string): boolean {
  const next = rendererCsp(url);
  if (next === policy) return false;
  policy = next;
  return true;
}

const served = new WeakSet<Session>();

/** Serves app://kepler/ on one Electron session: the default one, and each account's own (accounts.ts). */
export function serveApp(ses: Session): void {
  if (served.has(ses)) return;
  served.add(ses);
  ses.protocol.handle('app', async (req) => {
    const root = rendererDir(), file = appFile(req.url, root);
    if (!file) return new Response(null, { status: 404 });
    if (file !== appFile(BLANK_PAGE, root)) await held;
    const res = await net.fetch(pathToFileURL(file).href).catch(() => null);
    if (!res) return new Response(null, { status: 404 });
    const headers = new Headers(res.headers);
    headers.set('Content-Security-Policy', policy);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  });
}
