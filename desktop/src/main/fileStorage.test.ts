import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A browser's IndexedDB, as far as the copy uses it, with requests that answer on a later tick. */
class FakeIndexedDB {
  /** When set, opening a database fails with this, as a browser does when it can't write the folder. */
  refuse = '';
  dbs = new Map<string, { version: number; stores: Map<string, { keyPath: string | null; autoIncrement: boolean; data: Map<string, unknown> }> }>();
  databases = async () => [...this.dbs].map(([name, d]) => ({ name, version: d.version }));
  open(name: string, version?: number) {
    const r: { result?: unknown; error?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void } = {};
    setTimeout(() => {
      if (this.refuse) return void ((r.error = new DOMException(this.refuse, 'UnknownError')), r.onerror?.());
      const had = this.dbs.get(name);
      const d = had ?? { version: version ?? 1, stores: new Map() };
      this.dbs.set(name, d);
      r.result = {
        objectStoreNames: Object.assign([...d.stores.keys()], { contains: (s: string) => d.stores.has(s) }),
        createObjectStore: (s: string, o: { keyPath: string | null; autoIncrement: boolean }) => d.stores.set(s, { keyPath: o.keyPath ?? null, autoIncrement: !!o.autoIncrement, data: new Map() }),
        transaction: (s: string) => ({ objectStore: () => FakeIndexedDB.store(d.stores.get(s)!) }),
        close: () => undefined,
      };
      if (!had || (version ?? 0) > d.version) {
        d.version = version ?? d.version;
        r.onupgradeneeded?.();
      }
      r.onsuccess?.();
    });
    return r;
  }
  static store(s: { keyPath: string | null; autoIncrement: boolean; data: Map<string, unknown> }) {
    const req = (value: () => unknown) => {
      const r: { result?: unknown; onsuccess?: () => void } = {};
      setTimeout(() => ((r.result = value()), r.onsuccess?.()));
      return r;
    };
    return {
      keyPath: s.keyPath,
      autoIncrement: s.autoIncrement,
      getAllKeys: () => req(() => [...s.data.keys()]),
      get: (k: string) => req(() => s.data.get(k)),
      put: (v: Record<string, unknown>, k?: string) => req(() => s.data.set(k ?? String(v[s.keyPath!]), v)),
    };
  }
}

/** One origin's storage in one session. */
interface Page {
  local: Map<string, string>;
  idb: FakeIndexedDB;
  /** The page's own globals, which the copy keeps a record's Blobs in between script runs. */
  win: Record<string, unknown>;
}
const pages = new Map<string, Page>();
const page = (partition: string, origin: string): Page => {
  const key = `${partition}|${origin}`;
  if (!pages.has(key)) pages.set(key, { local: new Map(), idb: new FakeIndexedDB(), win: {} });
  return pages.get(key)!;
};
/** localStorage over `m`: its items are its own properties and its methods are inherited, as in a browser. */
function localStorageOf(m: Map<string, string>): Record<string, string> {
  const s: Record<string, string> = Object.create({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void (m.set(k, v), (s[k] = v)) });
  for (const [k, v] of m) s[k] = v;
  return s;
}

let broken = '';
/** The partition whose IndexedDB writes fail, like a disk that refuses them. */
let failWrites = '';
/** The partition whose pages never finish loading. */
let stuck = '';
/** Whether a copy window ran script after another one had already closed. */
let ranAfterClose = false;
class FakeBrowserWindow {
  static all: FakeBrowserWindow[] = [];
  destroyed = false;
  url = '';
  page?: Page;
  constructor(public opts: { show: boolean; webPreferences: Record<string, unknown> }) {
    FakeBrowserWindow.all.push(this);
  }
  async loadURL(url: string) {
    this.url = url;
    if (stuck && this.opts.webPreferences.partition === stuck) await new Promise(() => undefined);
    this.page = page(String(this.opts.webPreferences.partition ?? ''), new URL(url).protocol);
  }
  destroy = () => void (this.destroyed = true);
  webContents = {
    executeJavaScript: async (code: string) => {
      if (broken && this.opts.webPreferences.partition === broken) throw new Error('Script failed to execute');
      if (failWrites && this.opts.webPreferences.partition === failWrites && code.includes('readwrite')) throw new Error('QuotaExceededError');
      if (this.opts.webPreferences.partition) await new Promise((r) => setTimeout(r, 5));
      if (FakeBrowserWindow.all.some((w) => w.destroyed)) ranAfterClose = true;
      const { local, idb, win } = this.page!;
      // What Electron hands back is plain data, so a Blob would come back empty: the copy has to carry its bytes itself.
      // An error the page throws comes back as an empty object too.
      const result: unknown = await Promise.resolve()
        .then(() => new Function('localStorage', 'indexedDB', 'window', `return ${code}`)(localStorageOf(local), idb, win))
        .catch(() => {
          throw {};
        });
      return JSON.parse(JSON.stringify(result ?? null));
    },
  };
}

let userData = '';
const serveApp = vi.fn();
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  BrowserWindow: FakeBrowserWindow,
  session: { defaultSession: { id: 'default' }, fromPartition: (p: string) => ({ id: p }) },
}));
vi.mock('./appProtocol', () => ({ BLANK_PAGE: 'app://kepler/blank.html', serveApp }));
const { copyFileStorage } = await import('./fileStorage');

const put = (p: Page, db: string, store: string, key: string, value: unknown) => {
  const d = p.idb.dbs.get(db) ?? { version: 1, stores: new Map() };
  p.idb.dbs.set(db, d);
  if (!d.stores.has(store)) d.stores.set(store, { keyPath: null, autoIncrement: false, data: new Map() });
  d.stores.get(store)!.data.set(key, value);
};
const record = (p: Page, db: string, store: string, key: string) => p.idb.dbs.get(db)?.stores.get(store)?.data.get(key);
const copied = () => JSON.parse(readFileSync(join(userData, 'app-origin-storage'), 'utf8')) as string[];

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'kepler-storage-'));
  pages.clear();
  FakeBrowserWindow.all = [];
  broken = failWrites = stuck = '';
  ranAfterClose = false;
  serveApp.mockClear();
});
afterEach(() => rmSync(userData, { recursive: true, force: true }));

describe('the first launch on app://', () => {
  it('copies localStorage and IndexedDB, attachments included, from file:// into app://kepler for every account, once', async () => {
    const old = page('', 'file:'), mara = page('persist:mara', 'file:');
    old.local.set('kepler.tabs', '[{"id":"t1","view":"inbox"}]');
    old.local.set('kepler.draft.task', 'Call Sol about Halcyon');
    mara.local.set('kepler.tabs', '[{"id":"t2","view":"agents"}]');
    put(old, 'kepler-drafts', 'files', 'u1', new Blob(['draft bytes'], { type: 'image/png' }));
    put(mara, 'kepler-document-uploads', 'uploads', 'j1', { id: 'j1', scope: 'doc', docId: 'd1', file: new File(['plan'], 'Orbit plan.pdf', { type: 'application/pdf', lastModified: 1700000000000 }) });

    await copyFileStorage(['persist:mara']);

    const app = page('', 'app:'), maraApp = page('persist:mara', 'app:');
    expect(Object.fromEntries(app.local)).toEqual(Object.fromEntries(old.local));
    expect(Object.fromEntries(maraApp.local)).toEqual({ 'kepler.tabs': '[{"id":"t2","view":"agents"}]' });
    const blob = record(app, 'kepler-drafts', 'files', 'u1') as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect([blob.type, await blob.text()]).toEqual(['image/png', 'draft bytes']);
    const job = record(maraApp, 'kepler-document-uploads', 'uploads', 'j1') as { id: string; file: File };
    expect(job).toMatchObject({ id: 'j1', scope: 'doc', docId: 'd1' });
    expect(job.file).toBeInstanceOf(File);
    expect([job.file.name, job.file.type, job.file.lastModified, await job.file.text()]).toEqual(['Orbit plan.pdf', 'application/pdf', 1700000000000, 'plan']);
    expect(record(old, 'kepler-drafts', 'files', 'u1')).toBeInstanceOf(Blob);
    expect(serveApp.mock.calls.map(([s]) => s.id).sort()).toEqual(['default', 'persist:mara']);
    expect(FakeBrowserWindow.all.every((w) => w.destroyed)).toBe(true);
    expect(copied()).toEqual(['', 'persist:mara']);

    old.local.set('kepler.tabs', 'stale');
    FakeBrowserWindow.all = [];
    await copyFileStorage(['persist:mara']);
    expect(FakeBrowserWindow.all).toEqual([]);
    expect(app.local.get('kepler.tabs')).toBe('[{"id":"t1","view":"inbox"}]');
  });

  it('opens hidden, sandboxed copy windows with no preload, and turns web security off only for the empty file:// page', async () => {
    await copyFileStorage([]);
    expect(FakeBrowserWindow.all.map((w) => [w.opts.show, w.opts.webPreferences])).toEqual([
      [false, { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: false }],
      [false, { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true }],
    ]);
    expect([...pages.keys()].sort()).toEqual(['|app:', '|file:']);
  });

  it('reads file:// from an empty page it writes to a temporary folder, since a file:// page in app.asar no longer loads, and removes it', async () => {
    await copyFileStorage([]);
    const [from, to] = FakeBrowserWindow.all;
    expect(from!.url.startsWith(pathToFileURL(tmpdir()).href)).toBe(true);
    expect(from!.url.endsWith('/blank.html')).toBe(true);
    expect(existsSync(fileURLToPath(from!.url))).toBe(false);
    expect(to!.url).toBe('app://kepler/blank.html');
  });

  it('closes no copy window until every session is copied, since a closed file:// window breaks the next file:// load', async () => {
    page('', 'file:').local.set('kepler.tabs', 'tabs');
    page('persist:sol', 'file:').local.set('kepler.tabs', 'sol tabs');
    put(page('persist:sol', 'file:'), 'kepler-drafts', 'files', 'u1', new Blob(['sol draft']));
    await copyFileStorage(['persist:sol']);
    expect(ranAfterClose).toBe(false);
    expect(FakeBrowserWindow.all).toHaveLength(4);
    expect(FakeBrowserWindow.all.every((w) => w.destroyed)).toBe(true);
    expect(await (record(page('persist:sol', 'app:'), 'kepler-drafts', 'files', 'u1') as Blob).text()).toBe('sol draft');
  });

  it('carries a Blob larger than one script run in pieces, byte for byte', async () => {
    const bytes = randomBytes(9 * 1024 * 1024 + 17);
    put(page('', 'file:'), 'kepler-drafts', 'files', 'big', new File([bytes], 'Halcyon cut.mov', { type: 'video/quicktime', lastModified: 1700000000000 }));
    await copyFileStorage([]);
    const file = record(page('', 'app:'), 'kepler-drafts', 'files', 'big') as File;
    expect([file.name, file.type, file.size]).toEqual(['Halcyon cut.mov', 'video/quicktime', bytes.length]);
    expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it('writes localStorage only after every IndexedDB record, so a session whose attachments fail gets no drafts that point at them', async () => {
    const sol = page('persist:sol', 'file:');
    sol.local.set('kepler.drafts', '{"files":["u1"]}');
    put(sol, 'kepler-drafts', 'files', 'u1', new Blob(['sol draft']));
    page('', 'file:').local.set('kepler.tabs', 'tabs');
    failWrites = 'persist:sol';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await copyFileStorage(['persist:sol']);
    expect(Object.fromEntries(page('persist:sol', 'app:').local)).toEqual({});
    expect(page('', 'app:').local.get('kepler.tabs')).toBe('tabs');
    expect(copied()).toEqual(['']);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('says why a session failed, from the error its page threw', async () => {
    page('persist:sol', 'file:').local.set('kepler.tabs', 'sol tabs');
    put(page('persist:sol', 'file:'), 'kepler-drafts', 'files', 'u1', new Blob(['sol draft']));
    page('persist:sol', 'app:').idb.refuse = 'Internal error opening backing store for indexedDB.open.';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await copyFileStorage(['persist:sol']);
    expect(copied()).toEqual(['']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[1])).toContain('UnknownError: Internal error opening backing store for indexedDB.open.');
    warn.mockRestore();
  });

  it('copies a session that failed again at the next launch, the file:// values winning over what app:// got meanwhile, and leaves the others', async () => {
    page('', 'file:').local.set('kepler.tabs', 'tabs');
    page('persist:sol', 'file:').local.set('kepler.tabs', 'sol tabs');
    put(page('persist:sol', 'file:'), 'kepler-drafts', 'files', 'u1', new Blob(['sol draft']));
    broken = 'persist:sol';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await copyFileStorage(['persist:sol']);
    expect(copied()).toEqual(['']);
    expect(FakeBrowserWindow.all.every((w) => w.destroyed)).toBe(true);

    page('', 'app:').local.set('kepler.tabs', 'newer tabs');
    page('persist:sol', 'app:').local.set('kepler.tabs', 'empty tabs');
    page('persist:sol', 'app:').local.set('kepler.seededAt', '1');
    broken = '';
    FakeBrowserWindow.all = [];
    await copyFileStorage(['persist:sol']);
    expect(FakeBrowserWindow.all.map((w) => w.opts.webPreferences.partition)).toEqual(['persist:sol', 'persist:sol']);
    expect(Object.fromEntries(page('persist:sol', 'app:').local)).toEqual({ 'kepler.tabs': 'sol tabs', 'kepler.seededAt': '1' });
    expect(await (record(page('persist:sol', 'app:'), 'kepler-drafts', 'files', 'u1') as Blob).text()).toBe('sol draft');
    expect(page('', 'app:').local.get('kepler.tabs')).toBe('newer tabs');
    expect(copied()).toEqual(['', 'persist:sol']);
    warn.mockRestore();
  });

  it('gives up on a session whose page never loads after a minute, so Kepler still opens, and copies it at the next launch', async () => {
    vi.useFakeTimers();
    page('', 'file:').local.set('kepler.tabs', 'tabs');
    stuck = 'persist:sol';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const copy = copyFileStorage(['persist:sol']);
    await vi.advanceTimersByTimeAsync(60_000);
    await copy;
    vi.useRealTimers();
    expect(page('', 'app:').local.get('kepler.tabs')).toBe('tabs');
    expect(copied()).toEqual(['']);
    expect(String(warn.mock.calls[0]?.[1])).toMatch(/timed out/);
    warn.mockRestore();
  });

  it('copies a session it hasn’t seen at the next launch, such as an account added since, and skips every session for a note older builds left', async () => {
    await copyFileStorage([]);
    page('persist:ana', 'file:').local.set('kepler.tabs', 'ana tabs');
    await copyFileStorage(['persist:ana']);
    expect(copied()).toEqual(['', 'persist:ana']);
    expect(page('persist:ana', 'app:').local.get('kepler.tabs')).toBe('ana tabs');

    writeFileSync(join(userData, 'app-origin-storage'), '');
    FakeBrowserWindow.all = [];
    await copyFileStorage(['persist:ana', 'persist:sol']);
    expect(FakeBrowserWindow.all).toEqual([]);
  });
});
