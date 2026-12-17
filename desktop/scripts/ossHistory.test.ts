import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { historyProblems, pageProblems } from './ossHistory.mjs';
import { EXPORT_IDENT, exportCommitEnv } from './ossPaths.mjs';

const NAME = 'Zed Quokka';
const at = '@';
const DENYLIST = {
  rules: [
    { id: 'personal-name', pattern: NAME, note: 'a person' },
    { id: 'email', pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}', allow: '@[A-Za-z0-9.-]*\\.invalid$', flags: 'i', note: 'an email' },
  ],
  paths: [],
};
const TMP = realpathSync(tmpdir());
const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(TMP, `kepler-history-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const BASE = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const SYNC_BOT = { GIT_AUTHOR_NAME: 'kepler-sync[bot]', GIT_AUTHOR_EMAIL: `1+kepler-sync[bot]${at}users.noreply.github.com`, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: `noreply${at}github.com`, GIT_AUTHOR_DATE: '1764090815 +0000', GIT_COMMITTER_DATE: '1764090815 +0000' };
const LISTED = [
  { names: ['mara-orbit'], emails: [`mara${at}lumen.example`, `7+mara-orbit${at}users.noreply.github.com`] },
  { names: ['orbit-bot[bot]'], emails: [`9+orbit-bot[bot]${at}users.noreply.github.com`, `bots${at}orbit.example`] },
];
const ORBIT_BOT = { GIT_AUTHOR_NAME: 'orbit-bot[bot]', GIT_AUTHOR_EMAIL: `9+orbit-bot[bot]${at}users.noreply.github.com`, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: `noreply${at}github.com`, GIT_AUTHOR_DATE: '1764090815 +0000', GIT_COMMITTER_DATE: '1764090815 +0000' };
/** Mara merging on the web: GitHub writes and signs the merge in her zone. */
const WEB_MERGE = { GIT_AUTHOR_NAME: 'mara-orbit', GIT_AUTHOR_EMAIL: `mara${at}lumen.example`, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: `noreply${at}github.com`, GIT_AUTHOR_DATE: '1764090815 -0600', GIT_COMMITTER_DATE: '1764090815 -0600' };
const PERSON = { GIT_AUTHOR_NAME: 'Mara Quinn', GIT_AUTHOR_EMAIL: `mara${at}lumen.dev`, GIT_COMMITTER_NAME: 'Mara Quinn', GIT_COMMITTER_EMAIL: `mara${at}lumen.dev`, GIT_AUTHOR_DATE: '1764090815 -0600', GIT_COMMITTER_DATE: '1764090815 -0600' };

/** A bare repository with one commit per step, each made from files as the given identity; ref names where it ends up. */
function repo(steps: { files: Record<string, string>; ident: Record<string, string>; message: string; ref: string; signed?: boolean }[]) {
  const git = join(temp('repo'), 'kepler.git');
  execFileSync('git', ['init', '-q', '--bare', '--template=', '-b', 'main', git], { env: BASE });
  const shas: string[] = [];
  for (const step of steps) {
    const tree = temp('tree');
    for (const [path, text] of Object.entries(step.files)) write(tree, path, text);
    const env = { ...BASE, GIT_DIR: git, GIT_WORK_TREE: tree, GIT_INDEX_FILE: join(temp('index'), 'index') };
    execFileSync('git', ['add', '-A', '-f', '.'], { cwd: tree, env });
    const root = execFileSync('git', ['write-tree'], { cwd: tree, env, encoding: 'utf8' }).trim();
    const parent = shas.at(-1);
    let sha = execFileSync('git', ['commit-tree', root, ...(parent ? ['-p', parent] : []), '-m', step.message], { cwd: tree, env: { ...env, ...step.ident }, encoding: 'utf8' }).trim();
    if (step.signed) {
      const raw = execFileSync('git', ['--git-dir', git, 'cat-file', 'commit', sha], { env: BASE, encoding: 'utf8' });
      const body = raw.indexOf('\n\n');
      const signature = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n wsBcBAABCAAQ\n -----END PGP SIGNATURE-----\n';
      sha = execFileSync('git', ['--git-dir', git, 'hash-object', '-t', 'commit', '-w', '--stdin'], { env: BASE, input: `${raw.slice(0, body + 1)}${signature}${raw.slice(body + 1)}`, encoding: 'utf8' }).trim();
    }
    execFileSync('git', ['--git-dir', git, 'update-ref', step.ref, sha], { env: BASE });
    shas.push(sha);
  }
  return { git, shas: shas.map((s) => s.slice(0, 12)) };
}

describe('oss:history checks', () => {
  it('passes commits by the export, the sync App and GitHub, dated in UTC, whose trees, identities and messages are clean', () => {
    const { git } = repo([
      { files: { 'src/a.ts': 'export const a = 1;\n' }, ident: exportCommitEnv(), message: 'Import kepler from aaaaaaaaaaaa', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: SYNC_BOT, message: 'Sync from bbbbbbbbbbbb (#2)\n\nCo-authored-by: kepler export <export@kepler.invalid>', ref: 'refs/heads/main' },
    ]);
    expect(historyProblems(git, DENYLIST)).toEqual({ commits: 2, trees: 2, blobs: 2, identity: [], metadata: [], files: [], notes: [] });
  });

  it('flags another identity, a zone other than UTC, a name in an identity or message, and a file any ref still reaches', () => {
    const { git, shas } = repo([
      { files: { 'src/a.ts': 'export const a = 1;\n', 'docs/notes.md': `intro\nby ${NAME}\n` }, ident: { ...EXPORT_IDENT, GIT_AUTHOR_DATE: '1764090815 -0600', GIT_COMMITTER_DATE: '1764090815 -0600' }, message: 'Import kepler from aaaaaaaaaaaa', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: SYNC_BOT, message: 'Sync from bbbbbbbbbbbb (#2)', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: PERSON, message: `ci: a fix\n\nThanks, ${NAME}`, ref: 'refs/pull/3/head' },
    ]);
    const [first, , third] = shas;
    const problems = historyProblems(git, DENYLIST);
    expect(problems.identity).toEqual([`${third}  its author and committer aren't kepler export, kepler-sync[bot], GitHub or a listed identity`, `${third}  dated -0600, not +0000`, `${first}  dated -0600, not +0000`]);
    expect(problems.metadata).toEqual([`${third}  email, personal-name`]);
    expect(problems.files).toEqual([`${first}  1 file: personal-name (1); for example docs/notes.md:2`]);
    expect(problems.trees).toBe(2);
  });

  it('allows a maintainer as author and merger, and notes a web merge GitHub dated in the merger\'s zone', () => {
    const { git, shas } = repo([
      { files: { 'src/a.ts': 'export const a = 1;\n' }, ident: exportCommitEnv(), message: 'Import kepler from aaaaaaaaaaaa', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: WEB_MERGE, message: 'Merge pull request #2 from lumen/sync/bbbbbbbbbbbb', ref: 'refs/heads/main', signed: true },
      { files: { 'src/a.ts': 'export const a = 3;\n' }, ident: { ...WEB_MERGE, GIT_AUTHOR_EMAIL: `7+mara-orbit${at}users.noreply.github.com`, GIT_AUTHOR_DATE: '1764090815 +0000', GIT_COMMITTER_DATE: '1764090815 +0000' }, message: 'Sync from cccccccccccc (#3)', ref: 'refs/heads/main' },
    ]);
    const problems = historyProblems(git, DENYLIST, LISTED);
    expect(problems).toMatchObject({ identity: [], metadata: [], files: [] });
    expect(problems.notes).toEqual([`${shas[1]}  dated -0600, not +0000, in a merge GitHub made on the web`]);
  });

  it('still fails an unknown identity, the export dated outside UTC, an unsigned commit posing as a web merge, and a maintainer\'s message the denylist flags', () => {
    const { git, shas } = repo([
      { files: { 'src/a.ts': 'export const a = 1;\n' }, ident: { ...EXPORT_IDENT, GIT_AUTHOR_DATE: '1764090815 -0600', GIT_COMMITTER_DATE: '1764090815 -0600' }, message: 'Import kepler from aaaaaaaaaaaa', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: WEB_MERGE, message: 'Merge pull request #2 from lumen/sync/bbbbbbbbbbbb', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 3;\n' }, ident: { ...WEB_MERGE, GIT_AUTHOR_DATE: '1764090815 +0000', GIT_COMMITTER_DATE: '1764090815 +0000' }, message: `ci: a fix\n\nThanks, ${NAME}`, ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 4;\n' }, ident: { ...PERSON, GIT_AUTHOR_NAME: 'Ana Quill', GIT_COMMITTER_NAME: 'Ana Quill', GIT_AUTHOR_DATE: '1764090815 +0000', GIT_COMMITTER_DATE: '1764090815 +0000' }, message: 'ci: another fix', ref: 'refs/heads/main' },
    ]);
    const [exported, unsigned, thanks, unknown] = shas;
    const problems = historyProblems(git, DENYLIST, LISTED);
    expect(problems.identity).toEqual([`${unknown}  its author and committer aren't kepler export, kepler-sync[bot], GitHub or a listed identity`, `${unsigned}  dated -0600, not +0000`, `${exported}  dated -0600, not +0000`]);
    expect(problems.metadata).toEqual([`${unknown}  email`, `${thanks}  personal-name`]);
    expect(problems.notes).toEqual([]);
  });

  it('allows a listed bot and the email its message signs off with, and still reads the rest of its message', () => {
    const { git, shas } = repo([
      { files: { 'src/a.ts': 'export const a = 1;\n' }, ident: exportCommitEnv(), message: 'Import kepler from aaaaaaaaaaaa', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: ORBIT_BOT, message: `Bump the npm group\n\nSigned-off-by: orbit-bot[bot] <bots${at}orbit.example>`, ref: 'refs/heads/orbit/npm' },
      { files: { 'src/a.ts': 'export const a = 3;\n' }, ident: ORBIT_BOT, message: `Bump the npm group\n\nSigned-off-by: orbit-bot[bot] <xbots${at}orbit.example>\nThanks, ${NAME}`, ref: 'refs/pull/4/head' },
    ]);
    const problems = historyProblems(git, DENYLIST, LISTED);
    expect(problems.identity).toEqual([]);
    expect(problems.metadata).toEqual([`${shas[2]}  email, personal-name`]);
  });

  it('flags a page text the denylist catches, and allows GitHub noreply addresses', () => {
    const items = [
      { where: 'pull request #2 body', text: `Sync from bbbbbbbbbbbb\n\n- kepler: a fix by 1+mara${at}users.noreply.github.com` },
      { where: 'pull request #3 comment 7', text: `Looks good.\nThanks, ${NAME} <zed${at}lumen.dev>` },
      { where: 'issue #4 body', text: null },
    ];
    expect(pageProblems(items, DENYLIST)).toEqual(['pull request #3 comment 7  personal-name (line 2), email (line 2)']);
  });
});

describe.skipIf(process.platform === 'win32')('pnpm oss:history', () => {
  /** The script in a kepler/ of its own, against a local repository, with a stand-in gh that serves one pull request. */
  function run(body: string, steps: Parameters<typeof repo>[0]) {
    const kepler = temp('kepler');
    for (const f of ['ossHistory.mjs', 'ossPaths.mjs', 'binaryText.mjs', 'leakText.mjs']) {
      mkdirSync(join(kepler, 'scripts'), { recursive: true });
      copyFileSync(join(import.meta.dirname, f), join(kepler, 'scripts', f));
    }
    write(kepler, 'private/leakcheck/denylist.json', JSON.stringify(DENYLIST));
    write(kepler, 'private/leakcheck/history.json', JSON.stringify({ identities: LISTED }));
    const gh = join(temp('bin'), 'gh');
    writeFileSync(gh, `#!/bin/sh\ncase "$3" in\n  repos/lumen/kepler/issues\\?*) echo '${JSON.stringify({ number: 2, title: 'Sync from bbbbbbbbbbbb', body, pr: true })}' ;;\nesac\n`);
    chmodSync(gh, 0o755);
    const { git } = repo(steps);
    return spawnSync(process.execPath, [join(kepler, 'scripts', 'ossHistory.mjs'), 'lumen/kepler', '--remote', git], { encoding: 'utf8', env: { ...BASE, KEPLER_GH: gh } });
  }

  it('passes a clean repository and pages, a maintainer\'s web merge noted, and fails a flagged page', () => {
    const clean = [
      { files: { 'src/a.ts': 'export const a = 1;\n' }, ident: exportCommitEnv(), message: 'Import kepler from aaaaaaaaaaaa', ref: 'refs/heads/main' },
      { files: { 'src/a.ts': 'export const a = 2;\n' }, ident: WEB_MERGE, message: 'Merge pull request #2 from lumen/sync/bbbbbbbbbbbb', ref: 'refs/heads/main', signed: true },
    ];
    let res = run('The private changes since the last sync.', clean);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('oss:history: lumen/kepler: 1 refs (1 branches, 0 tags, 0 pull request refs), 2 commits, 2 distinct trees, 2 distinct files, 2 page texts.');
    expect(res.stdout).toMatch(/notes, which don't fail it \(1\):\n {2}[0-9a-f]{12} {2}dated -0600, not \+0000, in a merge GitHub made on the web/);
    expect(res.stdout).toContain('every commit, tree and page passes.');
    res = run(`- kepler: credits for ${NAME}`, clean);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('  pull request #2 body  personal-name (line 1)');
    expect(res.stderr).not.toContain(NAME);
  });
});
