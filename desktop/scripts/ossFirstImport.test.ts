import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { describeBoilerplate, githubBoilerplateProblems, githubProblems, githubRepo, importProblems, boilerplateProblems, targetProblems } from './ossFirstImport.mjs';
import { EXPORT_IDENT, MAC_ONLY, MAC_ONLY_DOCS, exportCommitEnv } from './ossPaths.mjs';
import { slow } from './testTimeout';

const at = '@';
const PERSON = { GIT_AUTHOR_NAME: 'Zed Quokka', GIT_AUTHOR_EMAIL: 'zed@quokka.invalid', GIT_COMMITTER_NAME: 'Zed Quokka', GIT_COMMITTER_EMAIL: 'zed@quokka.invalid' };
const env = (extra: Record<string, string> = {}) => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...PERSON, ...extra });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8' }).trim();
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const TMP = realpathSync(tmpdir());
const dirs: string[] = [];
const temp = (name: string, base = TMP) => {
  const dir = mkdtempSync(join(base, `kepler-first-import-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A one-commit repository made the way the first import makes it, and the manifest it was made from. */
function importRepo(files: Record<string, string>, ident: Record<string, string> = exportCommitEnv()) {
  const tree = temp('tree');
  for (const [path, text] of Object.entries(files)) write(tree, path, text);
  const repo = join(temp('repo'), 'kepler.git');
  git(tree, 'init', '-q', '--bare', '--template=', '-b', 'main', repo);
  const index = { GIT_DIR: repo, GIT_WORK_TREE: tree, GIT_INDEX_FILE: join(repo, 'test-index') };
  execFileSync('git', ['add', '-A', '-f', '.'], { cwd: tree, env: env(index) });
  const root = execFileSync('git', ['write-tree'], { cwd: tree, env: env(index), encoding: 'utf8' }).trim();
  rmSync(index.GIT_INDEX_FILE);
  const privateSha = 'a'.repeat(40);
  const commit = execFileSync('git', ['commit-tree', root, '-m', 'Import kepler from aaaaaaaaaaaa'], { cwd: tree, env: env({ ...index, ...ident }), encoding: 'utf8' }).trim();
  git(tree, '--git-dir', repo, 'update-ref', 'refs/heads/main', commit);
  const manifest = {
    privateSha,
    files: git(tree, '--git-dir', repo, 'ls-tree', '-r', 'main')
      .split('\n')
      .map((l) => {
        const [meta, path] = l.split('\t');
        const [mode, , blob] = meta.split(' ');
        return { path, blob, mode };
      }),
  };
  return { repo, tree, manifest, commit };
}

describe('oss:first-import checks', () => {
  it('accepts one commit by the export identity that holds exactly the manifest', () => {
    const { repo, manifest } = importRepo({ 'README.md': 'kepler\n', 'src/a.ts': 'export const a = 1;\n' });
    expect(importProblems(repo, manifest)).toEqual([]);
  });

  it('refuses a second commit, a second ref, a person as author, and an object the commit does not reach', () => {
    const { repo, tree, manifest, commit } = importRepo({ 'README.md': 'kepler\n' }, PERSON);
    const again = execFileSync('git', ['--git-dir', repo, 'commit-tree', `${commit}^{tree}`, '-p', commit, '-m', 'later'], { cwd: tree, env: env(), encoding: 'utf8' }).trim();
    git(tree, '--git-dir', repo, 'update-ref', 'refs/heads/main', again);
    git(tree, '--git-dir', repo, 'update-ref', 'refs/heads/history', commit);
    execFileSync('git', ['--git-dir', repo, 'hash-object', '-w', '--stdin'], { input: 'a photo\n', env: env() });
    const problems = importProblems(repo, manifest).join('\n');
    expect(problems).toMatch(/2 refs, not just main: refs\/heads\/history/);
    expect(problems).toMatch(/2 commits, not 1/);
    expect(problems).toMatch(/main commit has a parent/);
    expect(problems).toMatch(/isn't authored and committed as kepler export/);
    expect(problems).toMatch(/its commit message isn't "Import kepler from aaaaaaaaaaaa"/);
    expect(problems).toMatch(/stores 1 object its commit doesn't reach/);
  });

  it('refuses a commit dated in any zone but UTC', () => {
    const { repo, manifest } = importRepo({ 'README.md': 'kepler\n' }, { ...EXPORT_IDENT, GIT_AUTHOR_DATE: '1764090815 -0600', GIT_COMMITTER_DATE: '1764090815 +0000' });
    expect(importProblems(repo, manifest)).toEqual(['its commit is dated -0600 (author) and +0000 (committer), not +0000, so it shows the time zone it was made in.']);
  });

  it('refuses a file the export leaves out, a file the manifest lacks, and a changed one', () => {
    const { repo, manifest } = importRepo({ 'README.md': 'kepler\n', 'private/build.json': '{}\n', 'mobile/app.json': '{}\n', 'src/notes.ts': 'x\n' });
    const listed = { ...manifest, files: [...manifest.files.filter((f) => f.path !== 'src/notes.ts').map((f) => (f.path === 'README.md' ? { ...f, blob: 'b'.repeat(40) } : f)), { path: 'gone.md', blob: 'c'.repeat(40), mode: '100644' }] };
    const problems = importProblems(repo, listed).join('\n');
    expect(problems).toMatch(/files the export leaves out: mobile\/app.json, private\/build.json/);
    expect(problems).toMatch(/manifest doesn't list: src\/notes.ts/);
    expect(problems).toMatch(/lacks files the export's manifest lists: gone.md/);
    expect(problems).toMatch(/differs from the private commit's in: README.md/);
  });

  it('refuses a repository that borrows objects through alternates', () => {
    const { repo, manifest } = importRepo({ 'README.md': 'kepler\n' });
    const elsewhere = join(temp('elsewhere'), 'objects');
    mkdirSync(elsewhere);
    write(repo, 'objects/info/alternates', `${elsewhere}\n`);
    expect(importProblems(repo, manifest)).toEqual([expect.stringMatching(/objects\/info\/alternates/)]);
  });

  it('reads GitHub URLs in every form git takes', () => {
    expect(githubRepo('https://github.com/Firecrawl/Yoji.git')).toBe('firecrawl/yoji');
    expect(githubRepo(`https://x-access-token:t${at}github.com/firecrawl/yoji`)).toBe('firecrawl/yoji');
    expect(githubRepo(`git${at}github.com:firecrawl/yoji.git`)).toBe('firecrawl/yoji');
    expect(githubRepo(`ssh://git${at}github.com/firecrawl/yoji.git`)).toBe('firecrawl/yoji');
    expect(githubRepo('/tmp/kepler.git')).toBeNull();
  });

  it('refuses a target that is this repo, one of its remotes, inside it, not https, or neither GitHub nor local', () => {
    const top = temp('private');
    git(top, 'init', '-q', '--template=', '-b', 'main');
    git(top, 'remote', 'add', 'origin', 'https://github.com/example-org/private-monorepo.git');
    expect(targetProblems('https://github.com/Example-Org/private-monorepo', top)).toEqual([expect.stringMatching(/is a remote of this repo/)]);
    expect(targetProblems(join(top, '.git'), top)).toEqual([expect.stringMatching(/is this repo or inside it/)]);
    expect(targetProblems(join(top, 'out', 'kepler.git'), top)).toEqual([expect.stringMatching(/is this repo or inside it/)]);
    expect(targetProblems(`git${at}github.com:example-org/kepler.git`, top)).toEqual([expect.stringMatching(/use https:\/\/github.com\/example-org\/kepler.git/)]);
    expect(targetProblems(`https://token${at}github.com/example-org/kepler.git`, top)).toEqual([expect.stringMatching(/no credentials in it/)]);
    expect(targetProblems('https://gitlab.com/example-org/kepler.git', top)).toEqual([expect.stringMatching(/neither a GitHub repository nor a local path/)]);
    expect(targetProblems('https://github.com/example-org/kepler.git', top)).toEqual([]);
    expect(targetProblems(join(temp('target'), 'kepler.git'), top)).toEqual([]);
  });

  it('refuses this repo or a path inside it through a symlinked parent, the way macOS /var points at /private/var', () => {
    const real = temp('linked');
    const link = join(temp('link'), 'tmp');
    symlinkSync(real, link);
    git(link, 'init', '-q', '--template=', 'private', '-b', 'main');
    const [viaLink, viaReal] = [join(link, 'private'), join(real, 'private')];
    for (const [target, top] of [[viaLink, viaReal], [viaReal, viaLink], [viaLink, viaLink]]) {
      expect(targetProblems(join(target, '.git'), top)).toEqual([expect.stringMatching(/is this repo or inside it/)]);
      expect(targetProblems(join(target, 'out', 'kepler.git'), top)).toEqual([expect.stringMatching(/is this repo or inside it/)]);
    }
    expect(targetProblems(join(link, 'target', 'kepler.git'), viaReal)).toEqual([]);
  });

  it('refuses a GitHub repository that is missing, renamed or not private', async () => {
    const reply = (status: number, body: object) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
    reply(404, {});
    expect(await githubProblems('example-org/kepler', 't')).toEqual([expect.stringMatching(/didn't return example-org\/kepler \(404\)/)]);
    reply(200, { full_name: 'example-org/other', private: true, visibility: 'private' });
    expect(await githubProblems('example-org/kepler', 't')).toEqual([expect.stringMatching(/returned example-org\/other/)]);
    reply(200, { full_name: 'example-org/kepler', private: false, visibility: 'public' });
    expect(await githubProblems('example-org/kepler', 't')).toEqual([expect.stringMatching(/isn't private/)]);
    reply(200, { full_name: 'Example-Org/kepler', private: true, visibility: 'private' });
    expect(await githubProblems('example-org/kepler', 't')).toEqual([]);
  });

  it('refuses a token whose listed scopes lack workflow, since the import carries .github/workflows', async () => {
    const repo = { full_name: 'example-org/kepler', private: true, visibility: 'private' };
    const reply = (scopes: string) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(repo), { status: 200, headers: { 'x-oauth-scopes': scopes } })));
    reply('repo, read:org, gist');
    expect(await githubProblems('example-org/kepler', 't')).toEqual([expect.stringMatching(/lacks the workflow scope.*gh auth refresh -s workflow/)]);
    reply('repo, workflow');
    expect(await githubProblems('example-org/kepler', 't')).toEqual([]);
  });
});


/** The commit GitHub makes when a repository is created with a README, licence and .gitignore ticked, pushed to target's main. */
function boilerplate(target: string, files: Record<string, string> = { 'README.md': '# kepler\n', LICENSE: 'MIT License\n', '.gitignore': 'node_modules\n' }) {
  const work = temp('boilerplate');
  git(work, 'init', '-q', '--template=', '-b', 'main');
  for (const [path, text] of Object.entries(files)) write(work, path, text);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'Initial commit');
  git(work, 'push', '-q', target, 'main');
  return { work, sha: git(work, 'rev-parse', 'HEAD') };
}
const bareTarget = () => {
  const target = join(temp('target'), 'kepler.git');
  git(TMP, 'init', '-q', '--bare', '--template=', '-b', 'main', target);
  return target;
};

describe('oss:first-import --replace-github-boilerplate checks', () => {
  it('accepts exactly one ref, main, at the named commit with only LICENSE, README.md and .gitignore', () => {
    const target = bareTarget();
    const { sha } = boilerplate(target);
    const { problems, objects } = boilerplateProblems(target, sha);
    expect(problems).toEqual([]);
    expect(objects).toContain(sha);
    expect(objects).toHaveLength(5);
    expect(boilerplateProblems(target, sha.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'))).problems).toEqual([expect.stringMatching(/main is [0-9a-f]{40}, not [0-9a-f]{40}\. --replace-github-boilerplate replaces only the commit it names/)]);
  });

  it('refuses a second ref, whether a branch or a tag', () => {
    const target = bareTarget();
    const { work, sha } = boilerplate(target);
    git(work, 'push', '-q', target, 'main:refs/tags/v0.0.1');
    expect(boilerplateProblems(target, sha).problems).toEqual([expect.stringMatching(/has 2 refs \(refs\/heads\/main, refs\/tags\/v0.0.1\), not just main/)]);
    const other = bareTarget();
    const second = boilerplate(other);
    git(second.work, 'push', '-q', other, 'main:refs/heads/dev');
    expect(boilerplateProblems(other, second.sha).problems).toEqual([expect.stringMatching(/has 2 refs \(refs\/heads\/dev, refs\/heads\/main\)/)]);
  });

  it('refuses a main with no ref at all, or with more than one commit', () => {
    expect(boilerplateProblems(bareTarget(), 'a'.repeat(40)).problems).toEqual([expect.stringMatching(/has 0 refs \(none\), not just main/)]);
    const target = bareTarget();
    const { work } = boilerplate(target);
    write(work, 'README.md', '# kepler, edited on GitHub\n');
    git(work, 'commit', '-q', '-am', 'Update README.md');
    git(work, 'push', '-q', target, 'main');
    expect(boilerplateProblems(target, git(work, 'rev-parse', 'HEAD')).problems).toEqual([expect.stringMatching(/has a parent, so it isn't the single commit GitHub makes/)]);
  });

  it('refuses any file beyond LICENSE, README.md and .gitignore, at the root or nested, and a symlink in their place', () => {
    const target = bareTarget();
    const { sha } = boilerplate(target, { 'README.md': '# kepler\n', 'src/app.ts': 'export {};\n', 'docs/LICENSE': 'MIT\n' });
    expect(boilerplateProblems(target, sha).problems).toEqual([expect.stringMatching(/holds docs\/LICENSE, src\/app.ts, beyond GitHub's LICENSE, README.md and .gitignore/)]);
    const linked = bareTarget();
    const { work } = boilerplate(linked, { 'README.md': '# kepler\n' });
    const one = bareTarget();
    symlinkSync('README.md', join(work, 'LICENSE'));
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '--amend', '-m', 'Initial commit');
    git(work, 'push', '-q', one, 'main');
    expect(boilerplateProblems(one, git(work, 'rev-parse', 'HEAD')).problems).toEqual([expect.stringMatching(/holds LICENSE, beyond/)]);
  });
});

describe('oss:first-import --replace-github-boilerplate GitHub reads', () => {
  const sha = 'c'.repeat(40);
  const clean: Record<string, unknown> = {
    '/branches': [{ name: 'main', protected: false }],
    '/commits': [{ sha, parents: [] }],
    '/tags': [],
    '/pulls': [],
    '/rulesets': [],
    '/rules/branches/main': [],
    '/forks': [],
  };
  const reply = (over: Record<string, unknown> = {}, status: Record<string, number> = {}) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const key = Object.keys(clean).find((k) => new URL(url).pathname.endsWith(k))!;
        return new Response(JSON.stringify(key in over ? over[key] : clean[key]), { status: status[key] ?? 200 });
      }),
    );

  it('accepts one unprotected main with one parentless commit and nothing else', async () => {
    reply();
    expect(await githubBoilerplateProblems('example-org/kepler', 't', sha)).toEqual([]);
  });

  it('refuses a second branch, protection, a second commit, a tag, a closed pull request, a ruleset, a rule and a fork', async () => {
    reply({
      '/branches': [{ name: 'main', protected: true }, { name: 'dev', protected: false }],
      '/commits': [{ sha, parents: [] }, { sha: 'd'.repeat(40), parents: [] }],
      '/tags': [{ name: 'v0.0.1' }],
      '/pulls': [{ number: 1, state: 'closed' }],
      '/rulesets': [{ name: 'main', source_type: 'Repository' }],
      '/rules/branches/main': [{ type: 'non_fast_forward' }],
      '/forks': [{ full_name: 'someone/kepler' }],
    });
    expect(await githubBoilerplateProblems('example-org/kepler', 't', sha)).toEqual([
      expect.stringMatching(/lists 2 branches \(main, dev\), not just main/),
      expect.stringMatching(/branch protection on main/),
      expect.stringMatching(/more than one commit on main/),
      expect.stringMatching(/has tags: v0.0.1/),
      expect.stringMatching(/has pull requests: #1 \(closed\)/),
      expect.stringMatching(/has rulesets: "main" \(Repository\)/),
      expect.stringMatching(/rules apply to main: non_fast_forward/),
      expect.stringMatching(/has forks: someone\/kepler/),
    ]);
  });

  it('refuses a main at another sha or with a parent', async () => {
    reply({ '/commits': [{ sha: 'd'.repeat(40), parents: [] }] });
    expect(await githubBoilerplateProblems('example-org/kepler', 't', sha)).toEqual([expect.stringMatching(/main is d{40}, not c{40} with no parent/)]);
    reply({ '/commits': [{ sha, parents: [{ sha: 'e'.repeat(40) }] }] });
    expect(await githubBoilerplateProblems('example-org/kepler', 't', sha)).toEqual([expect.stringMatching(/main is c{40} with a parent/)]);
  });

  it("treats a 403 or 404 on any read as can't verify, and refuses", async () => {
    reply({}, { '/rulesets': 403, '/forks': 404 });
    expect(await githubBoilerplateProblems('example-org/kepler', 't', sha)).toEqual([
      expect.stringMatching(/can't verify example-org\/kepler's rulesets: GitHub answered 403 .*stop until it can read/),
      expect.stringMatching(/can't verify example-org\/kepler's forks: GitHub answered 404/),
    ]);
  });

  it('describes the commit it replaces, file by file', () => {
    const commit = { sha, parents: [], author: 'A <a@example.com> 2026-11-27T22:17:00Z', committer: 'GitHub <web@example.com> 2026-11-27T22:17:00Z', subject: 'Initial commit', files: [{ mode: '100644', type: 'blob', blob: 'f'.repeat(40), size: '11357', path: 'LICENSE' }] };
    expect(describeBoilerplate('https://github.com/example-org/kepler.git', commit, true)).toEqual([
      "https://github.com/example-org/kepler.git's main is this commit, which the push replaces:",
      `  commit ${sha}, no parent, "Initial commit"`,
      '  author A <a@example.com> 2026-11-27T22:17:00Z',
      '  committer GitHub <web@example.com> 2026-11-27T22:17:00Z',
      `  100644 blob ${'f'.repeat(40)}   11357 LICENSE`,
    ]);
  });
});

describe('oss:first-import end to end', () => {
  /**
   * A private monorepo whose kepler/ history holds a photo and a name, with the real export scripts, a stub gitleaks and an
   * empty bare target. It is built once, and each test gets a plain file copy, since every git spawn is slow on Windows.
   */
  let fixture = '';
  beforeAll(() => {
    fixture = mkdtempSync(join(TMP, 'kepler-first-import-fixture-'));
    const top = join(fixture, 'mono');
    const kepler = join(top, 'kepler');
    mkdirSync(join(kepler, 'scripts'), { recursive: true });
    for (const f of ['ossFirstImport.mjs', 'ossExport.mjs', 'ossPaths.mjs', 'leakcheck.mjs', 'binaryText.mjs', 'leakText.mjs']) copyFileSync(join(import.meta.dirname, f), join(kepler, 'scripts', f));
    write(kepler, 'private/leakcheck/denylist.json', JSON.stringify({ rules: [{ id: 'personal-name', pattern: 'Zed Quokka', note: 'a person' }], paths: [{ id: 'personal-photo', path: 'me.png', note: 'a photo' }] }));
    write(kepler, 'private/build.json', '{"identity":"Developer ID Application: Zed Quokka"}\n');
    write(kepler, 'mobile/app.json', '{"owner":"zed"}\n');
    write(kepler, 'src/app.ts', 'export const app = 1;\n');
    for (const f of ['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/release-notify.yml', '.github/CODEOWNERS', '.github/dependabot.yml']) write(kepler, f, '# guard\n');
    for (const f of MAC_ONLY_DOCS) write(kepler, f, `${MAC_ONLY}\n`);
    write(kepler, 'me.png', 'a photo\n');
    write(top, 'other/secret.txt', 'not kepler\n');
    git(top, 'init', '-q', '--template=', '-b', 'main');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'Zed Quokka adds kepler');
    git(top, 'rm', '-q', 'kepler/me.png');
    git(top, 'commit', '-q', '-m', 'drop the photo');
    git(top, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    write(fixture, 'bin/gitleaks', '#!/bin/sh\n[ "$1" = version ] && exit 0\nwhile [ $# -gt 0 ]; do [ "$1" = --report-path ] && echo "[]" > "$2"; shift; done\n');
    chmodSync(join(fixture, 'bin', 'gitleaks'), 0o755);
    git(top, 'init', '-q', '--bare', '--template=', '-b', 'main', join(fixture, 'target', 'kepler.git'));
  });
  afterAll(() => rmSync(fixture, { recursive: true, force: true }));

  function monorepo(base = TMP) {
    const dir = temp('mono', base);
    cpSync(fixture, dir, { recursive: true });
    const [top, target, bin] = [join(dir, 'mono'), join(dir, 'target', 'kepler.git'), join(dir, 'bin')];
    const kepler = join(top, 'kepler');
    const runEnv = env({ PATH: `${bin}:${process.env.PATH}`, KEPLER_PUBLIC_REMOTE: target, GH_TOKEN: '', KEPLER_SYNC_TOKEN: '', TZ: 'America/New_York' });
    const run = (...args: string[]) => spawnSync(process.execPath, [join(kepler, 'scripts', 'ossFirstImport.mjs'), ...args, '--out', join(temp('out', base), 'o')], { cwd: kepler, encoding: 'utf8', env: runEnv });
    const exportAt = (rev: string, out: string) => spawnSync(process.execPath, [join(kepler, 'scripts', 'ossExport.mjs'), rev, '--out', out], { cwd: kepler, encoding: 'utf8', env: runEnv });
    return { top, kepler, target, run, exportAt };
  }

  it('pushes one commit with only the export, and none of the private history, into an empty bare repo, from a symlinked temp dir the way macOS /var points at /private/var', () => {
    const link = join(temp('link'), 'tmp');
    symlinkSync(temp('linked'), link);
    const { top, target, run } = monorepo(link);
    const sha = git(top, 'rev-parse', 'HEAD');
    const res = run(sha, '--push', target);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(git(top, '--git-dir', target, 'rev-list', '--all').split('\n')).toHaveLength(1);
    expect(git(top, '--git-dir', target, 'log', '--format=%an <%ae> %cn <%ce> %P|%s')).toBe(`kepler export <export@kepler.invalid> kepler export <export@kepler.invalid> |Import kepler from ${sha.slice(0, 12)}`);
    expect(git(top, '--git-dir', target, 'log', '--date=raw', '--format=%ad %cd')).toMatch(/^\d+ \+0000 \d+ \+0000$/);
    const workflows = ['.github/workflows/ci.yml', '.github/workflows/release-notify.yml', '.github/workflows/release.yml'];
    expect(git(top, '--git-dir', target, 'ls-tree', '-r', '--name-only', 'main').split('\n').sort()).toEqual(['.github/CODEOWNERS', '.github/dependabot.yml', ...workflows, ...MAC_ONLY_DOCS, 'scripts/binaryText.mjs', 'scripts/leakText.mjs', 'scripts/leakcheck.mjs', 'scripts/ossExport.mjs', 'scripts/ossFirstImport.mjs', 'scripts/ossPaths.mjs', 'src/app.ts'].sort());
    const [commit, tree] = git(top, '--git-dir', target, 'log', '-1', '--format=%H %T', 'main').split(' ');
    expect(res.stdout).toContain(`commit ${commit}, tree ${tree}, no parent, authored and committed as kepler export <export@kepler.invalid>, 15 files.`);
    expect(res.stdout).toContain(`workflows: ${workflows.join(', ')}.`);
    const photo = execFileSync('git', ['hash-object', '--stdin'], { input: 'a photo\n', encoding: 'utf8' }).trim();
    expect(spawnSync('git', ['--git-dir', target, 'cat-file', '-e', photo]).status).not.toBe(0);
    expect(spawnSync('git', ['--git-dir', target, 'cat-file', '-e', sha]).status).not.toBe(0);
    expect(git(top, 'for-each-ref', '--format=%(refname)')).not.toMatch(/kepler/);
  }, slow(30_000));

  it('refuses an export that fails the leak gate, and pushes nothing', () => {
    const { top, kepler, target, run } = monorepo();
    write(kepler, 'src/credits.ts', 'export const by = "Zed Quokka";\n');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'credits');
    git(top, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const res = run('HEAD', '--push', target);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/src\/credits.ts:1\s+personal-name/);
    expect(res.stderr).toMatch(/refused, and nothing was pushed:\n {2}- the export failed/);
    expect(git(top, '--git-dir', target, 'for-each-ref')).toBe('');
  }, slow(30_000));

  it('refuses to export a symlink or a submodule', () => {
    const { top, kepler, exportAt } = monorepo();
    const target = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: top, input: '../private/build.json', encoding: 'utf8' }).trim();
    git(top, 'update-index', '--add', '--cacheinfo', `120000,${target},kepler/src/notes.md`);
    git(top, 'update-index', '--add', '--cacheinfo', `160000,${git(top, 'rev-parse', 'HEAD')},kepler/vendor/engine`);
    git(top, 'commit', '-q', '-m', 'links');
    const res = exportAt('HEAD', join(temp('out'), 'o'));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the export would publish src/notes.md (a symlink), vendor/engine (a submodule). Commit the file itself instead.');
  }, slow(30_000));

  it('refuses to export a file PUBLISHED does not list, until EXCLUDED leaves it out on purpose', () => {
    const { top, kepler, exportAt } = monorepo();
    write(kepler, 'notes/todo.md', 'ship it\n');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'notes');
    const res = exportAt('HEAD', join(temp('out'), 'o'));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('oss:export: this file is under kepler/ but neither published nor left out:\n  notes/todo.md\n');
    const paths = join(kepler, 'scripts', 'ossPaths.mjs');
    writeFileSync(paths, readFileSync(paths, 'utf8').replace('export const EXCLUDED = [\n', "export const EXCLUDED = [\n  'notes/',\n"));
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'keep the notes private');
    const out = join(temp('out'), 'o');
    expect(exportAt('HEAD', out).status).toBe(0);
    expect(git(top, '--git-dir', join(out, 'repo'), 'ls-tree', '-r', '--name-only', 'export')).not.toContain('notes/');
  }, slow(30_000));

  it('commits files the tree\'s .gitignore lists, dated in UTC, and gates them, node_modules/ included', () => {
    const { top, kepler, exportAt } = monorepo();
    write(kepler, '.gitignore', 'node_modules/\nbuild/\n');
    write(kepler, 'src/build/kept.ts', 'export const kept = 1;\n');
    git(top, 'add', '-A', '-f');
    git(top, 'commit', '-q', '-m', 'ignored but tracked');
    const out = join(temp('out'), 'o');
    const res = exportAt('HEAD', out);
    expect(res.status).toBe(0);
    expect(git(top, '--git-dir', join(out, 'repo'), 'ls-tree', '-r', '--name-only', 'export')).toContain('src/build/kept.ts');
    expect(git(top, '--git-dir', join(out, 'repo'), 'log', '--date=raw', '--format=%ad %cd', 'export')).toMatch(/^\d+ \+0000 \d+ \+0000$/);
    write(kepler, 'src/vendor/node_modules/leak.ts', 'by Zed Quokka\n');
    git(top, 'add', '-A', '-f');
    git(top, 'commit', '-q', '-m', 'vendored');
    const leak = exportAt('HEAD', join(temp('out'), 'o'));
    expect(leak.status).toBe(1);
    expect(leak.stderr).toMatch(/src\/vendor\/node_modules\/leak.ts:1\s+personal-name/);
  }, slow(30_000));

  it('refuses a commit that is not on origin/main, and a target that already has refs', () => {
    const { top, kepler, target, run } = monorepo();
    write(kepler, 'src/later.ts', 'export const later = 1;\n');
    git(top, 'add', '-A');
    git(top, 'commit', '-q', '-m', 'unmerged');
    expect(run('HEAD', '--push', target).stderr).toMatch(/isn't on origin\/main/);
    expect(run('HEAD~1', '--push', target).status).toBe(0);
    const again = run('HEAD~1', '--push', target);
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/already has refs/);
  }, slow(30_000));

  it("replaces GitHub's initial commit named by --replace-github-boilerplate, prints what it replaces, and leaves one commit on main", () => {
    const { top, target, run } = monorepo();
    const { sha: initial } = boilerplate(target);
    const res = run('HEAD', '--push', target, '--replace-github-boilerplate', initial);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`${target}'s main is this commit, which the push replaces:\n  commit ${initial}, no parent, "Initial commit"`);
    expect(res.stdout).toMatch(/100644 blob [0-9a-f]{40} +12 LICENSE/);
    expect(res.stdout).toContain(`replacing GitHub's initial commit ${initial} with a force update leased on it`);
    expect(git(top, '--git-dir', target, 'rev-list', '--all').split('\n')).toHaveLength(1);
    expect(git(top, '--git-dir', target, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    expect(git(top, '--git-dir', target, 'log', '--format=%an %P|%s', 'main')).toBe(`kepler export |Import kepler from ${git(top, 'rev-parse', '--short=12', 'HEAD')}`);
  }, slow(30_000));

  it('refuses a target with two commits or a tag even with the flag, and pushes nothing', () => {
    const { target, run } = monorepo();
    const { work } = boilerplate(target);
    write(work, 'README.md', '# kepler, edited\n');
    git(work, 'commit', '-q', '-am', 'Update README.md');
    git(work, 'push', '-q', target, 'main');
    const second = git(work, 'rev-parse', 'HEAD');
    const two = run('HEAD', '--push', target, '--replace-github-boilerplate', second);
    expect(two.status).toBe(1);
    expect(two.stderr).toMatch(/has a parent, so it isn't the single commit GitHub makes/);
    expect(two.stdout).toContain(`${target}'s main is this commit:\n  commit ${second}, parent `);
    expect(two.stdout).not.toMatch(/which the push replaces/);
    expect(git(TMP, '--git-dir', target, 'rev-parse', 'main')).toBe(second);

    const tagged = monorepo().target;
    const initial = boilerplate(tagged);
    git(initial.work, 'push', '-q', tagged, 'main:refs/tags/v0.0.1');
    const tag = run('HEAD', '--push', tagged, '--replace-github-boilerplate', initial.sha);
    expect(tag.status).toBe(1);
    expect(tag.stderr).toMatch(/has 2 refs \(refs\/heads\/main, refs\/tags\/v0.0.1\), not just main/);
    expect(tag.stderr).toMatch(/nothing was pushed/);
    expect(git(TMP, '--git-dir', tagged, 'rev-parse', 'main')).toBe(initial.sha);
  }, slow(30_000));

  it('refuses to replace anything without the flag, with a different or short sha, or without --push, and pushes nothing', () => {
    const { target, run } = monorepo();
    const { sha: initial } = boilerplate(target);
    const other = initial.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'));
    const cases: [string[], RegExp][] = [
      [['--push', target], new RegExp(`already has refs.*rerun with --replace-github-boilerplate ${initial}\\.`)],
      [['--push', target, '--replace-github-boilerplate', other], /main is [0-9a-f]{40}, not [0-9a-f]{40}/],
      [['--push', target, '--replace-github-boilerplate', initial.slice(0, 7)], /full 40-character sha/],
      [['--replace-github-boilerplate', initial], /goes with --push/],
    ];
    for (const [args, why] of cases) {
      const res = run('HEAD', ...args);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(why);
      expect(res.stderr).toMatch(/nothing was pushed/);
      expect(git(TMP, '--git-dir', target, 'rev-parse', 'main')).toBe(initial);
    }
  }, slow(30_000));
});
