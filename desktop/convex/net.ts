// What Kepler's backend fetches from servers outside it: every fetch here has a time limit and a size limit, never follows
// a redirect while it carries a key or goes to a URL a user gave, and a user's URL must be https and public.
//
// "Public" is judged by the URL's host, not by the address it resolves to: Convex's runtime resolves and connects inside
// fetch, and offers no way to resolve first, pin the address, or read the address a response came from. So a DNS name
// that resolves to a private address, or one rebound to it between checks, still passes. Names from the well-known
// services that map a name to any address (nip.io and the like) are refused. On Convex's cloud the backend runs on
// Convex's network, not the owner's; a self-hosted backend relies on its own network setup (docs/self-hosting.md).
import { ProviderError } from './providers/shared';

declare const process: { env: Record<string, string | undefined> };

export const MB = 1024 * 1024;

/** Hosts a backend on this machine answers on. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A backend running on this machine: its CONVEX_CLOUD_URL is localhost. */
export function localBackend(): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(process.env.CONVEX_CLOUD_URL ?? '').hostname);
  } catch {
    return false;
  }
}

export const PRIVATE_URL = 'Kepler won’t connect to a private or local address. A self-hosted backend can allow it with KEPLER_ALLOW_PRIVATE_URLS=1.';
export const HTTPS_ONLY = 'Use an https:// address. Only a server on the same computer as a self-hosted backend can use http://.';

/** Loopback, private, shared (CGNAT), link-local, benchmarking, multicast and reserved IPv4 ranges, as [base, prefix bits]. */
const PRIVATE_V4: [number, number][] = [[0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xe0000000, 3]];
const privateV4 = (n: number): boolean => PRIVATE_V4.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));

/** The eight groups of an IPv6 host as the URL parser writes it (`[::ffff:7f00:1]`), or null for any other host. */
function v6(host: string): number[] | null {
  if (!host.startsWith('[')) return null;
  const [head = '', tail] = host.slice(1, -1).split('::'), groups = (s?: string) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const a = groups(head), b = groups(tail);
  return [...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b];
}

/** Services whose names resolve to whatever address the name spells, private ones included (10.0.0.1.nip.io). */
const ANY_ADDRESS = /(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|traefik\.me|backname\.io)$/;

/**
 * A host that names this machine or a private network: localhost, *.localhost, *.local and *.internal names, names that
 * spell an address (ANY_ADDRESS), and private IPv4 and IPv6 addresses, IPv4 inside IPv6 included. The URL parser has already turned 2130706433 or 0x7f.1 into 127.0.0.1.
 */
export function privateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host) || ANY_ADDRESS.test(host)) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) return privateV4(v4.slice(1).reduce((n, x) => n * 256 + Number(x), 0));
  const g = v6(host);
  if (!g) return false;
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(6) || (zeros(5) && g[5] === 0xffff) || (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))) return privateV4(((g[6]! << 16) | g[7]!) >>> 0);
  if (g[0] === 0x2002) return privateV4(((g[1]! << 16) | g[2]!) >>> 0);
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00;
}

const loopback = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '[::1]';

/**
 * Why Kepler won't fetch a URL a user gave, or null when it may: it must be https and public. A backend with
 * KEPLER_ALLOW_PRIVATE_URLS=1 may reach private addresses too, and http:// on this computer. A backend that only says it is
 * local doesn't: a self-hosted Docker backend reports 127.0.0.1 unless its origins are set, wherever it runs.
 */
export function urlRefusal(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'That isn’t a URL';
  }
  const open = process.env.KEPLER_ALLOW_PRIVATE_URLS === '1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && open && loopback(u.hostname))) return HTTPS_ONLY;
  return !open && privateHost(u.hostname) ? PRIVATE_URL : null;
}

/** A path segment that looks like a key: long with letters and digits, or prefixed like one (fc-, sk-, key_). */
const SECRETISH = /^(?=[\w-]*[A-Za-z])(?=[\w-]*\d)[\w-]{20,}$|^(fc|sk|pk|key|api|token)[-_]\S{6,}$/i;

/**
 * A URL as the apps see it: its origin and path with every segment that looks like a key, and every query value, as
 * "…". Some servers take their key in the URL, so a stored URL is never shown whole; what fetches keeps the stored one.
 */
export function maskUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  const query = [...u.searchParams.keys()].map((k) => k + '=…').join('&');
  return u.origin + u.pathname.split('/').map((s) => (SECRETISH.test(s) ? '…' : s)).join('/') + (query ? '?' + query : '');
}

export interface Limits {
  /** Names the server in errors. */
  name: string;
  timeoutMs: number;
  maxBytes: number;
  /** A URL a user gave: checked with urlRefusal first, and never redirected. */
  userUrl?: boolean;
}

/**
 * fetch with limits, returning the response and its body as text. It gives up after `timeoutMs` or once the body passes
 * `maxBytes` (an SSE stream included), and a request that sends a key or goes to a user's URL doesn't follow a redirect:
 * the 3xx is an error. Every failure is a ProviderError that names the server and carries none of its reply.
 */
export async function fetchText(url: string, init: RequestInit & { headers?: Record<string, string> }, l: Limits): Promise<{ res: Response; text: string }> {
  const { res, body } = await fetchBytes(url, init, l);
  return { res, text: new TextDecoder().decode(body) };
}

/** fetchText's fetch, with the same limits, returning the body as bytes: for a file, such as an image to store. */
export async function fetchBytes(url: string, init: RequestInit & { headers?: Record<string, string> }, l: Limits): Promise<{ res: Response; body: Uint8Array<ArrayBuffer> }> {
  const why = l.userUrl ? urlRefusal(url) : null;
  if (why) throw new ProviderError(why, 400, 'url_refused');
  const keyed = Object.keys(init.headers ?? {}).some((h) => /authorization|key|token|secret/i.test(h));
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), l.timeoutMs);
  const tooBig = () => new ProviderError(`${l.name} sent a reply over ${Math.round(l.maxBytes / MB)} MB, more than Kepler reads`, 502);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal, ...(keyed || l.userUrl ? { redirect: 'manual' as const } : {}) });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      void res.body?.cancel().catch(() => undefined);
      throw new ProviderError(`${l.name} answered with a redirect, which Kepler doesn’t follow. Use the address it redirects to.`, res.status || 302);
    }
    if (Number(res.headers.get('content-length')) > l.maxBytes) throw tooBig();
    const chunks: Uint8Array[] = [], reader = res.body?.getReader();
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > l.maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw tooBig();
      }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    chunks.reduce((at, c) => (body.set(c, at), at + c.byteLength), 0);
    return { res, body };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (ac.signal.aborted) throw new ProviderError(`${l.name} didn’t answer within ${Math.round(l.timeoutMs / 1000)} seconds`, 504);
    throw new ProviderError(`${l.name} didn’t answer (${e instanceof Error ? e.message : 'network error'})`, 502);
  } finally {
    clearTimeout(timer);
  }
}
