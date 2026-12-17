import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { NavEvent } from '../shared/bridge';
import { fileOpener, isMarkdownFile, OpenedFiles, readMarkdown, saveMarkdown, watchMarkdown, writeAtomic } from './markdownFiles';

const folder = () => mkdtempSync(join(tmpdir(), 'kepler-md-'));
/** Absolute on this computer: /Users/mara/Notes on a Mac or Linux, D:\Users\mara\Notes on Windows. */
const notes = (name: string) => resolve('/Users/mara/Notes', name);

describe('opening Markdown files from Finder', () => {
  it('on a cold start, holds files macOS sends before the window exists and opens each once it does', () => {
    const shown: NavEvent[] = [], allowed: string[] = [];
    const files = fileOpener((nav) => shown.push(nav), (path) => allowed.push(path));
    expect(files.open(notes('orbit.md'))).toBe(true);
    expect(files.open(notes('orbit.md'))).toBe(true);
    expect(files.open(notes('plan.MARKDOWN'))).toBe(true);
    expect(shown).toEqual([]);
    expect(allowed).toContain(notes('orbit.md'));
    files.ready();
    expect(shown).toEqual([{ type: 'openFile', path: notes('orbit.md') }, { type: 'openFile', path: notes('plan.MARKDOWN') }]);
  });

  it('while running, opens each file at once', () => {
    const show = vi.fn();
    const files = fileOpener(show, () => undefined);
    files.ready();
    files.open(notes('orbit.md'));
    expect(show).toHaveBeenCalledWith({ type: 'openFile', path: notes('orbit.md') });
  });

  it('reads a relative name from a second launch against the folder that launch ran in', () => {
    const show = vi.fn(), allow = vi.fn();
    const files = fileOpener(show, allow);
    files.ready();
    files.open(join('Drafts', 'orbit.md'), notes(''));
    expect(show).toHaveBeenCalledWith({ type: 'openFile', path: notes(join('Drafts', 'orbit.md')) });
    expect(allow).toHaveBeenCalledWith(notes(join('Drafts', 'orbit.md')));
  });

  it('ignores anything that is not Markdown', () => {
    const show = vi.fn(), allow = vi.fn();
    const files = fileOpener(show, allow);
    files.ready();
    expect(files.open('/Users/mara/Notes/orbit.txt')).toBe(false);
    expect(files.open('/Users/mara/Notes/md')).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(allow).not.toHaveBeenCalled();
    expect(isMarkdownFile('a.md') && isMarkdownFile('b.Markdown') && !isMarkdownFile('c.mdx')).toBe(true);
  });

  it('remembers the files you opened across launches, and only those', () => {
    const store = join(folder(), 'opened-files.json');
    const first = new OpenedFiles(store, 2);
    first.add('/a.md');
    first.add('/b.md');
    first.add('/c.md');
    const again = new OpenedFiles(store, 2);
    expect([again.has('/a.md'), again.has('/b.md'), again.has('/c.md'), again.has(42)]).toEqual([false, true, true, false]);
  });

  it('registers Kepler for Markdown in the app’s Info.plist', () => {
    const config = createRequire(import.meta.url)('../../electron-builder.cjs');
    const [type] = config.mac.extendInfo.CFBundleDocumentTypes;
    expect(type).toMatchObject({ CFBundleTypeRole: 'Editor', LSItemContentTypes: ['net.daringfireball.markdown'], CFBundleTypeExtensions: ['md', 'markdown'] });
    expect(config.mac.extendInfo.UTImportedTypeDeclarations[0].UTTypeIdentifier).toBe('net.daringfireball.markdown');
  });
});

describe('saving Markdown files', () => {
  it('replaces the file in one step, keeps its permissions and leaves no temporary file', async () => {
    const dir = folder(), path = join(dir, 'orbit.md');
    writeFileSync(path, '# Orbit\n');
    chmodSync(path, 0o600);
    const read = await readMarkdown(path);
    expect(read).toMatchObject({ ok: true, text: '# Orbit\n' });
    const saved = await saveMarkdown(path, '# Orbit\n\nNotes from Ines Hart.\n', read.ok ? read.mtime : 0);
    expect(saved.ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('# Orbit\n\nNotes from Ines Hart.\n');
    // Windows keeps only a read-only flag, so a writable file there always reads back as 0o666.
    expect(statSync(path).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    expect(readdirSync(dir)).toEqual(['orbit.md']);
  });

  it('writes through a symlink to its target', async () => {
    const dir = folder(), target = join(dir, 'real.md'), link = join(dir, 'link.md');
    writeFileSync(target, 'old\n');
    symlinkSync(target, link);
    await writeAtomic(link, 'new\n');
    expect(readFileSync(target, 'utf8')).toBe('new\n');
    expect(statSync(link).isFile() && readdirSync(dir).sort()).toEqual(['link.md', 'real.md']);
  });

  it('won’t overwrite a change another app made since, unless asked to', async () => {
    const dir = folder(), path = join(dir, 'plan.md');
    writeFileSync(path, 'one\n');
    const base = statSync(path).mtimeMs;
    writeFileSync(path, 'theirs\n');
    utimesSync(path, new Date(), new Date(base + 5000));
    const refused = await saveMarkdown(path, 'mine\n', base);
    expect(refused).toMatchObject({ ok: false, conflict: true, text: 'theirs\n' });
    expect(readFileSync(path, 'utf8')).toBe('theirs\n');
    expect((await saveMarkdown(path, 'mine\n', 0)).ok).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('mine\n');
  });

  it('says why a file can’t be read or saved', async () => {
    const missing = join(folder(), 'gone', 'x.md');
    expect(await readMarkdown(missing)).toEqual({ ok: false, error: 'The file was moved or deleted.' });
    expect(await saveMarkdown(missing, 'x', 0)).toMatchObject({ ok: false });
  });

  it('hears a change another app makes, and the file going away', async () => {
    const dir = folder(), path = join(dir, 'watch.md');
    writeFileSync(path, 'one\n');
    const heard: { text: string | null }[] = [];
    const stop = watchMarkdown(path, (file) => heard.push(file), 20);
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(path, 'two\n');
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    await vi.waitFor(() => expect(heard.at(-1)?.text).toBe('two\n'), { timeout: 2000 });
    unlinkSync(path);
    await vi.waitFor(() => expect(heard.at(-1)?.text).toBeNull(), { timeout: 2000 });
    stop();
    expect(existsSync(path)).toBe(false);
  });
});
