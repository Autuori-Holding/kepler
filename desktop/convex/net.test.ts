import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchBytes, fetchText, HTTPS_ONLY, maskUrl, MB, PRIVATE_URL, privateHost, urlRefusal } from './net';
import { ProviderError } from './providers/shared';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const cloud = () => vi.stubEnv('CONVEX_CLOUD_URL', 'https://happy-otter-123.convex.cloud');

describe('urlRefusal on a cloud backend', () => {
  beforeEach(cloud);

  it('takes a public https URL', () => {
    for (const url of ['https://mcp.example.com/mcp', 'https://93.184.215.14/v1', 'https://[2606:4700::1111]/mcp', 'https://example.com.evil.test/']) expect(urlRefusal(url), url).toBeNull();
  });

  it('refuses private, local and metadata addresses in every spelling the URL parser accepts', () => {
    const hosts = [
      'localhost', 'LOCALHOST.', 'agent.localhost', 'printer.local', 'metadata.google.internal',
      '127.0.0.1', '127.1', '2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '0.0.0.0', '0',
      '10.0.0.8', '172.16.0.1', '172.31.255.255', '192.168.1.20', '100.64.0.1', '100.127.255.254', '169.254.169.254', '198.18.0.1', '224.0.0.1', '255.255.255.255',
      '[::1]', '[::]', '[fd00::1]', '[fc00::1]', '[fe80::1]', '[ff02::1]', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]', '[::ffff:7f00:1]', '[::127.0.0.1]', '[64:ff9b::a9fe:a9fe]', '[2002:a00:1::]',
    ];
    for (const host of hosts) expect(urlRefusal(`https://${host}/mcp`), host).toBe(PRIVATE_URL);
  });

  it('reads a numeric host as the address it stands for', () => {
    expect(new URL('http://2130706433').hostname).toBe('127.0.0.1');
    expect(privateHost(new URL('https://2130706433').hostname)).toBe(true);
    expect(privateHost(new URL('https://[::ffff:10.1.2.3]').hostname)).toBe(true);
    expect(privateHost(new URL('https://172.32.0.1').hostname)).toBe(false);
    for (const host of ['10.0.0.1.nip.io', '127-0-0-1.sslip.io', 'app.localtest.me', 'LVH.ME.']) expect(privateHost(host)).toBe(true);
    expect(privateHost('nip.io.example.com')).toBe(false);
    expect(privateHost(new URL('https://100.128.0.1').hostname)).toBe(false);
  });

  it('wants https, even for this computer', () => {
    expect(urlRefusal('http://mcp.example.com/mcp')).toBe(HTTPS_ONLY);
    expect(urlRefusal('http://localhost:8000/mcp')).toBe(HTTPS_ONLY);
    expect(urlRefusal('ftp://mcp.example.com')).toBe(HTTPS_ONLY);
    expect(urlRefusal('not a url')).toBe('That isn’t a URL');
  });

  it('takes private addresses with KEPLER_ALLOW_PRIVATE_URLS=1, and http only for this computer', () => {
    vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
    expect(urlRefusal('https://192.168.1.20/v1')).toBeNull();
    expect(urlRefusal('http://localhost:11434/v1')).toBeNull();
    expect(urlRefusal('http://127.0.0.1:8000/mcp')).toBeNull();
    expect(urlRefusal('http://[::1]:8000/mcp')).toBeNull();
    expect(urlRefusal('http://192.168.1.20/v1')).toBe(HTTPS_ONLY);
    vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', 'true');
    expect(urlRefusal('https://192.168.1.20/v1')).toBe(PRIVATE_URL);
  });
});

describe('urlRefusal on a backend that says it is local', () => {
  it('refuses private addresses and http like a cloud backend, since a Docker backend with default origins says so wherever it runs', () => {
    for (const local of ['http://127.0.0.1:3210', 'http://localhost:3210', 'http://[::1]:3210']) {
      vi.stubEnv('CONVEX_CLOUD_URL', local);
      expect(urlRefusal('http://localhost:11434/v1'), local).toBe(HTTPS_ONLY);
      expect(urlRefusal('https://10.0.0.8/mcp'), local).toBe(PRIVATE_URL);
      expect(urlRefusal('https://169.254.169.254/latest'), local).toBe(PRIVATE_URL);
      expect(urlRefusal('https://mcp.example.com/mcp'), local).toBeNull();
    }
  });

  it('takes private addresses, and http on this computer, with KEPLER_ALLOW_PRIVATE_URLS=1 as pnpm run setup sets it', () => {
    vi.stubEnv('CONVEX_CLOUD_URL', 'http://127.0.0.1:3210');
    vi.stubEnv('KEPLER_ALLOW_PRIVATE_URLS', '1');
    expect(urlRefusal('http://localhost:11434/v1')).toBeNull();
    expect(urlRefusal('https://10.0.0.8/mcp')).toBeNull();
    expect(urlRefusal('http://10.0.0.8/mcp')).toBe(HTTPS_ONLY);
  });
});

describe('maskUrl', () => {
  it('masks a key in the path and every query value, keeping the origin', () => {
    expect(maskUrl('https://mcp.example.com/fc-1a2b3c4d5e6f7a8b9c0d/v2/mcp')).toBe('https://mcp.example.com/…/v2/mcp');
    expect(maskUrl('https://mcp.example.com/a1B2c3D4e5F6g7H8i9J0k1L2/mcp')).toBe('https://mcp.example.com/…/mcp');
    expect(maskUrl('https://mcp.example.com/mcp?api_key=abc&team=acme')).toBe('https://mcp.example.com/mcp?api_key=…&team=…');
    expect(maskUrl('https://api.example.com/sk-abcdef12/v1')).toBe('https://api.example.com/…/v1');
    expect(maskUrl('https://user:pass@example.com/v1#frag')).toBe('https://example.com/v1');
  });

  it('leaves an ordinary URL as it is', () => {
    for (const url of ['https://openrouter.ai/api/v1', 'https://docs.example.com/mcp', 'http://localhost:11434/v1', 'https://agent.example.com/kepler/2025-06-18', 'https://mcp.example.com/server_endpoints_v2']) expect(maskUrl(url)).toBe(url);
  });
});

/** A body that arrives in `chunks` of `size` bytes. */
const stream = (chunks: number, size: number) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({ pull: (c) => (sent++ < chunks ? c.enqueue(new Uint8Array(size).fill(97)) : c.close()) });
};

describe('fetchText', () => {
  const limits = { name: 'Docs', timeoutMs: 30_000, maxBytes: MB };

  it('returns the body, and asks fetch not to follow redirects when it sends a key or the URL is a user’s', async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => (seen.push(init), new Response('{"ok":true}'))));
    expect((await fetchText('https://docs.example.com/mcp', { headers: { authorization: 'Bearer t' } }, limits)).text).toBe('{"ok":true}');
    await fetchText('https://docs.example.com/mcp', { headers: { 'x-api-key': 'k' } }, limits);
    await fetchText('https://docs.example.com/mcp', {}, { ...limits, userUrl: true });
    await fetchText('https://docs.example.com/mcp', {}, limits);
    expect(seen.map((i) => i.redirect)).toEqual(['manual', 'manual', 'manual', undefined]);
    expect(seen.every((i) => i.signal instanceof AbortSignal)).toBe(true);
  });

  it('treats a redirect as an error, without its body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('secret page', { status: 302, headers: { location: 'http://169.254.169.254/' } })));
    const e = await fetchText('https://docs.example.com/mcp', { headers: { authorization: 'Bearer t' } }, limits).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).message).toBe('Docs answered with a redirect, which Kepler doesn’t follow. Use the address it redirects to.');
    expect((e as ProviderError).status).toBe(302);
  });

  it('stops reading past the size limit, an SSE stream included', async () => {
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new TextEncoder().encode('data: ' + 'x'.repeat(64 * 1024) + '\n\n')), cancel }), { headers: { 'content-type': 'text/event-stream' } })));
    await expect(fetchText('https://docs.example.com/mcp', {}, limits)).rejects.toThrow('Docs sent a reply over 1 MB, more than Kepler reads');
    expect(cancel).toHaveBeenCalled();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream(4, 256 * 1024))));
    expect((await fetchText('https://docs.example.com/mcp', {}, limits)).text).toHaveLength(MB);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'content-length': String(MB + 1) } })));
    await expect(fetchText('https://docs.example.com/mcp', {}, limits)).rejects.toThrow('over 1 MB');
  });

  it('gives up after the time limit, while waiting or while reading', async () => {
    vi.useFakeTimers();
    const hang = (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    vi.stubGlobal('fetch', vi.fn(hang));
    const waiting = expect(fetchText('https://docs.example.com/mcp', {}, limits)).rejects.toThrow('Docs didn’t answer within 30 seconds');
    await vi.advanceTimersByTimeAsync(30_001);
    await waiting;
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => new Response(new ReadableStream({ start: (c) => init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) }))));
    const reading = expect(fetchText('https://docs.example.com/mcp', {}, limits)).rejects.toThrow('Docs didn’t answer within 30 seconds');
    await vi.advanceTimersByTimeAsync(30_001);
    await reading;
  });

  it('says a server that can’t be reached in plain words', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }));
    await expect(fetchText('https://docs.example.com/mcp', {}, limits)).rejects.toThrow('Docs didn’t answer (fetch failed)');
  });

  it('refuses a user’s private URL before anything is sent', async () => {
    cloud();
    const f = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', f);
    await expect(fetchText('https://169.254.169.254/latest/meta-data', {}, { ...limits, userUrl: true })).rejects.toThrow(PRIVATE_URL);
    await expect(fetchText('https://169.254.169.254/latest/meta-data', {}, limits)).resolves.toBeTruthy();
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('fetchBytes', () => {
  const limits = { name: 'Slack', timeoutMs: 30_000, maxBytes: MB };

  it('returns a file’s bytes as they came, under the same limits as fetchText', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xd8]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(png)));
    expect((await fetchBytes('https://files.example.com/shot.png', { headers: { authorization: 'Bearer t' } }, limits)).body).toEqual(png);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(MB + 1))));
    await expect(fetchBytes('https://files.example.com/big.png', {}, limits)).rejects.toThrow('Slack sent a reply over 1 MB, more than Kepler reads');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 301, headers: { location: 'https://elsewhere.example/' } })));
    await expect(fetchBytes('https://files.example.com/moved.png', { headers: { authorization: 'Bearer t' } }, limits)).rejects.toThrow('redirect');
  });
});
