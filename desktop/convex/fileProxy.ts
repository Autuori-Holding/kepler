// Slack files need the user's token, so thread images and videos load through kepler: a signed, expiring URL per file
// that this HTTP action checks before fetching the file from Slack with the connection's token. Inbox images copied
// into storage load the same way, so a copied link stops working once it expires. Apps re-sign each link window
// (@shared/fileLinks), so a link lives 1 to 2 hours; app builds from before that get the old 2 to 3 days.
declare const process: { env: Record<string, string | undefined> };
import { internal } from './_generated/api';
import { httpAction } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { siteUrl } from './config';
import { accessToken } from './integrations';
import { SLACK_FILE } from './providers/slack';
import { LINK_WINDOW_MS } from '../src/shared/fileLinks';

const DAY = 86_400_000;
/** How long Slack has to start answering for a file; the body then streams as long as it takes, so videos play. */
const SLACK_WAIT_MS = 30_000;
/** FILE_PROXY_SECRET's least length: one link shows a signature, and a short secret could be guessed from it offline. */
const MIN_SECRET = 32;
const b64url = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));

async function mac(data: string): Promise<string> {
  const secret = process.env.FILE_PROXY_SECRET;
  if (!secret) throw new Error('FILE_PROXY_SECRET is not set');
  if (secret.length < MIN_SECRET) throw new Error(`FILE_PROXY_SECRET is shorter than ${MIN_SECRET} characters, so Kepler won’t sign file links with it. Set a random one: openssl rand -hex 32`);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))));
}

/**
 * How long a link lives. A `window` link expires at the end of the next link window, so 1 to 2 hours, and stays the same
 * within a window so it caches. A `legacy` link expires at the end of the day after tomorrow (UTC), for app builds that
 * don't send a window and so never re-sign; remove it once every build sends one.
 */
export type Lifetime = 'window' | 'legacy';

/**
 * The lifetime for a call that sent `window` or didn't. The value only makes the call new each window; the expiry
 * always comes from this server's clock.
 */
export const lifetimeFor = (window: number | undefined): Lifetime => (window === undefined ? 'legacy' : 'window');

const expiry = (now: number, lifetime: Lifetime) =>
  String(lifetime === 'window' ? Math.floor(now / LINK_WINDOW_MS) * LINK_WINDOW_MS + 2 * LINK_WINDOW_MS : Math.floor(now / DAY) * DAY + 2 * DAY);

/** Whether `s` signs `data` and `e` is still ahead, compared in constant time. */
async function valid(data: string, e: string, s: string): Promise<boolean> {
  if (!(Number(e) >= Date.now())) return false;
  const expected = await mac(data);
  let diff = expected.length ^ s.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ s.charCodeAt(i);
  return diff === 0;
}

/** Headers for a served file: only images (not SVG), video and audio show inline; nothing can run script or be sniffed into another type. */
function fileHeaders(type: string): Headers {
  return new Headers({
    'Content-Type': type,
    'Cache-Control': 'private, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': /^(image\/(?!svg\+xml)|video\/|audio\/)/i.test(type.trim()) ? 'inline' : 'attachment',
  });
}

export function signer(connectionId: string, lifetime: Lifetime = 'window', now = Date.now()): (url: string) => Promise<string> {
  const e = expiry(now, lifetime);
  return async (url) => {
    const u = b64url(url);
    return `${siteUrl()}/slack/file?c=${connectionId}&u=${u}&e=${e}&s=${await mac(`${connectionId}|${u}|${e}`)}`;
  };
}

/**
 * Serves a signed Slack file. Range requests pass through so videos seek. Only images (not SVG), video and audio show
 * inline; anything else downloads, and nothing it serves can run script or be sniffed into another type.
 */
export const serve = httpAction(async (ctx, req) => {
  const q = new URL(req.url).searchParams;
  const c = q.get('c') ?? '', u = q.get('u') ?? '', e = q.get('e') ?? '', s = q.get('s') ?? '';
  if (!c || !u || !(await valid(`${c}|${u}|${e}`, e, s))) return new Response('expired or invalid', { status: 403 });
  const url = unb64url(u);
  if (!SLACK_FILE.test(url)) return new Response('not a Slack file', { status: 400 });
  const conn = await ctx.runQuery(internal.integrations.getConnection, { id: c as Id<'connections'> });
  if (!conn) return new Response('not connected', { status: 404 });
  const range = req.headers.get('range');
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), SLACK_WAIT_MS);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken(ctx, conn)}`, ...(range ? { Range: range } : {}) }, redirect: 'manual', signal: ac.signal })
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  if (!res?.ok) {
    void res?.body?.cancel().catch(() => undefined);
    return new Response('unavailable', { status: 502 });
  }
  const headers = fileHeaders(res.headers.get('content-type') ?? 'application/octet-stream');
  for (const h of ['Content-Range', 'Accept-Ranges', 'Content-Length']) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
});

/**
 * Signs an inbox image's storage id with the same expiry as a Slack file, so the apps never get a permanent storage URL.
 * Null when FILE_PROXY_SECRET isn't set or is too short to sign with.
 */
export function imageSigner(lifetime: Lifetime = 'window', now = Date.now()): ((storageId: string) => Promise<string>) | null {
  if ((process.env.FILE_PROXY_SECRET ?? '').length < MIN_SECRET) return null;
  const e = expiry(now, lifetime);
  return async (id) => `${siteUrl()}/inbox/image?f=${encodeURIComponent(id)}&e=${e}&s=${await mac(`image|${id}|${e}`)}`;
}

/** Serves a signed inbox image from storage. */
export const serveImage = httpAction(async (ctx, req) => {
  const q = new URL(req.url).searchParams;
  const f = q.get('f') ?? '', e = q.get('e') ?? '', s = q.get('s') ?? '';
  if (!f || !(await valid(`image|${f}|${e}`, e, s))) return new Response('expired or invalid', { status: 403 });
  const blob = await ctx.storage.get(f as Id<'_storage'>);
  if (!blob) return new Response('not found', { status: 404 });
  const headers = fileHeaders(blob.type || 'application/octet-stream');
  headers.set('Content-Length', String(blob.size));
  return new Response(blob, { headers });
});
