import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAC_ONLY, MAC_ONLY_DOCS } from './ossPaths.mjs';
import { denylistAt, droppedExclusions } from './ossSyncGate.mjs';
import { slow } from './testTimeout';

const NAME = 'Zed Quokka';
const TMP = realpathSync(tmpdir());
const env = (extra: Record<string, string> = {}) => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Mara Quinn', GIT_AUTHOR_EMAIL: 'mara@example.com', GIT_COMMITTER_NAME: 'Mara Quinn', GIT_COMMITTER_EMAIL: 'mara@example.com', ...extra });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8' }).trim();
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(TMP, `kepler-sync-gate-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const denylist = (patterns: string[]) => JSON.stringify({ rules: patterns.map((pattern, i) => ({ id: i ? `rule-${i}` : 'personal-name', pattern, note: 'a person' })), paths: [] });

describe('the last sync\'s gate', () => {
  it('names the EXCLUDED entries a later list dropped, and reads the denylist as it was', () => {
    const top = temp('repo');
    write(top, 'kepler/scripts/ossPaths.mjs', "export const EXCLUDED = [\n  'mobile/',\n  'private/',\n  'site/',\n];\n");
    write(top, 'kepler/private/leakcheck/denylist.json', denylist([NAME]));
    git(top, 'init', '-q', '--template=', '-b', 'main');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'gate');
    const sha = git(top, 'rev-parse', 'HEAD');
    const kepler = join(top, 'kepler');
    expect(droppedExclusions(kepler, sha, ['mobile/', 'private/', 'site/', 'video/'])).toEqual([]);
    expect(droppedExclusions(kepler, sha, ['mobile/'])).toEqual(['private/', 'site/']);
    const path = denylistAt(kepler, sha, temp('out'));
    expect(readFileSync(path, 'utf8')).toBe(denylist([NAME]));
  });

  it('throws when the commit has no EXCLUDED list or no denylist', () => {
    const top = temp('repo');
    write(top, 'kepler/scripts/ossPaths.mjs', 'export const OTHER = [];\n');
    git(top, 'init', '-q', '--template=', '-b', 'main');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'no gate');
    const sha = git(top, 'rev-parse', 'HEAD');
    expect(() => droppedExclusions(join(top, 'kepler'), sha)).toThrow(/has no EXCLUDED list/);
    expect(() => denylistAt(join(top, 'kepler'), sha, temp('out'))).toThrow();
  });
});

describe('oss:sync with the last sync\'s gate', () => {
  /** A private monorepo first-imported into a bare public repo, with the real sync scripts and a stub gitleaks. */
  let fixture = '';
  beforeAll(() => {
    fixture = mkdtempSync(join(TMP, 'kepler-sync-gate-fixture-'));
    const top = join(fixture, 'mono');
    const kepler = join(top, 'kepler');
    mkdirSync(join(kepler, 'scripts'), { recursive: true });
    for (const f of ['ossSync.mjs', 'ossSyncGate.mjs', 'ossSyncPull.mjs', 'ossSyncTitles.mjs', 'ossWorkflows.mjs', 'releaseVersion.mjs', 'releaseAuto.mjs', 'ossExport.mjs', 'ossFirstImport.mjs', 'ossPaths.mjs', 'leakcheck.mjs', 'binaryText.mjs', 'leakText.mjs']) {
      copyFileSync(join(import.meta.dirname, f), join(kepler, 'scripts', f));
    }
    write(kepler, 'private/leakcheck/denylist.json', denylist([NAME]));
    write(kepler, 'package.json', '{\n  "name": "kepler",\n  "version": "0.1.0"\n}\n');
    write(kepler, 'src/app.ts', 'export const app = 1;\n');
    for (const f of ['.github/workflows/ci.yml', '.github/CODEOWNERS', '.github/dependabot.yml']) write(kepler, f, '# guard\n');
    for (const f of MAC_ONLY_DOCS) write(kepler, f, `${MAC_ONLY}\n`);
    write(kepler, 'site/index.html', '<p>site</p>\n');
    git(top, 'init', '-q', '--template=', '-b', 'main');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'kepler');
    git(top, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    write(fixture, 'bin/gitleaks', '#!/bin/sh\n[ "$1" = version ] && exit 0\nwhile [ $# -gt 0 ]; do [ "$1" = --report-path ] && echo "[]" > "$2"; shift; done\n');
    chmodSync(join(fixture, 'bin', 'gitleaks'), 0o755);
    const target = join(fixture, 'target', 'kepler.git');
    git(top, 'init', '-q', '--bare', '--template=', '-b', 'main', target);
    const imported = spawnSync(process.execPath, [join(kepler, 'scripts', 'ossFirstImport.mjs'), 'HEAD', '--push', target, '--out', join(fixture, 'import')], { cwd: kepler, encoding: 'utf8', env: env({ PATH: `${join(fixture, 'bin')}${delimiter}${process.env.PATH}`, GH_TOKEN: '', KEPLER_SYNC_TOKEN: '' }) });
    if (imported.status !== 0) throw new Error(imported.stderr);
  }, slow(60_000));
  afterAll(() => rmSync(fixture, { recursive: true, force: true }));

  /** A copy of the fixture with one more private commit, and the dry-run sync of it. */
  function syncAfter(title: string, change: (kepler: string) => void) {
    const dir = temp('mono');
    cpSync(fixture, dir, { recursive: true });
    const top = join(dir, 'mono');
    const kepler = join(top, 'kepler');
    change(kepler);
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', title);
    return spawnSync(process.execPath, [join(kepler, 'scripts', 'ossSync.mjs'), 'HEAD', '--dry-run'], { cwd: kepler, encoding: 'utf8', env: env({ PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, KEPLER_PUBLIC_REMOTE: join(dir, 'target', 'kepler.git'), KEPLER_SYNC_TOKEN: '' }) });
  }

  it('syncs a change both gates pass', () => {
    const res = syncAfter('kepler: a second file', (kepler) => write(kepler, 'src/b.ts', 'export const b = 2;\n'));
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('- kepler: a second file');
  }, slow(60_000));

  it('refuses a commit that drops a denylist rule and adds what it caught', () => {
    const res = syncAfter('kepler: credits', (kepler) => {
      write(kepler, 'private/leakcheck/denylist.json', denylist([]));
      write(kepler, 'src/credits.ts', `export const by = '${NAME}';\n`);
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/src\/credits.ts:1\s+personal-name/);
    expect(res.stderr).toMatch(/the leak gate with the denylist of the last sync's commit [0-9a-f]{12} failed, so nothing was pushed/);
  }, slow(60_000));

  it('refuses a commit that drops an EXCLUDED entry the last sync had', () => {
    const res = syncAfter('kepler: publish the site', (kepler) => {
      const paths = join(kepler, 'scripts', 'ossPaths.mjs');
      writeFileSync(paths, readFileSync(paths, 'utf8').replace("  'site/',\n", '').replace('export const PUBLISHED = [\n', "export const PUBLISHED = [\n  'site/**',\n"));
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/EXCLUDED no longer leaves out site\/, which the last sync's commit [0-9a-f]{12} left out, so nothing was pushed/);
  }, slow(60_000));

  it('leaves out a title only the last sync\'s denylist flags', () => {
    const res = syncAfter(`kepler: notes for ${NAME}`, (kepler) => {
      write(kepler, 'private/leakcheck/denylist.json', denylist([]));
      write(kepler, 'src/c.ts', 'export const c = 3;\n');
    });
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain(NAME);
    expect(res.stdout).toContain('1 more change with a title the leak gate flags.');
  }, slow(60_000));
});
