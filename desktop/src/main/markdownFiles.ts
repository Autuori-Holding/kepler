// Markdown files opened from Finder (a double-click, Open With, a drop on the Dock icon). macOS sends each one as an
// open-file event, also before the app has finished launching; they open as documents in the main window. The window
// may read, watch and write only files opened this way, and every save replaces the file in one step.
import { randomBytes } from 'node:crypto';
import { readFileSync, unwatchFile, watchFile, writeFileSync, type Stats } from 'node:fs';
import { open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { MarkdownFileRead, MarkdownFileWrite, NavEvent } from '../shared/bridge';
import { t } from '../shared/i18n';

export const isMarkdownFile = (path: string): boolean => /\.(md|markdown)$/i.test(path);

/**
 * What to do with a file macOS asks Kepler to open, or Windows and Linux name on its command line: until the main window exists (a cold start, where macOS sends
 * open-file before the app is ready) files wait; after `ready()` each opens at once. Answers whether it was Markdown.
 */
export function fileOpener(show: (nav: NavEvent) => void, allow: (path: string) => void): { open: (path: string, cwd?: string) => boolean; ready: () => void } {
  let ready = false;
  const waiting: string[] = [];
  return {
    // A relative name on the command line (`kepler notes.md` in a terminal) is relative to where that command ran, which a
    // second launch reports as `cwd`, not to this process's own folder.
    open: (path, cwd) => {
      if (!isMarkdownFile(path)) return false;
      const full = resolve(cwd ?? '', path);
      allow(full);
      if (ready) show({ type: 'openFile', path: full });
      else if (!waiting.includes(full)) waiting.push(full);
      return true;
    },
    ready: () => {
      ready = true;
      for (const path of waiting.splice(0)) show({ type: 'openFile', path });
    },
  };
}

/** The files you opened in Kepler, newest last, kept across launches so a document tab still opens its file after a restart. */
export class OpenedFiles {
  private paths: string[] = [];
  constructor(private store: string, private keep = 200) {
    try {
      const saved: unknown = JSON.parse(readFileSync(store, 'utf8'));
      if (Array.isArray(saved)) this.paths = saved.filter((p): p is string => typeof p === 'string');
    } catch { /* nothing opened yet */ }
  }
  has(path: unknown): path is string { return typeof path === 'string' && this.paths.includes(path); }
  add(path: string): void {
    this.paths = [...this.paths.filter((p) => p !== path), path].slice(-this.keep);
    try { writeFileSync(this.store, JSON.stringify(this.paths)); } catch { /* still allowed for this launch */ }
  }
}

const reason = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return t('shell.file.gone');
  if (code === 'EACCES' || code === 'EPERM') return t('shell.file.denied');
  return error instanceof Error ? error.message : String(error);
};

export async function readMarkdown(path: string): Promise<MarkdownFileRead> {
  try {
    const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    return { ok: true, text, mtime: info.mtimeMs };
  } catch (error) { return { ok: false, error: reason(error) }; }
}

/** Writes `text` to a new file beside `path` and renames it over the file, so the file is never half-written; keeps its permissions, and writes through a symlink to its target. */
export async function writeAtomic(path: string, text: string): Promise<number> {
  const target = await realpath(path).catch(() => path);
  const mode = await stat(target).then((info) => info.mode & 0o777, () => 0o644);
  const temp = join(dirname(target), `.${basename(target)}.kepler-${randomBytes(4).toString('hex')}`);
  try {
    const handle = await open(temp, 'w', mode);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return (await stat(target)).mtimeMs;
}

/**
 * Saves `text` unless another app changed the file since `base` (its modified time when Kepler last read or wrote it): then
 * answers with what's on disk instead. A `base` of 0 writes anyway.
 */
export async function saveMarkdown(path: string, text: string, base: number): Promise<MarkdownFileWrite> {
  try {
    if (base) {
      const now = await stat(path).catch(() => null);
      if (now && Math.abs(now.mtimeMs - base) > 1) {
        const current = await readFile(path, 'utf8');
        if (current !== text) return { ok: false, conflict: true, text: current, mtime: now.mtimeMs };
      }
    }
    return { ok: true, mtime: await writeAtomic(path, text) };
  } catch (error) { return { ok: false, error: reason(error) }; }
}

/**
 * Calls `changed` when the file changes on disk: its new text, or null once it's gone. Polls the file's status once a
 * second, which also follows editors that save by replacing the file. Answers the stop function.
 */
export function watchMarkdown(path: string, changed: (file: { text: string | null; mtime: number }) => void, interval = 1000): () => void {
  const listener = (now: Stats, before: Stats) => {
    if (now.mtimeMs === before.mtimeMs) return;
    if (!now.mtimeMs) return changed({ text: null, mtime: 0 });
    void readFile(path, 'utf8').then((text) => changed({ text, mtime: now.mtimeMs }), () => changed({ text: null, mtime: 0 }));
  };
  watchFile(path, { interval }, listener);
  return () => unwatchFile(path, listener);
}
