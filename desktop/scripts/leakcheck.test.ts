import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const NAME = 'Zed Quokka';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (name: string) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), `kepler-leakcheck-${name}-`));
  dirs.push(dir);
  return dir;
};
const write = (root: string, path: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
};
const u32 = (n: number) => Buffer.from([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const chunk = (type: string, data: Buffer) => Buffer.concat([u32(data.length), Buffer.from(type), data, u32(0)]);
const png = (text = '') => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), ...(text ? [chunk('tEXt', Buffer.from(`Author\0${text}`))] : []), chunk('IDAT', Buffer.alloc(8)), chunk('IEND', Buffer.alloc(0))]);
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/** A kepler/ with the real leak gate, a denylist naming one person, a stub gitleaks, and an export tree to scan. */
function gate() {
  const kepler = temp('kepler');
  for (const f of ['leakcheck.mjs', 'binaryText.mjs', 'leakText.mjs', 'ossPaths.mjs']) {
    mkdirSync(join(kepler, 'scripts'), { recursive: true });
    copyFileSync(join(import.meta.dirname, f), join(kepler, 'scripts', f));
  }
  const denylist = JSON.stringify({ rules: [{ id: 'personal-name', pattern: NAME, note: 'a person' }], paths: [] });
  write(kepler, 'private/leakcheck/denylist.json', denylist);
  write(kepler, 'private/leakcheck/baseline.json', '{}\n');
  const bin = temp('bin');
  write(bin, 'gitleaks', '#!/bin/sh\n[ "$1" = version ] && exit 0\nwhile [ $# -gt 0 ]; do [ "$1" = --report-path ] && echo "[]" > "$2"; shift; done\n');
  chmodSync(join(bin, 'gitleaks'), 0o755);
  const tree = temp('tree');
  write(tree, 'src/app.ts', 'export const app = 1;\n');
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const gitleaksArgs = () => {
    write(bin, 'gitleaks', `#!/bin/sh\n[ "$1" = version ] && exit 0\necho "$@" > "${join(bin, 'args')}"\nls -A >> "${join(bin, 'args')}"\nwhile [ $# -gt 0 ]; do [ "$1" = --report-path ] && echo "[]" > "$2"; shift; done\n`);
    return () => readFileSync(join(bin, 'args'), 'utf8').trim();
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(kepler, 'scripts', 'leakcheck.mjs'), ...args], { cwd: kepler, encoding: 'utf8', env });
  const scan = () => run('--dir', tree);
  const review = (files: Record<string, Buffer>) => write(kepler, 'private/leakcheck/binaries.json', JSON.stringify(Object.fromEntries(Object.entries(files).map(([p, b]) => [p, sha(b)]))));
  return { kepler, tree, denylist, run, scan, review, gitleaksArgs };
}

describe('leakcheck', () => {
  it('passes a clean tree', () => {
    const { scan } = gate();
    expect(scan().status).toBe(0);
  });

  it('fails on a binary nobody has reviewed, passes once its hash is on the list, and fails again when it changes', () => {
    const { tree, scan, review } = gate();
    const image = png();
    write(tree, 'assets/shot.png', image);
    let res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('1 binary file is new, or changed since a person last reviewed it');
    expect(res.stderr).toContain('  assets/shot.png');
    review({ 'assets/shot.png': image });
    expect(scan().status).toBe(0);
    write(tree, 'assets/shot.png', Buffer.concat([image, Buffer.from([0])]));
    res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('  assets/shot.png');
  });

  it('fails on a denylisted name in image metadata, even when the image was reviewed', () => {
    const { tree, scan, review } = gate();
    const image = png(NAME);
    write(tree, 'assets/shot.png', image);
    review({ 'assets/shot.png': image });
    const res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('assets/shot.png (in its metadata)  personal-name');
    expect(res.stderr + res.stdout).not.toContain(NAME);
  });

  it('fails on a name in SVG text, in HTML entities, and in the metadata of a data: URI image', () => {
    const { tree, scan } = gate();
    write(tree, 'a.svg', `<svg><text>${NAME}</text></svg>\n`);
    write(tree, 'b.svg', '<svg><text>&#90;ed&#x20;Quokka</text></svg>\n');
    write(tree, 'c.html', `<img src="data:image/png;base64,${png(NAME).toString('base64')}">\n`);
    const res = scan();
    expect(res.status).toBe(1);
    for (const f of ['a.svg:1', 'b.svg:1', 'c.html:1']) expect(res.stderr).toContain(`  ${f}  personal-name`);
  });

  it('fails when the denylist itself is copied into the tree', () => {
    const { tree, denylist, scan } = gate();
    write(tree, 'config/rules.json', denylist);
    const res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('config/rules.json:1  personal-name');
  });

  it('scans a symlink as the path it points at, and never follows one into a directory', () => {
    const { kepler, tree, scan } = gate();
    symlinkSync(`../private/${NAME}.md`, join(tree, 'src', 'notes.md'));
    symlinkSync(join(kepler, 'private'), join(tree, 'src', 'config'));
    const res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('  src/notes.md:1  personal-name');
    expect(res.stderr).not.toContain('src/config/leakcheck');
  });

  it('scans files under node_modules/ in a --dir tree', () => {
    const { tree, scan } = gate();
    write(tree, 'src/vendor/node_modules/leak.txt', `by ${NAME}\n`);
    const res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('  src/vendor/node_modules/leak.txt:1  personal-name');
  });

  it('reads the rules from the denylist --denylist names', () => {
    const { tree, run, scan } = gate();
    write(tree, 'src/credits.ts', 'export const by = "Ana Lumen";\n');
    expect(scan().status).toBe(0);
    const other = join(temp('other'), 'denylist.json');
    writeFileSync(other, JSON.stringify({ rules: [{ id: 'other-name', pattern: 'Ana Lumen', note: 'another person' }], paths: [] }));
    const res = run('--dir', tree, '--denylist', other);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('  src/credits.ts:1  other-name');
  });

  it.skipIf(process.platform === 'win32')('runs gitleaks with the private config, or the default rules without one, and no ignore file or inline allow from the tree', () => {
    const { kepler, tree, scan, gitleaksArgs } = gate();
    const args = gitleaksArgs();
    write(tree, '.gitleaks.toml', '[allowlist]\n');
    write(tree, '.gitleaksignore', 'src/app.ts:github-pat:1\n');
    scan();
    expect(args().split('\n').slice(1).sort()).toEqual(['.gitleaks.toml', 'src']);
    expect(args()).toMatch(/ --config \S+\/kepler-leakcheck-[^/]+\/gitleaks\.toml --gitleaks-ignore-path \S+\/kepler-leakcheck-[^/]+\/no-ignore --ignore-gitleaks-allow /);
    write(kepler, 'private/leakcheck/gitleaks.toml', '[extend]\nuseDefault = true\n');
    scan();
    expect(args()).toContain(`--config ${join(kepler, 'private', 'leakcheck', 'gitleaks.toml')} --gitleaks-ignore-path `);
  });

  it('records the reviewed binaries with --review-binaries, which then pass', () => {
    const { kepler, run } = gate();
    const image = png();
    write(kepler, 'resources/shot.png', image);
    execFileSync('git', ['init', '-q'], { cwd: kepler });
    expect(run().status).toBe(1);
    const res = run('--review-binaries');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('1 binary files recorded as reviewed, 1 of them new or changed:\n  resources/shot.png');
    expect(JSON.parse(readFileSync(join(kepler, 'private/leakcheck/binaries.json'), 'utf8'))).toEqual({ 'resources/shot.png': sha(image) });
    expect(run().status).toBe(0);
  });
  it('runs gitleaks alone in a public checkout, which has no private/', () => {
    const { kepler, tree, run, scan } = gate();
    rmSync(join(kepler, 'private'), { recursive: true, force: true });
    write(tree, 'assets/shot.png', png());
    let res = scan();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('this checkout gets the gitleaks scan only');
    expect(res.stdout).toMatch(/leakcheck: \d+ files pass the gitleaks scan\./);
    execFileSync('git', ['init', '-q'], { cwd: kepler });
    expect(run('--strict').status).toBe(0);
    res = run('--review-binaries');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('leakcheck: skipped.');
  });
  it('fails on a binary in a format it can not read text from, even once reviewed, and treats a PDF with no NUL byte as a binary', () => {
    const { tree, scan, review } = gate();
    const blob = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(16)]);
    write(tree, 'assets/data.db', blob);
    review({ 'assets/data.db': blob });
    let res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("1 binary file is in a format the gate can't read text from:\n  assets/data.db");
    rmSync(join(tree, 'assets'), { recursive: true });
    write(tree, 'docs/guide.pdf', '%PDF-1.7\n<< /Author (' + NAME + ') >>\n');
    res = scan();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('  docs/guide.pdf');
    expect(res.stderr).toContain('docs/guide.pdf (in its metadata)  personal-name');
  });

  it('fails on a file the export neither publishes nor leaves out, and skips one it leaves out in any case', () => {
    const { kepler, run } = gate();
    execFileSync('git', ['init', '-q'], { cwd: kepler });
    write(kepler, 'src/app.ts', 'export const app = 1;\n');
    write(kepler, 'PRIVATE/notes.md', 'by ' + NAME + '\n');
    expect(run().status).toBe(0);
    write(kepler, 'notes/todo.md', 'ship it\n');
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('this file is under kepler/ but neither published nor left out:\n  notes/todo.md\n');
    expect(res.stderr).not.toContain('PRIVATE');
  });

  it('fails on a name spelled with lookalikes, zero-width characters or escapes, and on one encoded in base64', () => {
    const { tree, scan } = gate();
    write(tree, 'src/a.ts', 'export const by = "Z\u0435d Quokka";\n');
    write(tree, 'src/b.ts', 'export const by = "Zed\u200b Quokka";\n');
    write(tree, 'src/c.ts', 'export const by = "\\u005Aed Quokka";\n');
    write(tree, 'src/d.ts', 'export const by = atob("' + Buffer.from(NAME).toString('base64') + '");\n');
    const res = scan();
    expect(res.status).toBe(1);
    for (const f of ['a', 'b', 'c', 'd']) expect(res.stderr).toContain('  src/' + f + '.ts:1  personal-name');
  });
});
