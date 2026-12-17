// Copy and download for a picture or video in the main window; the window's right-click menu asks for them,
// and a download's toast offers Reveal in Finder. Fetches go through the window's session, like the player's. Every
// file written here is quarantined, so macOS and Windows check it like a download from the web if it's ever opened.
import { app, clipboard, ClipboardItem, shell, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { MediaEvent } from '../shared/bridge';
import { downloadName, freeName } from '../shared/downloads';
import { opensInApp, safeFileName } from './attachments';
import { ipcHandle, ipcOn } from './guard';
import { t } from '../shared/i18n';

const EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/heic': '.heic', 'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };
const saved = new Set<string>();

/**
 * The bytes behind a picture or video the window shows: decoded from a data: URL, or fetched from an https: link
 * through the window's session. Any other scheme (file:, http:, a custom one) is refused before anything is fetched.
 */
export async function fetchMedia(ses: Pick<Electron.Session, 'fetch'>, url: string): Promise<{ data: Buffer; type: string }> {
  const inline = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(url);
  if (inline) return { data: inline[2] ? Buffer.from(inline[3], 'base64') : Buffer.from(decodeURIComponent(inline[3])), type: inline[1] };
  if (URL.parse(url)?.protocol !== 'https:') throw new Error('Kepler saves pictures and videos only from https links');
  const res = await ses.fetch(url);
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  return { data: Buffer.from(await res.arrayBuffer()), type: (res.headers.get('content-type') ?? '').split(';')[0].trim() };
}

/** The file's own name when the URL ends in one, else "kepler image 2026-10-20 13.05.12.png". */
function fileName(url: string, type: string, kind: 'image' | 'video'): string {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').replace(/[/:\\]/g, '-');
    if (/^[^.].*\.[a-z0-9]{2,5}$/i.test(last) && opensInApp(last)) return last;
  } catch {
    // data: URLs and odd paths fall through to a dated name.
  }
  const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
  return `Kepler ${kind} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}${EXT[type] ?? (kind === 'video' ? '.mp4' : '.png')}`;
}

const freePath = (dir: string, name: string): string => join(dir, freeName(name, (n) => existsSync(join(dir, n))));

/**
 * Marks a file as from the internet, as a browser does for a download: com.apple.quarantine on a Mac, and on Windows a
 * Zone.Identifier stream (the Mark of the Web) naming the https site the bytes came from, so SmartScreen, Protected
 * View and Office's macro block apply to it.
 */
async function writeQuarantined(path: string, data: Buffer, from?: string): Promise<void> {
  await writeFile(path, data);
  if (process.platform === 'darwin') await promisify(execFile)('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${Math.floor(Date.now() / 1000).toString(16)};kepler;`, path]);
  if (process.platform === 'win32') {
    const site = URL.parse(from ?? '');
    await writeFile(`${path}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\n${site?.protocol === 'https:' ? `HostUrl=${site.origin}\r\n` : ''}`);
  }
}

const send = (w: BrowserWindow, e: MediaEvent) => !w.isDestroyed() && w.webContents.send('media', e);
const failed = (w: BrowserWindow, what: string) => (e: unknown) => send(w, { kind: 'error', text: `Couldn’t ${what}: ${e instanceof Error ? e.message : String(e)}` });

async function download(w: BrowserWindow, url: string, kind: 'image' | 'video'): Promise<void> {
  const { data, type } = await fetchMedia(w.webContents.session, url);
  const path = freePath(app.getPath('downloads'), fileName(url, type, kind));
  await writeQuarantined(path, data, url);
  saved.add(path);
  send(w, { kind: 'saved', path, name: parse(path).base });
}

/** Puts the video on the clipboard as a file, so it pastes into Finder, Slack or Messages. */
async function copyVideo(w: BrowserWindow, url: string): Promise<void> {
  const { data, type } = await fetchMedia(w.webContents.session, url);
  const path = join(await mkdtemp(join(tmpdir(), 'kepler-')), fileName(url, type, 'video'));
  await writeQuarantined(path, data, url);
  await clipboard.write([new ClipboardItem({ 'electron application/osclipboard;format="public.file-url"': pathToFileURL(path).href })]);
  send(w, { kind: 'copied', what: 'Video' });
}

/** The main window's copy and download, asked for by Kepler's own right-click menu (renderer/src/MediaMenu.tsx). */
export function mediaActions(w: BrowserWindow): void {
  const mine = (e: Electron.IpcMainEvent) => e.sender === w.webContents;
  ipcOn('media:copy', (e, { url, kind, x, y }: { url: string; kind: 'image' | 'video'; x: number; y: number }) => {
    if (!mine(e)) return;
    if (kind === 'video') return void copyVideo(w, url).catch(failed(w, 'copy the video'));
    w.webContents.copyImageAt(Math.round(x), Math.round(y));
    send(w, { kind: 'copied', what: 'Image' });
  });
  ipcOn('media:download', (e, { url, kind }: { url: string; kind: 'image' | 'video' }) => {
    if (mine(e)) void download(w, url, kind).catch(failed(w, `download the ${kind}`));
  });
}

/**
 * Saves a chat file to ~/Downloads under its own name, numbered like a browser's when taken: the bytes this device
 * has, or the file behind its https link (the original, asked for just before). Answers where it went, or why it couldn't.
 */
ipcHandle('file:download', async (e, { name, data, url }: { name: string; data?: ArrayBuffer; url?: string }): Promise<{ path: string; name: string } | { error: string }> => {
  try {
    let bytes: Buffer;
    if (data) bytes = Buffer.from(data);
    else {
      if (!url || new URL(url).protocol !== 'https:') return { error: t('shell.media.noDownload') };
      const res = await e.sender.session.fetch(url);
      if (!res.ok) return { error: t('shell.media.badLink', { status: String(res.status) }) };
      bytes = Buffer.from(await res.arrayBuffer());
    }
    const path = freePath(app.getPath('downloads'), downloadName(String(name)));
    await writeQuarantined(path, bytes, url);
    saved.add(path);
    return { path, name: parse(path).base };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
});

/** The most a Captain file's first-page preview fetches. */
export const PDF_BYTES = 20 * 1024 * 1024;

/**
 * The PDF behind a Captain file's https link, for its first-page preview (renderer/src/Captains.tsx): Kepler's page may
 * only talk to its deployment (csp.ts), so main fetches it. Null for anything that isn't a PDF of at most PDF_BYTES.
 */
ipcHandle('file:pdf', async (e, url: unknown): Promise<ArrayBuffer | null> => {
  try {
    if (typeof url !== 'string' || URL.parse(url)?.protocol !== 'https:') return null;
    const res = await e.sender.session.fetch(url);
    if (!res.ok || Number(res.headers.get('content-length') ?? 0) > PDF_BYTES) return null;
    const bytes = await res.arrayBuffer();
    return bytes.byteLength <= PDF_BYTES && new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-' ? bytes : null;
  } catch {
    return null;
  }
});

ipcOn('media:reveal', (_e, path: string) => {
  if (saved.has(path)) shell.showItemInFolder(path);
});

/**
 * Opens an attachment in the app the Mac uses for its kind (Preview, Pages, QuickTime…): the bytes this device still
 * has, or the file behind a signed https link, are written under its cleaned name to a private temp folder first, since
 * a system viewer needs a file with an extension. A kind that could run code is never opened: the sender gets a
 * `held` media event, whose toast offers Reveal in Finder. Answers null once it opened or was held, else why it couldn't.
 */
ipcHandle('file:open', async (e, { name, data, url }: { name: string; data?: ArrayBuffer; url?: string }): Promise<string | null> => {
  try {
    let bytes: Buffer;
    if (data) bytes = Buffer.from(data);
    else {
      if (!url || new URL(url).protocol !== 'https:') return t('shell.media.noOpen');
      const res = await e.sender.session.fetch(url);
      if (!res.ok) return t('shell.media.badLink', { status: String(res.status) });
      bytes = Buffer.from(await res.arrayBuffer());
    }
    const path = join(await mkdtemp(join(tmpdir(), 'kepler-open-')), safeFileName(String(name)));
    await writeQuarantined(path, bytes, url);
    if (!opensInApp(path)) {
      saved.add(path);
      e.sender.send('media', { kind: 'held', path, name: parse(path).base } satisfies MediaEvent);
      return null;
    }
    const failed = await shell.openPath(path);
    return failed || null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
});
