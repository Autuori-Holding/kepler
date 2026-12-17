#!/usr/bin/env node
// pnpm oss:first-import <sha> [--push <git url>] [--out <dir>] [--verify]: the one-time first import of kepler/ into a new, empty,
// private firecrawl/yoji (private/first-import.md). firecrawl/yoji starts from a fresh history, never from this repo's:
// kepler/'s history holds everything the export leaves out, and the leak gate scans files, never history.
//
// It runs pnpm oss:export at that commit, which fails on a leak, and makes a new repository from the export tree alone
// with exactly one commit, "Import kepler from <short sha>", as the neutral export identity. oss:sync reads that message
// to find where the next sync starts. It then checks the new repository and refuses it unless it has one ref (main),
// one commit with no parent, no alternates, no object the commit doesn't reach, and exactly the files and blobs the
// export's manifest lists, none of them a path the export leaves out; and the strict leak gate passes on the files as
// committed. It prints the commit, its tree, its (absent) parent, its identity, its file count and every workflow file it
// carries: all of the export's .github/workflows, ci.yml, release.yml and release-notify.yml included. --verify then
// runs the export's own install, typecheck, tests and build (as pnpm oss:export --verify does) on a checkout of the commit.
//
// Without --push it stops there and leaves the repository at <out>/kepler.git (default out/oss-first-import/<short sha>)
// to inspect. --push <url> pushes main, and only main, from that repository to a GitHub https URL or a local path. It
// refuses a target that is this repo or one of its remotes, a target that already has any ref, a commit that isn't on
// origin/main, and on GitHub a repository the API doesn't report as private. After the push it checks the target has
// exactly the one ref, and for a local path runs every check above on the target too.
//
// --replace-github-boilerplate <sha> lets the push replace the one commit GitHub makes when a repository is created with a
// README, licence or .gitignore, and nothing else. Without it, such a target is refused, and the refusal prints what main
// holds and the exact flag. With it, the target must have exactly one ref, main, at exactly that full sha: a commit with no
// parent whose tree holds only LICENSE, README.md and .gitignore. On GitHub the API must also list main as the only,
// unprotected branch with that one commit, and no tag, pull request (open or closed), ruleset, rule on main or fork; a
// read GitHub answers with 401, 403 or 404 (a missing App install) can't verify that and refuses. It prints exactly what it
// replaces, then forces main over that commit with a lease on that sha, so it runs only before any ruleset exists.
//
// A GitHub push authenticates with KEPLER_SYNC_TOKEN or GH_TOKEN, sent as a header so no log or error message can show it.
// GitHub refuses a push that adds .github/workflows from an OAuth token without the workflow scope, so a token whose
// scopes GitHub lists and that lacks it is refused before anything is exported.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLEAN, EXPORT_IDENT, exportCommitEnv, privateOnly, published } from './ossPaths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const git = (args, opts = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts, env: { ...process.env, ...CLEAN, ...opts.env } }).trim();
const lines = (s) => s.split('\n').filter(Boolean);

class Refusal extends Error {
  constructor(problems) {
    super(problems.join('\n'));
    this.problems = problems;
  }
}

/** Everything wrong with a first-import repository: it may hold the export the manifest lists, as one commit, and nothing else. */
export function importProblems(gitDir, manifest, leftBehind = []) {
  const g = (...a) => git(['--git-dir', gitDir, ...a]);
  const short = manifest.privateSha.slice(0, 12);
  const refs = lines(g('for-each-ref', '--format=%(refname)'));
  if (!refs.includes('refs/heads/main')) return ['it has no main.'];
  const problems = [];
  if (refs.length !== 1) problems.push(`it has ${refs.length} refs, not just main: ${refs.filter((r) => r !== 'refs/heads/main').join(', ')}.`);

  const commits = lines(g('rev-list', '--all'));
  if (commits.length !== 1) problems.push(`it has ${commits.length} commits, not 1.`);
  if (g('rev-list', '--parents', '-n', '1', 'main').split(' ').length !== 1) problems.push('its main commit has a parent.');
  const [an, ae, cn, ce, ad, cd, message] = g('log', '-1', '--date=raw', '--format=%an%x00%ae%x00%cn%x00%ce%x00%ad%x00%cd%x00%B', 'main').split('\0');
  const ident = EXPORT_IDENT;
  if (an !== ident.GIT_AUTHOR_NAME || ae !== ident.GIT_AUTHOR_EMAIL || cn !== ident.GIT_COMMITTER_NAME || ce !== ident.GIT_COMMITTER_EMAIL) {
    problems.push(`its commit isn't authored and committed as ${ident.GIT_AUTHOR_NAME} <${ident.GIT_AUTHOR_EMAIL}>.`);
  }
  if (!ad.endsWith(' +0000') || !cd.endsWith(' +0000')) problems.push(`its commit is dated ${ad.split(' ')[1]} (author) and ${cd.split(' ')[1]} (committer), not +0000, so it shows the time zone it was made in.`);
  if (message.trim() !== `Import kepler from ${short}`) problems.push(`its commit message isn't "Import kepler from ${short}".`);

  const dir = g('rev-parse', '--absolute-git-dir');
  for (const f of ['objects/info/alternates', 'objects/info/http-alternates', 'shallow', 'info/grafts']) {
    if (existsSync(join(dir, f))) problems.push(`it has ${f}, so it can reach objects or history beyond its own commit.`);
  }
  const reachable = new Set(lines(g('rev-list', '--objects', '--all')).map((l) => l.split(' ')[0]));
  const left = new Set(leftBehind);
  const stray = lines(g('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')).filter((o) => !reachable.has(o) && !left.has(o));
  if (stray.length) problems.push(`it stores ${stray.length} object${stray.length === 1 ? '' : 's'} its commit doesn't reach.`);

  const have = new Map(
    g('ls-tree', '-r', '-z', '--full-tree', 'main')
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        const [mode, , blob] = meta.split(' ');
        return [path, `${mode} ${blob}`];
      }),
  );
  const want = new Map(manifest.files.map((f) => [f.path, `${f.mode} ${f.blob}`]));
  const list = (paths) => `${paths.slice(0, 10).join(', ')}${paths.length > 10 ? `, and ${paths.length - 10} more` : ''}`;
  const outside = [...have.keys()].filter((p) => !published(p));
  const extra = [...have.keys()].filter((p) => !want.has(p) && published(p));
  const missing = [...want.keys()].filter((p) => !have.has(p));
  const changed = [...want.keys()].filter((p) => have.has(p) && have.get(p) !== want.get(p));
  if (outside.length) problems.push(`it has files the export leaves out: ${list(outside)}.`);
  if (extra.length) problems.push(`it has files the export's manifest doesn't list: ${list(extra)}.`);
  if (missing.length) problems.push(`it lacks files the export's manifest lists: ${list(missing)}.`);
  if (changed.length) problems.push(`its copy differs from the private commit's in: ${list(changed)}.`);
  return problems;
}

/** owner/name, lowercased, when a git URL points at GitHub, else null. */
export function githubRepo(url) {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** The directory a local git URL names, or null for any network URL. */
function localPath(url) {
  if (/^file:\/\//i.test(url)) return fileURLToPath(url);
  if (/^[a-z][\w+.-]*:\/\//i.test(url) || /^[^/]+@[^/]+:/.test(url)) return null;
  return resolve(url);
}

/** The path with every symlink resolved, including in the existing ancestors of a path that doesn't exist yet. */
function real(path) {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(real(parent), basename(abs));
  }
}

/**
 * Why a URL can't be the first import's target, from what this repo knows alone: only a GitHub https URL or a local
 * path will do, and never this repo, one of its remotes, or a path inside its checkout.
 */
export function targetProblems(url, top) {
  const gh = githubRepo(url);
  const local = gh ? null : localPath(url);
  if (!gh && !local) return [`${url} is neither a GitHub repository nor a local path.`];
  if (gh && !/^https:\/\/github\.com\//i.test(url)) return [`use https://github.com/${gh}.git with no credentials in it; the token goes in KEPLER_SYNC_TOKEN or GH_TOKEN.`];
  const remotes = lines(git(['remote', '-v'], { cwd: top })).map((l) => l.split(/\s+/)[1]);
  const same = (u) => (gh ? githubRepo(u) === gh : localPath(u) !== null && real(localPath(u)) === real(local));
  if (remotes.some(same)) return [`${url} is a remote of this repo. The first import only ever goes into a new, separate repository.`];
  const ours = [real(top), real(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: top }))];
  if (local && ours.some((p) => real(local) === p || real(local).startsWith(p + sep))) return [`${url} is this repo or inside it.`];
  return [];
}

/** Why a GitHub repository can't take the first import: the API must find it under that name and report it private. */
export async function githubProblems(repo, token) {
  const res = await fetch(`https://api.github.com/repos/${repo}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return [`GitHub didn't return ${repo} (${res.status}), so nothing about it can be verified. A token or GitHub App install that can't read it gives 401, 403 or 404. Stop until it can, or create it as a private repository first.`];
  if (String(body.full_name).toLowerCase() !== repo) return [`GitHub returned ${body.full_name} for ${repo}; push to the repository's current name.`];
  if (body.private !== true || body.visibility !== 'private') return [`${repo} isn't private. The first import goes into a private repository, which goes public only after private/first-import.md's checklist.`];
  const scopes = res.headers?.get?.('x-oauth-scopes');
  if (scopes != null && !scopes.split(',').map((s) => s.trim()).includes('workflow')) {
    return [`the token lacks the workflow scope, and the import carries .github/workflows, so GitHub would refuse the push. Run gh auth refresh -s workflow.`];
  }
  return [];
}

/** The files GitHub commits when a repository is created with a README, licence or .gitignore ticked. */
const BOILERPLATE = new Set(['LICENSE', 'README.md', '.gitignore']);

/**
 * What the target holds when it isn't empty, and why the first import can't replace it. It may hold exactly one ref,
 * main, at one commit with no parent whose tree holds only GitHub's LICENSE, README.md and .gitignore, and with
 * --replace-github-boilerplate <sha> that commit must be exactly sha. commit describes what main holds whenever it
 * could be read, and objects lists what the commit brings, which the push leaves unreachable.
 */
export function boilerplateProblems(url, sha, auth = {}) {
  const ls = spawnSync('git', ['ls-remote', url], { encoding: 'utf8', env: { ...process.env, ...CLEAN, ...auth } });
  if (ls.status !== 0) return { problems: [`can't read ${url}.`] };
  const refs = lines(ls.stdout)
    .map((l) => l.split('\t'))
    .filter(([, name]) => name !== 'HEAD');
  const names = refs.map(([, name]) => name);
  if (names.length !== 1 || names[0] !== 'refs/heads/main') return { problems: [`${url} has ${names.length} refs (${names.join(', ') || 'none'}), not just main, so it isn't a repository GitHub just created.`] };
  const head = refs[0][0];
  const dir = mkdtempSync(join(tmpdir(), 'kepler-boilerplate-'));
  try {
    git(['init', '-q', '--bare', '--template=', dir]);
    const fetched = spawnSync('git', ['--git-dir', dir, 'fetch', '-q', '--no-tags', url, 'refs/heads/main'], { encoding: 'utf8', env: { ...process.env, ...CLEAN, ...auth } });
    if (fetched.status !== 0) return { problems: [`can't fetch main from ${url} to check it.`] };
    const g = (...a) => git(['--git-dir', dir, ...a]);
    if (g('rev-parse', 'FETCH_HEAD') !== head) return { problems: [`${url}'s main moved while it was being checked.`] };
    const [parents, author, committer, subject] = g('log', '-1', '--format=%P%x00%an <%ae> %aI%x00%cn <%ce> %cI%x00%s', head).split('\0');
    const files = g('ls-tree', '-r', '-z', '-l', '--full-tree', head)
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        const [mode, type, blob, size] = meta.split(/ +/);
        return { mode, type, blob, size, path };
      });
    const commit = { sha: head, parents: lines(parents.replace(/ /g, '\n')), author, committer, subject, files };
    const problems = [];
    if (commit.parents.length) problems.push(`${head.slice(0, 12)} has a parent, so it isn't the single commit GitHub makes.`);
    const other = files.filter((e) => !(e.mode === '100644' && e.type === 'blob' && BOILERPLATE.has(e.path))).map((e) => e.path);
    if (other.length) problems.push(`${head.slice(0, 12)} holds ${other.slice(0, 10).join(', ')}${other.length > 10 ? `, and ${other.length - 10} more` : ''}, beyond GitHub's LICENSE, README.md and .gitignore.`);
    if (sha && head !== sha) problems.push(`${url}'s main is ${head}, not ${sha}. --replace-github-boilerplate replaces only the commit it names.`);
    return { problems, commit, objects: problems.length ? [] : lines(g('rev-list', '--objects', head)).map((l) => l.split(' ')[0]) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The lines that say exactly what --replace-github-boilerplate replaces. */
export function describeBoilerplate(url, commit, replacing) {
  return [
    `${url}'s main is this commit${replacing ? ', which the push replaces' : ''}:`,
    `  commit ${commit.sha}, ${commit.parents.length ? `parent ${commit.parents.join(' ')}` : 'no parent'}, "${commit.subject}"`,
    `  author ${commit.author}`,
    `  committer ${commit.committer}`,
    ...commit.files.map((e) => `  ${e.mode} ${e.type} ${e.blob} ${String(e.size).padStart(7)} ${e.path}`),
  ];
}

/**
 * Why GitHub says the repository isn't just what it made: a repository with GitHub's initial commit may have one branch,
 * main, unprotected, holding that one commit, and no tag, pull request (open or closed), ruleset, branch rule or fork.
 * A read that GitHub answers with anything but success, such as the 401, 403 or 404 a missing App install or token
 * access gives, means it can't be verified, which refuses too.
 */
export async function githubBoilerplateProblems(repo, token, sha) {
  const reads = [
    ['branches', '/branches?per_page=100'],
    ['commits on main', '/commits?sha=main&per_page=2'],
    ['tags', '/tags?per_page=100'],
    ['pull requests', '/pulls?state=all&per_page=100'],
    ['rulesets', '/rulesets?includes_parents=true&per_page=100'],
    ['rules on main', '/rules/branches/main?per_page=100'],
    ['forks', '/forks?per_page=100'],
  ];
  const got = await Promise.all(
    reads.map(async ([what, path]) => {
      const res = await fetch(`https://api.github.com/repos/${repo}${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
      return { what, path, status: res.status, body: res.ok ? await res.json().catch(() => null) : null };
    }),
  );
  const problems = got
    .filter((r) => !Array.isArray(r.body))
    .map((r) => `can't verify ${repo}'s ${r.what}: GitHub answered ${r.status} to GET repos/${repo}${r.path}. A missing GitHub App install or token access gives 401, 403 or 404, so stop until it can read the repository.`);
  if (problems.length) return problems;
  const [branches, commits, tags, pulls, rulesets, rules, forks] = got.map((r) => r.body);
  const names = branches.map((b) => b.name);
  if (names.length !== 1 || names[0] !== 'main') problems.push(`GitHub lists ${names.length} branches (${names.join(', ') || 'none'}), not just main.`);
  const guarded = branches.filter((b) => b.protected).map((b) => b.name);
  if (guarded.length) problems.push(`GitHub reports branch protection on ${guarded.join(', ')}. --replace-github-boilerplate runs only before any protection or ruleset exists.`);
  if (commits.length > 1) problems.push('GitHub lists more than one commit on main, not 1.');
  else if (!commits.length) problems.push('GitHub lists no commit on main.');
  else if (commits[0].sha !== sha || (commits[0].parents ?? []).length) problems.push(`GitHub's main is ${commits[0].sha}${(commits[0].parents ?? []).length ? ' with a parent' : ''}, not ${sha} with no parent.`);
  if (tags.length) problems.push(`${repo} has tags: ${tags.map((t) => t.name).join(', ')}.`);
  if (pulls.length) problems.push(`${repo} has pull requests: ${pulls.map((p) => `#${p.number} (${p.state})`).join(', ')}.`);
  if (rulesets.length) problems.push(`${repo} has rulesets: ${rulesets.map((r) => `"${r.name}" (${r.source_type ?? 'Repository'})`).join(', ')}. --replace-github-boilerplate runs only before the protect script or any other ruleset.`);
  if (rules.length) problems.push(`rules apply to main: ${[...new Set(rules.map((r) => r.type))].join(', ')}.`);
  if (forks.length) problems.push(`${repo} has forks: ${forks.map((f) => f.full_name).join(', ')}.`);
  return problems;
}

/**
 * Why the target can't take the push right now: it must exist, be empty, and on GitHub be private. With a
 * --replace-github-boilerplate sha it may instead hold just GitHub's initial commit, and replaced is what the push replaces.
 */
async function remoteProblems(url, token, auth, replace) {
  const gh = githubRepo(url);
  if (gh) {
    const problems = await githubProblems(gh, token);
    if (problems.length) return { problems };
  }
  const ls = spawnSync('git', ['ls-remote', url], { encoding: 'utf8', env: { ...process.env, ...CLEAN, ...auth } });
  if (ls.status !== 0) return { problems: [`can't read ${url}. Create it as a private repository first.`] };
  if (!ls.stdout.trim()) return { problems: [] };
  const replaced = boilerplateProblems(url, replace, auth);
  const hint = replaced.problems.length ? '' : ` If that is GitHub's initial commit and nothing else, rerun with --replace-github-boilerplate ${replaced.commit.sha}.`;
  const problems = !replace
    ? [`${url} already has refs. The first import only goes into a new, empty repository, or one holding just GitHub's initial commit; after it, oss:sync moves main.${hint}`, ...replaced.problems]
    : replaced.problems.length
      ? replaced.problems
      : gh
        ? await githubBoilerplateProblems(gh, token, replace)
        : [];
  if (replaced.commit) console.log(`oss:first-import: ${describeBoilerplate(url, replaced.commit, !problems.length).join('\n')}`);
  return { problems, replaced: problems.length ? null : replaced };
}

let pushed = false;

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const rev = args.find((a, i) => !a.startsWith('--') && !['--out', '--push', '--replace-github-boilerplate'].includes(args[i - 1]));
  if (!rev) throw new Refusal(['usage: pnpm oss:first-import <sha> [--push <git url> [--replace-github-boilerplate <sha>]] [--out <dir>] [--verify]']);
  const push = opt('--push');
  const replace = opt('--replace-github-boilerplate');
  if (args.includes('--replace-github-boilerplate') && (!push || !/^[0-9a-f]{40}$/.test(replace ?? ''))) {
    throw new Refusal(['--replace-github-boilerplate goes with --push, and takes the full 40-character sha of the commit GitHub made.']);
  }
  const top = git(['rev-parse', '--show-toplevel'], { cwd: ROOT });
  const sha = git(['rev-parse', '--verify', `${rev}^{commit}`], { cwd: top });
  const short = sha.slice(0, 12);
  const out = resolve(opt('--out') ?? join(ROOT, 'out', 'oss-first-import', short));
  const token = process.env.KEPLER_SYNC_TOKEN || process.env.GH_TOKEN || '';
  const auth = token ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` } : {};

  if (push) {
    const problems = targetProblems(push, top);
    if (spawnSync('git', ['merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main'], { cwd: top }).status !== 0) {
      problems.push(`${short} isn't on origin/main. Import only a merged commit, after git fetch origin main.`);
    }
    if (githubRepo(push) && !token) problems.push('a GitHub push needs KEPLER_SYNC_TOKEN or GH_TOKEN.');
    if (problems.length) throw new Refusal(problems);
    const remote = await remoteProblems(push, token, auth, replace);
    if (remote.problems.length) throw new Refusal(remote.problems);
  }

  rmSync(out, { recursive: true, force: true });
  const exported = join(out, 'export');
  const tree = join(exported, 'tree');
  const exp = spawnSync(process.execPath, [join(ROOT, 'scripts', 'ossExport.mjs'), sha, '--out', exported, ...(push ? ['--public', push] : [])], { stdio: 'inherit' });
  if (exp.status !== 0) throw new Refusal(['the export failed (see above).']);
  const manifest = JSON.parse(readFileSync(join(exported, 'manifest.json'), 'utf8'));
  if (manifest.privateSha !== sha) throw new Refusal([`the export's manifest is for ${manifest.privateSha}, not ${sha}.`]);

  const repo = join(out, 'kepler.git');
  git(['init', '-q', '--bare', '--template=', '-b', 'main', repo]);
  const env = { GIT_DIR: repo, GIT_WORK_TREE: tree, GIT_INDEX_FILE: join(out, 'index') };
  git(['add', '-A', '-f', '.'], { cwd: tree, env });
  const root = git(['write-tree'], { cwd: tree, env });
  const commit = git(['commit-tree', root, '-m', `Import kepler from ${short}`], { cwd: tree, env: { ...env, ...exportCommitEnv() } });
  git(['--git-dir', repo, 'update-ref', 'refs/heads/main', commit]);
  rmSync(join(out, 'index'));

  const problems = importProblems(repo, manifest);
  if (problems.length) throw new Refusal(problems);
  const committed = join(out, 'committed');
  mkdirSync(committed);
  const archive = spawnSync('git', ['--git-dir', repo, 'archive', '--format=tar', 'main'], { maxBuffer: 1 << 30, env: { ...process.env, ...CLEAN } });
  if (archive.status !== 0 || spawnSync('tar', ['-x'], { cwd: committed, input: archive.stdout }).status !== 0) throw new Refusal(["couldn't unpack the import commit to check it."]);
  const gate = spawnSync(process.execPath, [join(ROOT, 'scripts', 'leakcheck.mjs'), '--dir', committed], { stdio: 'inherit' });
  if (gate.status !== 0) {
    rmSync(committed, { recursive: true, force: true });
    throw new Refusal(['the leak gate failed on the files as committed.']);
  }
  if (args.includes('--verify')) {
    for (const step of [['install', '--frozen-lockfile'], ['typecheck'], ['test'], ['build']]) {
      console.log(`oss:first-import: pnpm ${step.join(' ')} in the files as committed`);
      if (spawnSync('pnpm', step, { cwd: committed, stdio: 'inherit' }).status !== 0) {
        rmSync(committed, { recursive: true, force: true });
        throw new Refusal([`the files as committed don't pass pnpm ${step.join(' ')} on their own.`]);
      }
    }
  }
  rmSync(committed, { recursive: true, force: true });
  const workflows = manifest.files.map((f) => f.path).filter((p) => p.startsWith('.github/workflows/')).sort();
  console.log(`oss:first-import: commit ${commit}, tree ${root}, no parent, authored and committed as ${EXPORT_IDENT.GIT_AUTHOR_NAME} <${EXPORT_IDENT.GIT_AUTHOR_EMAIL}>, ${manifest.files.length} files.`);
  console.log(`oss:first-import: workflows: ${workflows.join(', ') || 'none'}.`);
  console.log(`oss:first-import: ${repo} holds one commit, ${commit.slice(0, 12)} "Import kepler from ${short}", with the ${manifest.files.length} exported files and nothing else.`);

  if (!push) {
    console.log('oss:first-import: nothing was pushed. Push it with --push <url> (private/first-import.md).');
    return;
  }
  const before = await remoteProblems(push, token, auth, replace);
  if (before.problems.length) throw new Refusal(before.problems);
  const lease = before.replaced ? [`--force-with-lease=refs/heads/main:${replace}`] : [];
  console.log(`oss:first-import: pushing main to ${push}${before.replaced ? `, replacing GitHub's initial commit ${replace} with a force update leased on it` : ''}`);
  pushed = true;
  git(['--git-dir', repo, 'push', '-q', ...lease, push, 'refs/heads/main:refs/heads/main'], { env: auth });

  const after = git(['ls-remote', '--refs', push], { env: auth });
  if (after !== `${commit}\trefs/heads/main`) throw new Refusal([`after the push, ${push} has refs other than the import's main. Check it before doing anything else.`]);
  const local = githubRepo(push) ? null : localPath(push);
  const landed = local ? importProblems(git(['rev-parse', '--absolute-git-dir'], { cwd: local }), manifest, before.replaced?.objects) : [];
  if (landed.length) throw new Refusal(landed.map((p) => `after the push, ${push}: ${p}`));
  console.log(`oss:first-import: ${push} has exactly one commit, ${commit.slice(0, 12)} on main. Next: private/first-import.md, step 5.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(real(process.argv[1])).href) {
  privateOnly(ROOT, 'oss:first-import');
  try {
    await main();
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    console.error(`oss:first-import: refused${pushed ? '' : ', and nothing was pushed'}:\n${e.problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exitCode = 1;
  }
}
