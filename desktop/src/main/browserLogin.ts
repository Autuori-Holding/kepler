// Browser sign-in for the desktop app: the system browser owns the OAuth popup, and the web client
// hands the finished Kepler session back to a one-shot loopback listener in this process.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { shell } from 'electron';

export interface BrowserLoginResult {
  token: string;
}

let active: Promise<BrowserLoginResult> | null = null;

function sameState(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f1a;color:#f8fafc;font:16px/1.6 system-ui,sans-serif;text-align:center;padding:24px}main{max-width:28rem}h1{font-size:1.4rem;margin:0 0 .5rem}p{color:#a8b3c8;margin:0}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

/** Opens `<origin>/app/` in the system browser and waits for the loopback callback with the token. */
export function startBrowserLogin(origin: string): Promise<BrowserLoginResult> {
  if (active) return active;
  active = new Promise<BrowserLoginResult>((resolve, reject) => {
    const state = randomBytes(24).toString('hex');
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const server = createServer((request, response) => {
      let url: URL;
      try {
        url = new URL(request.url ?? '/', 'http://127.0.0.1');
      } catch {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Bad request');
        return;
      }
      if (request.method !== 'GET' || url.pathname !== '/callback') {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
      }
      const providedState = url.searchParams.get('state') ?? '';
      const token = url.searchParams.get('token') ?? '';
      if (!token || !sameState(providedState, state)) {
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(page('Sign-in failed', 'Return to Kepler and try again.'));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(page('Signed in', 'You can close this tab and return to Kepler.'));
      finish(() => resolve({ token }));
    });

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      active = null;
      action();
    };

    server.once('error', (error) => {
      finish(() => reject(new Error(`Could not start the browser sign-in listener: ${error.message}`)));
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        finish(() => reject(new Error('Could not start the browser sign-in listener.')));
        return;
      }
      const callback = `http://127.0.0.1:${address.port}/callback`;
      const target = new URL('/app/', origin);
      target.searchParams.set('desktop_callback', callback);
      target.searchParams.set('state', state);
      timer = setTimeout(() => {
        finish(() => reject(new Error('The browser sign-in timed out. Try again.')));
      }, 5 * 60 * 1000);
      void shell.openExternal(target.toString()).catch((error: unknown) => {
        finish(() => reject(new Error(`Could not open the browser: ${error instanceof Error ? error.message : String(error)}`)));
      });
    });
  });
  return active;
}
