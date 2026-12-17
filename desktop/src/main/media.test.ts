import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const on = new Map<string, (e: { sender: unknown }, arg: unknown) => void>();
const handle = new Map<string, (e: { sender: unknown }, arg: unknown) => unknown>();
const paths = vi.hoisted(() => ({ downloads: '/nonexistent' }));
const shell = vi.hoisted(() => ({ openPath: vi.fn(async (_path: string) => '') }));
const streams = vi.hoisted(() => new Map<string, string>());
vi.mock('electron', () => ({ app: { getPath: () => paths.downloads }, clipboard: {}, ClipboardItem: class {}, shell }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile = async (path: string, data: string | Buffer) => (path.endsWith(':Zone.Identifier') ? void streams.set(path, String(data)) : real.writeFile(path, data));
  return { ...real, writeFile, default: { ...real, writeFile } };
});
vi.mock('./guard', () => ({ ipcHandle: (channel: string, fn: (e: { sender: unknown }, arg: unknown) => unknown) => handle.set(channel, fn), ipcOn: (channel: string, fn: (e: { sender: unknown }, arg: unknown) => void) => on.set(channel, fn) }));
const { fetchMedia, mediaActions, PDF_BYTES } = await import('./media');

const session = (status = 200) => ({ fetch: vi.fn(async () => new Response('bytes', { status, headers: { 'content-type': 'image/png; charset=binary' } })) });

describe('fetchMedia', () => {
  it('fetches an https picture through the window’s session', async () => {
    const ses = session();
    const got = await fetchMedia(ses, 'https://cdn.example.com/a/photo.png');
    expect(ses.fetch).toHaveBeenCalledWith('https://cdn.example.com/a/photo.png');
    expect(got).toEqual({ data: Buffer.from('bytes'), type: 'image/png' });
  });

  it('decodes a data: URL without fetching anything', async () => {
    const ses = session();
    expect(await fetchMedia(ses, 'data:image/png;base64,' + Buffer.from('png').toString('base64'))).toEqual({ data: Buffer.from('png'), type: 'image/png' });
    expect(await fetchMedia(ses, 'data:image/svg+xml,%3Csvg%2F%3E')).toEqual({ data: Buffer.from('<svg/>'), type: 'image/svg+xml' });
    expect(ses.fetch).not.toHaveBeenCalled();
  });

  it('refuses every other scheme before it fetches', async () => {
    const ses = session();
    for (const url of ['file:///etc/passwd', 'FILE:///Users/sam/.ssh/id_ed25519', 'file://localhost/etc/hosts', 'kepler://media/1', 'x-custom:thing', 'http://127.0.0.1:3210/api/storage/1', 'http://localhost:8080/admin', 'http://cdn.example.com/a.png', 'blob:https://cdn.example.com/1', 'javascript:alert(1)', 'about:blank', 'ftp://example.com/a.png', '/etc/passwd', 'not a url', '']) {
      await expect(fetchMedia(ses, url), url).rejects.toThrow('Kepler saves pictures and videos only from https links');
    }
    expect(ses.fetch).not.toHaveBeenCalled();
  });

  it('says what the server answered when the fetch fails', async () => {
    await expect(fetchMedia(session(404), 'https://cdn.example.com/gone.png')).rejects.toThrow('the server answered 404');
  });
});

describe('the window’s Download menu item', () => {
  it('turns a file: URL into an error toast and fetches nothing', async () => {
    const send = vi.fn(), ses = session();
    const w = { isDestroyed: () => false, webContents: { session: ses, send } };
    mediaActions(w as never);
    on.get('media:download')!({ sender: w.webContents }, { url: 'file:///etc/passwd', kind: 'image' });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenCalledWith('media', { kind: 'error', text: 'Couldn’t download the image: Kepler saves pictures and videos only from https links' });
    expect(ses.fetch).not.toHaveBeenCalled();
  });
});

describe('a chat file saved to Downloads', () => {
  it('drops the invisible characters that could disguise its extension', async () => {
    paths.downloads = mkdtempSync(join(tmpdir(), 'kepler-downloads-'));
    const saved = await handle.get('file:download')!({ sender: {} }, { name: 'invoice\u202Efdp.command', data: new TextEncoder().encode('bytes').buffer });
    expect(saved).toEqual({ path: join(paths.downloads, 'invoicefdp.command'), name: 'invoicefdp.command' });
    expect(readdirSync(paths.downloads)).toEqual(['invoicefdp.command']);
    rmSync(paths.downloads, { recursive: true });
  });
});

describe('the Mark of the Web on Windows', () => {
  const platform = process.platform;
  const runOn = (os: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: os, configurable: true });
  const bytes = () => new TextEncoder().encode('bytes').buffer;
  afterEach(() => {
    runOn(platform);
    streams.clear();
    shell.openPath.mockClear();
  });

  it('marks a download as from the internet, naming the https site it came from', async () => {
    runOn('win32');
    paths.downloads = mkdtempSync(join(tmpdir(), 'kepler-downloads-'));
    const fetched = (await handle.get('file:download')!({ sender: { session: session() } }, { name: 'invoice.pdf.exe', url: 'https://files.example.com/f/1/invoice.pdf.exe?sig=abc' })) as { path: string };
    expect(fetched.path).toBe(join(paths.downloads, 'invoice.pdf.exe'));
    expect(streams.get(`${fetched.path}:Zone.Identifier`)).toBe('[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://files.example.com\r\n');
    const kept = (await handle.get('file:download')!({ sender: {} }, { name: 'notes.txt', data: bytes() })) as { path: string };
    expect(streams.get(`${kept.path}:Zone.Identifier`)).toBe('[ZoneTransfer]\r\nZoneId=3\r\n');
    expect(readdirSync(paths.downloads).sort()).toEqual(['invoice.pdf.exe', 'notes.txt']);
    rmSync(paths.downloads, { recursive: true });
  });

  it('marks a file it opens, and only shows a legacy Office file or RTF instead of opening it', async () => {
    runOn('win32');
    for (const name of ['budget.doc', 'Q3.xls', 'deck.ppt', 'letter.rtf']) {
      const sender = { send: vi.fn() };
      expect(await handle.get('file:open')!({ sender }, { name, data: bytes() })).toBeNull();
      const [, held] = sender.send.mock.calls[0] as [string, { kind: string; path: string }];
      expect(held).toMatchObject({ kind: 'held', name });
      expect(streams.get(`${held.path}:Zone.Identifier`)).toBe('[ZoneTransfer]\r\nZoneId=3\r\n');
    }
    expect(shell.openPath).not.toHaveBeenCalled();
    expect(await handle.get('file:open')!({ sender: { send: vi.fn() } }, { name: 'notes.docx', data: bytes() })).toBeNull();
    expect(shell.openPath).toHaveBeenCalledTimes(1);
    expect(streams.get(`${shell.openPath.mock.calls[0]![0]}:Zone.Identifier`)).toBe('[ZoneTransfer]\r\nZoneId=3\r\n');
  });

  it('writes no Zone.Identifier stream on another platform', async () => {
    runOn('linux');
    await handle.get('file:open')!({ sender: { send: vi.fn() } }, { name: 'notes.docx', data: bytes() });
    expect(shell.openPath).toHaveBeenCalledTimes(1);
    expect(streams.size).toBe(0);
  });
});

describe('a Captain PDF’s preview bytes', () => {
  const pdf = new TextEncoder().encode('%PDF-1.7 a page');
  const from = (body: BodyInit | null, init: ResponseInit = {}) => ({ fetch: vi.fn(async () => new Response(body, init)) });
  const read = (ses: unknown, url: unknown) => handle.get('file:pdf')!({ sender: { session: ses } }, url) as Promise<ArrayBuffer | null>;

  it('fetches a PDF behind an https link through the window’s session', async () => {
    const ses = from(pdf, { headers: { 'content-type': 'application/pdf' } });
    expect(new Uint8Array((await read(ses, 'https://files.example.com/f/1/plan.pdf?sig=abc'))!)).toEqual(pdf);
    expect(ses.fetch).toHaveBeenCalledWith('https://files.example.com/f/1/plan.pdf?sig=abc');
  });

  it('answers null for any other link, without fetching it', async () => {
    const ses = from(pdf);
    for (const url of ['http://files.example.com/plan.pdf', 'http://127.0.0.1:3210/api/storage/1', 'file:///etc/passwd', 'data:application/pdf;base64,JVBERi0=', 'blob:app://kepler/1', 'javascript:alert(1)', 'not a url', '', 42, null]) expect(await read(ses, url), String(url)).toBeNull();
    expect(ses.fetch).not.toHaveBeenCalled();
  });

  it('answers null for what isn’t a PDF, a failed fetch, or one past PDF_BYTES', async () => {
    expect(await read(from('<html>sign in</html>', { headers: { 'content-type': 'application/pdf' } }), 'https://files.example.com/a.pdf')).toBeNull();
    expect(await read(from(pdf, { status: 403 }), 'https://files.example.com/a.pdf')).toBeNull();
    expect(await read(from(pdf, { headers: { 'content-length': String(PDF_BYTES + 1) } }), 'https://files.example.com/a.pdf')).toBeNull();
    expect(await read(from(new Uint8Array(PDF_BYTES + 1).fill(37)), 'https://files.example.com/a.pdf')).toBeNull();
    expect(await read({ fetch: vi.fn(async () => Promise.reject(new Error('net::ERR_NAME_NOT_RESOLVED'))) }, 'https://files.example.com/a.pdf')).toBeNull();
  });
});
