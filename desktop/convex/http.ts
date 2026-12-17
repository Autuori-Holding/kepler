import { httpRouter } from 'convex/server';
import { internal } from './_generated/api';
import { auth } from './auth';
import { httpAction } from './_generated/server';
import { providers } from './providers';
import { receive as slackEvents } from './slackEvents';
import { serveImage as inboxImage, serve as slackFile } from './fileProxy';
import type { Provider } from './providers/shared';
import { privacyPage } from './privacy';
import { bindRow, sealTokens } from './tokens';
import { FLOWER } from './flower';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

const NAMES: Record<Provider, string> = { google: 'Google Calendar', asana: 'Asana', slack: 'Slack', [CANVAS]: CANVAS_NAME };

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(ok: boolean, title: string, detail: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1f;--muted:#6b6f76;--line:#e6e6e9;--acc:#E44DE4}
@media (prefers-color-scheme:dark){:root{--bg:#121214;--fg:#ececef;--muted:#8a8f98;--line:#26262b;--acc:#FF6FFF}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:320px;padding:20px;border:1px solid var(--line);border-radius:10px}
.mark{display:block;fill:${ok ? 'var(--acc)' : '#eb5757'};margin-bottom:10px}
h1{margin:0 0 4px;font-size:14px;font-weight:500;letter-spacing:-.01em}p{margin:0;color:var(--muted)}
</style></head><body><main>${FLOWER}<h1>${escape(title)}</h1><p>${escape(detail)}</p></main></body></html>`;
  return new Response(html, { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

const callback = (provider: Provider) => httpAction(async (ctx, req) => {
  const params = new URL(req.url).searchParams;
  const code = params.get('code'), state = params.get('state'), denied = params.get('error');
  const name = NAMES[provider];
  const verifier = state ? await ctx.runMutation(internal.integrations.consumeState, { state, provider }) : null;
  if (verifier === null) {
    return page(false, `Couldn't connect ${name}`, 'This link expired or was already used. Start again from Kepler settings.');
  }
  if (denied || !code) return page(false, `${name} wasn't connected`, 'Access was not granted. You can close this tab.');
  try {
    const connected = await sealTokens(await providers[provider].exchange(code, verifier || undefined), '');
    await bindRow(ctx, 'connections', await ctx.runMutation(internal.integrations.saveConnection, { provider, ...connected }));
  } catch (e) {
    console.warn(`oauth ${provider}: ${e instanceof Error ? e.message : String(e)}`);
    return page(false, `Couldn't connect ${name}`, 'Something went wrong. Try again from Kepler settings.');
  }
  return page(true, 'Connected. You can close this tab.', `${name} is syncing to kepler.`);
});

const http = httpRouter();
auth.addHttpRoutes(http);
for (const provider of ['google', 'asana', 'slack', CANVAS] as const) {
  http.route({ path: `/oauth/${provider}/callback`, method: 'GET', handler: callback(provider) });
}

http.route({ path: '/slack/events', method: 'POST', handler: slackEvents });
http.route({ path: '/slack/file', method: 'GET', handler: slackFile });
http.route({ path: '/inbox/image', method: 'GET', handler: inboxImage });

http.route({ path: '/privacy', method: 'GET', handler: httpAction(async () => privacyPage()) });

export default http;
