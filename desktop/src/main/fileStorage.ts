// Until Kepler's page moved to app://kepler (appProtocol.ts) it loaded from file://, so what it kept in the browser lives
// under that origin: localStorage (tabs, drafts, this device's settings) and IndexedDB (draft attachments, documents'
// pending uploads). The first launch on app:// copies it across for every account's session before any Kepler page loads.
// IndexedDB goes first and localStorage last, so a session whose copy fails gets no drafts that point at attachments it
// lacks. A session is copied once: one that failed is copied again at the next launch, and the file:// values win over
// what app:// got in between. The file:// copy stays, for an older Kepler opened on this computer.
import { app, BrowserWindow, session } from 'electron';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BLANK_PAGE, serveApp } from './appProtocol';

interface Store {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  keys: IDBValidKey[];
}
interface Dump {
  local: [string, string][];
  dbs: { name: string; version: number; stores: Store[] }[];
}
/** A record with each Blob in it replaced by its index, type and file name, and the Blobs' sizes. */
interface Shape {
  shape: unknown;
  sizes: number[];
}

/* The functions below run in the copy windows' pages, so each one stands alone. */

const dump = async (): Promise<Dump> => {
  const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
  const dbs: Dump['dbs'] = [];
  for (const { name, version } of await indexedDB.databases()) {
    if (!name || !version) continue;
    const db = await req(indexedDB.open(name));
    const stores: Store[] = [];
    for (const s of Array.from(db.objectStoreNames)) {
      const store = db.transaction(s).objectStore(s);
      stores.push({ name: s, keyPath: store.keyPath, autoIncrement: store.autoIncrement, keys: await req(store.getAllKeys()) });
    }
    db.close();
    dbs.push({ name, version, stores });
  }
  return { local: Object.entries(localStorage), dbs };
};

/** Reads one record, keeping its Blobs in the page for readChunk. */
const readRecord = async (db: string, store: string, key: IDBValidKey): Promise<Shape> => {
  const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
  const d = await req(indexedDB.open(db));
  const value = await req(d.transaction(store).objectStore(store).get(key));
  d.close();
  const blobs: Blob[] = [];
  const strip = (v: unknown): unknown => {
    if (v instanceof Blob) return (blobs.push(v), { __keplerBlob: blobs.length - 1, type: v.type, ...(v instanceof File ? { name: v.name, lastModified: v.lastModified } : {}) });
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x)]));
    return v;
  };
  const shape = strip(value);
  (window as unknown as { keplerBlobs: Blob[] }).keplerBlobs = blobs;
  return { shape, sizes: blobs.map((b) => b.size) };
};

/** Bytes start to end of the record's Blob `index`, in base64. */
const readChunk = async (index: number, start: number, end: number): Promise<string> => {
  const bytes = new Uint8Array(await (window as unknown as { keplerBlobs: Blob[] }).keplerBlobs[index]!.slice(start, end).arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

const addChunk = (index: number, chunk: string): void => {
  const w = window as unknown as { keplerParts?: Uint8Array<ArrayBuffer>[][] };
  ((w.keplerParts ??= [])[index] ??= []).push(Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0)));
};

const createStores = async (db: string, version: number, stores: Omit<Store, 'keys'>[]): Promise<void> => {
  const r = indexedDB.open(db, version);
  r.onupgradeneeded = () => {
    for (const s of stores) if (!r.result.objectStoreNames.contains(s.name)) r.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
  };
  await new Promise((ok, no) => ((r.onsuccess = ok), (r.onerror = () => no(r.error))));
  r.result.close();
};

/** Writes one record, its Blobs rebuilt from the chunks addChunk took. */
const writeRecord = async (db: string, store: string, key: IDBValidKey, shape: unknown, inline: boolean): Promise<void> => {
  const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => no(r.error))));
  const w = window as unknown as { keplerParts?: Uint8Array<ArrayBuffer>[][] };
  const parts = w.keplerParts ?? [];
  w.keplerParts = [];
  const build = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(build);
    if (!v || typeof v !== 'object') return v;
    if (!('__keplerBlob' in v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, build(x)]));
    const b = v as { __keplerBlob: number; type: string; name?: string; lastModified?: number };
    const bytes = parts[b.__keplerBlob] ?? [];
    return b.name === undefined ? new Blob(bytes, { type: b.type }) : new File(bytes, b.name, { type: b.type, lastModified: b.lastModified });
  };
  const value = build(shape);
  const d = await req(indexedDB.open(db));
  const s = d.transaction(store, 'readwrite').objectStore(store);
  await req(inline ? s.put(value) : s.put(value, key));
  d.close();
};

const writeLocal = (entries: [string, string][]): void => {
  for (const [k, v] of entries) localStorage.setItem(k, v);
};

/** The longest one step of the copy may take: a page load, or one script run. Past it the session's copy fails. */
const STEP_MS = 60_000;
/** How much of a Blob one script run carries. */
const CHUNK = 4 * 1024 * 1024;

const within = <T>(step: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([step, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('a storage copy step timed out')), STEP_MS)))]).finally(() => clearTimeout(timer));
};

/**
 * Runs one of the functions above in `w`'s page. An error thrown there reaches Electron as an empty object, so the page
 * answers it as text, and the warning that a session failed says why.
 */
const run = async <T>(w: BrowserWindow, fn: (...args: never[]) => unknown, ...args: unknown[]): Promise<T> => {
  const code = `(async () => { try { return { ok: await (${fn.toString()})(...${JSON.stringify(args)}) }; } catch (e) { return { error: String(e) }; } })()`;
  const r = await within(w.webContents.executeJavaScript(code) as Promise<{ ok: T } | { error: string }>);
  if ('error' in r) throw new Error(r.error);
  return r.ok;
};

/** Copies one session's file:// storage into app://kepler, from `page`, an empty file:// page. Leaves its windows in `opened`. */
async function copySession(partition: string, page: string, opened: BrowserWindow[]): Promise<void> {
  serveApp(partition ? session.fromPartition(partition) : session.defaultSession);
  // A file:// page can't reach its localStorage once the GrantFileProtocolExtraPrivileges fuse is off unless web
  // security is off too. That page is an empty one Kepler wrote, runs nothing and only lives for the copy.
  const open = (webSecurity: boolean) => {
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity, ...(partition ? { partition } : {}) } });
    opened.push(w);
    return w;
  };
  const from = open(false), to = open(true);
  await within(Promise.all([from.loadURL(page), to.loadURL(BLANK_PAGE)]));
  const { local, dbs } = await run<Dump>(from, dump);
  for (const db of dbs) {
    await run(to, createStores, db.name, db.version, db.stores.map(({ keys: _, ...s }) => s));
    for (const s of db.stores) {
      for (const key of s.keys) {
        const { shape, sizes } = await run<Shape>(from, readRecord, db.name, s.name, key);
        for (const [i, size] of sizes.entries()) {
          for (let at = 0; at < size; at += CHUNK) await run(to, addChunk, i, await run<string>(from, readChunk, i, at, Math.min(at + CHUNK, size)));
        }
        await run(to, writeRecord, db.name, s.name, key, shape, s.keyPath !== null);
      }
    }
  }
  await run(to, writeLocal, local);
}

/** Where the launches on app:// note the sessions already copied. */
const doneFile = () => join(app.getPath('userData'), 'app-origin-storage');

/** The sessions already copied. A note that isn't a list is the one older builds of this copy left: every session is. */
function copiedSessions(): string[] | 'all' {
  let raw: string;
  try {
    raw = readFileSync(doneFile(), 'utf8');
  } catch {
    return [];
  }
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : 'all';
  } catch {
    return 'all';
  }
}

/**
 * Copies the file:// storage of every session not copied yet into app://kepler: `partitions` are the accounts'
 * (accounts.ts), and the default session is always one. A session that fails is tried again at the next launch.
 */
export async function copyFileStorage(partitions: string[]): Promise<void> {
  const done = copiedSessions();
  if (done === 'all') return;
  const todo = [...new Set(['', ...partitions])].filter((p) => !done.includes(p));
  if (!todo.length) return;
  // With the fuse off, a file:// page inside app.asar doesn't load, so the old origin's page is written outside it.
  const dir = mkdtempSync(join(tmpdir(), 'kepler-storage-'));
  writeFileSync(join(dir, 'blank.html'), '<!doctype html>\n<title>kepler</title>\n');
  const page = pathToFileURL(join(dir, 'blank.html')).href;
  // Closing a file:// window makes the next file:// page fail to load, so every window stays until all sessions are done.
  const opened: BrowserWindow[] = [];
  try {
    const copied = await Promise.all(
      todo.map((p) =>
        copySession(p, page, opened).then(
          () => [p],
          (e: unknown) => (console.warn(`Kepler: couldn't copy storage from file:// for session "${p}"`, e), []),
        ),
      ),
    );
    writeFileSync(doneFile(), JSON.stringify([...done, ...copied.flat()]));
  } finally {
    for (const w of opened) w.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}
