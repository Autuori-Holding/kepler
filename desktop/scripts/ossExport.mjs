#!/usr/bin/env node
// pnpm oss:export <sha>: the scrubbed copy of kepler/ that firecrawl/yoji publishes (private/README.md, Open source).
//
// It takes the files tracked under kepler/ at that private commit that ossPaths.mjs publishes (PUBLISHED, minus what
// EXCLUDED leaves out, such as the phone app, the private overlay and the phone half of Kepler Post). It fails when a file
// is neither published nor left out, so nothing new ships by default, and it fails if that would ever include mobile/ or if the docs
// stop saying the phone app is left out (macOnlyProblems). Nothing is rewritten: the public defaults already live in
// the tree (src/shared/noOverlay.ts and each overlay's fallback), so a published file is byte for byte the private one.
// It fails when an exported file imports a path the export leaves out, or when the leak gate finds anything with no
// baseline (gitleaks plus the denylist). It writes, under --out (default out/oss/<short sha>):
//
//   tree/          the export
//   manifest.json  the private commit and every exported file with its blob id
//   public.diff    the change from firecrawl/yoji's main to the export, or from an empty tree while that repo
//                  doesn't exist or can't be read; repo/ holds both as commits for the sync to push
//
// --verify then installs the export on its own and runs its typecheck, tests and build. --public <git url> reads
// another public repo (KEPLER_PUBLIC_REMOTE does the same).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLEAN, REQUIRED, excluded, exportCommitEnv, macOnlyProblems, privateOnly, published, unlisted, unlistedProblem } from './ossPaths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
privateOnly(ROOT, 'oss:export');
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const rev = args.find((a, i) => !a.startsWith('--') && !['--out', '--public'].includes(args[i - 1]));
if (!rev) fail('usage: pnpm oss:export <sha> [--out <dir>] [--public <git url>] [--verify]');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
const top = git(ROOT, 'rev-parse', '--show-toplevel');
const prefix = git(ROOT, 'rev-parse', '--show-prefix');
const sha = git(top, 'rev-parse', '--verify', `${rev}^{commit}`);
const short = sha.slice(0, 12);
const out = resolve(opt('--out') ?? join(ROOT, 'out', 'oss', short));
const tree = join(out, 'tree');
const remote = opt('--public') ?? process.env.KEPLER_PUBLIC_REMOTE ?? 'https://github.com/firecrawl/yoji.git';

rmSync(out, { recursive: true, force: true });
mkdirSync(tree, { recursive: true });

// The tracked files under kepler/ at the commit, with their modes and blob ids, and the ones the export publishes.
const tracked = git(top, 'ls-tree', '-r', '-z', '--full-tree', sha, '--', prefix)
  .split('\0')
  .filter(Boolean)
  .map((line) => {
    const [meta, path] = line.split('\t');
    const [mode, type, blob] = meta.split(' ');
    return { mode, type, blob, path: path.slice(prefix.length) };
  });
// A symlink publishes the path it points at and a submodule another repository, and neither is a file the gate reads.
const links = tracked.filter((e) => !excluded(e.path) && (e.mode === '120000' || e.mode === '160000'));
if (links.length) fail(`the export would publish ${links.map((e) => `${e.path} (${e.mode === '120000' ? 'a symlink' : 'a submodule'})`).join(', ')}. Commit the file itself instead.`);
const unknown = unlisted(tracked.map((e) => e.path));
if (unknown.length) fail(unlistedProblem(unknown));
const entries = tracked.filter((e) => published(e.path));
const missing = REQUIRED.filter((p) => !entries.some((e) => e.path === p));
if (missing.length) fail(`the export is missing ${missing.join(', ')}, which firecrawl/yoji needs to check pull requests.`);

const archive = spawnSync('git', ['archive', '--format=tar', sha, '--', ...entries.map((e) => prefix + e.path)], { cwd: top, maxBuffer: 1 << 30 });
if (archive.status !== 0) fail(`git archive failed: ${archive.stderr}`);
const untar = spawnSync('tar', ['-x', `--strip-components=${prefix.split('/').filter(Boolean).length}`], { cwd: tree, input: archive.stdout });
if (untar.status !== 0) fail(`tar failed: ${untar.stderr}`);
console.log(`oss:export: ${entries.length} files from ${short}`);

const macOnly = macOnlyProblems(entries.map((x) => x.path), (path) => readFileSync(join(tree, path), 'utf8'));
if (macOnly.length) fail(`the open-source release is the Mac app and Convex only:\n${macOnly.map((m) => `  ${m}`).join('\n')}`);

// An exported file may not import a path the export leaves out. @private/* is fine: every build falls back to an empty
// module when private/ is missing, and so is an import.meta.glob, which finds nothing.
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SPEC = /\b(?:from|import|require)\s*\(?\s*['"]([^'"\n]+)['"]/g;
const bad = [];
for (const e of entries.filter((x) => CODE.test(x.path))) {
  readFileSync(join(tree, e.path), 'utf8').split('\n').forEach((text, i) => {
    for (const m of text.matchAll(SPEC)) {
      if (!m[1].startsWith('.')) continue;
      const target = normalize(join(dirname(e.path), m[1])).split('\\').join('/');
      if (target.startsWith('..') || excluded(target) || excluded(`${target}/`)) bad.push(`  ${e.path}:${i + 1} imports ${target}`);
    }
  });
}
if (bad.length) fail(`an exported file imports a path the export leaves out:\n${bad.join('\n')}`);

// The leak gate in strict mode, over exactly the exported tree.
const gate = spawnSync(process.execPath, [join(ROOT, 'scripts', 'leakcheck.mjs'), '--dir', tree], { stdio: 'inherit' });
if (gate.status !== 0) fail('the leak gate failed, so there is no manifest or diff to sync.');

writeFileSync(join(out, 'manifest.json'), `${JSON.stringify({ privateSha: sha, path: prefix.replace(/\/$/, ''), files: entries.map(({ path, blob, mode }) => ({ path, blob, mode })) }, null, 2)}\n`);

// The export as one commit on top of the public main (or an empty root), so the diff is what a sync would change.
const repo = join(out, 'repo');
git(out, 'init', '-q', '--bare', repo);
const base = fetchMain(repo);
const env = { ...process.env, ...CLEAN, GIT_DIR: repo, GIT_WORK_TREE: tree, GIT_INDEX_FILE: join(repo, 'export-index') };
execFileSync('git', ['add', '-A', '-f', '.'], { cwd: tree, env });
const exportTree = execFileSync('git', ['write-tree'], { cwd: tree, env, encoding: 'utf8' }).trim();
const commit = execFileSync('git', ['commit-tree', exportTree, ...(base ? ['-p', base] : []), '-m', `Export kepler from ${short}`], { cwd: tree, env: { ...env, ...exportCommitEnv() }, encoding: 'utf8' }).trim();
git(out, '--git-dir', repo, 'update-ref', 'refs/heads/export', commit);
const from = base ?? git(out, '--git-dir', repo, 'hash-object', '-t', 'tree', '-w', '/dev/null');
const diff = execFileSync('git', ['--git-dir', repo, 'diff', '--binary', from, commit], { encoding: 'utf8', maxBuffer: 1 << 30 });
writeFileSync(join(out, 'public.diff'), diff);
const stat = git(out, '--git-dir', repo, 'diff', '--shortstat', from, commit);
console.log(`oss:export: ${base ? `against ${remote} main` : 'against an empty tree'}: ${stat || 'no changes'}`);
console.log(`oss:export: wrote ${relative(process.cwd(), out) || '.'}`);

if (args.includes('--verify')) {
  const run = (cmd, ...a) => {
    console.log(`oss:export: ${cmd} ${a.join(' ')}`);
    if (spawnSync(cmd, a, { cwd: tree, stdio: 'inherit' }).status !== 0) fail(`the export doesn't pass ${cmd} ${a.join(' ')} on its own.`);
  };
  run('pnpm', 'install', '--frozen-lockfile');
  run('pnpm', 'typecheck');
  run('pnpm', 'test');
  run('pnpm', 'build');
}

/** The public repo's main fetched into the export repo, or null when it doesn't exist yet or can't be read. */
function fetchMain(dir) {
  const r = spawnSync('git', ['--git-dir', dir, 'fetch', '-q', '--depth', '1', remote, '+refs/heads/main:refs/heads/main'], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) return null;
  return git(out, '--git-dir', dir, 'rev-parse', 'refs/heads/main');
}

function fail(message) {
  console.error(`oss:export: ${message}`);
  process.exit(1);
}
