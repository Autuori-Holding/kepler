#!/usr/bin/env node
// pnpm oss:import <N> [--dry-run] [--base <ref>]: brings an approved firecrawl/yoji pull request into this repo as a
// patch (private/README.md, Open source). Public pull requests are never merged there, so the public main only moves
// through syncs. It runs the leak gate in reverse and refuses the pull request when
//   1. it touches a path the export doesn't publish, or a file whose private copy differs from the public copy the pull
//      request started from (a patch to it would overwrite private changes; a maintainer ports those by hand),
//   2. leakcheck --dir finds a secret or a denylisted identifier in a file it adds or changes (file, line and rule only),
//   3. a commit has no DCO sign-off by its author.
// Then it applies the change under kepler/ on a branch from origin/main as one commit, authored by the pull request's
// first author with every other author as a co-author and every sign-off kept, pushes kepler-import-<N> and opens
// "Import firecrawl/yoji#N" here. --dry-run stops after the commit, prints it and throws it away.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateOnly, published } from './ossPaths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
privateOnly(ROOT, 'oss:import');
const REPO = process.env.KEPLER_PUBLIC_REPO ?? 'firecrawl/yoji';
const REMOTE = process.env.KEPLER_PUBLIC_REMOTE ?? `https://github.com/${REPO}.git`;
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const n = args.find((a, i) => /^\d+$/.test(a) && args[i - 1] !== '--base');
if (!n) {
  console.error('oss:import: usage: pnpm oss:import <pull request number> [--dry-run] [--base <ref>]');
  process.exit(1);
}
const dry = args.includes('--dry-run');

const git = (a, input) => execFileSync('git', a, { input, encoding: 'utf8', maxBuffer: 1 << 28 });
const top = git(['-C', ROOT, 'rev-parse', '--show-toplevel']).trim();
const work = mkdtempSync(join(tmpdir(), `kepler-import-${n}-`));
const pub = join(work, 'public.git');
const wt = join(work, 'tree');
const P = (...a) => git(['--git-dir', pub, ...a]);
const ref = (r) => spawnSync('git', ['rev-parse', '-q', '--verify', r], { cwd: top, encoding: 'utf8' }).stdout.trim();
const pubRef = (r) => spawnSync('git', ['--git-dir', pub, 'rev-parse', '-q', '--verify', r], { encoding: 'utf8' }).stdout.trim();
let added = false;
class Refusal extends Error {}

try {
  main();
} catch (e) {
  if (!(e instanceof Refusal)) throw e;
  console.error(`oss:import: ${e.message}`);
  process.exitCode = 1;
} finally {
  if (added) spawnSync('git', ['-C', top, 'worktree', 'remove', '--force', wt]);
  rmSync(work, { recursive: true, force: true });
}

function main() {
  git(['init', '-q', '--bare', pub]);
  const fetched = spawnSync('git', ['--git-dir', pub, 'fetch', '-q', '--no-tags', REMOTE, `+refs/pull/${n}/head:refs/heads/pr`, '+refs/heads/main:refs/heads/main'], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (fetched.status !== 0) fail(`couldn't fetch ${REPO}#${n} and its main.`);
  const head = pubRef('pr');
  const from = P('merge-base', 'main', 'pr').trim();
  if (!opt('--base')) git(['-C', top, 'fetch', '-q', 'origin', 'main']);
  const base = ref(`${opt('--base') ?? 'origin/main'}^{commit}`);
  if (!base) fail(`no commit ${opt('--base')} here.`);

  // 3. Every commit is signed off by its author (CONTRIBUTING.md, DCO).
  const commits = P('log', '--reverse', '--no-merges', '--format=%H%x00%an%x00%ae%x00%B%x01', `${from}..${head}`)
    .split('\x01').map((c) => c.trim()).filter(Boolean)
    .map((c) => { const [sha, name, email, body] = c.split('\0'); return { sha, name, email, body }; });
  if (!commits.length) fail(`${REPO}#${n} has no commits beyond its main.`);
  const signoffs = (body) => [...body.matchAll(/^Signed-off-by:\s*(.+?)\s*<([^>]+)>\s*$/gim)].map((m) => ({ line: m[0].trim(), email: m[2].toLowerCase() }));
  const unsigned = commits.filter((c) => !signoffs(c.body).some((s) => s.email === c.email.toLowerCase()));
  if (unsigned.length) fail(`commit${unsigned.length === 1 ? '' : 's'} ${unsigned.map((c) => c.sha.slice(0, 12)).join(', ')} ${unsigned.length === 1 ? 'has' : 'have'} no DCO sign-off by ${unsigned.length === 1 ? 'its' : 'their'} author. Ask the contributor to run git rebase --signoff main and push.`);

  // 1. Touched files: none the export leaves out, and none whose private copy differs from the public one it started from.
  const changes = P('diff', '--name-status', '-z', '--no-renames', from, head).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < changes.length; i += 2) files.push({ status: changes[i], path: changes[i + 1] });
  const refused = files.flatMap(({ path }) => {
    if (!published(path)) return [`  ${path}  isn't published by the export (scripts/ossPaths.mjs), so it can't come in from ${REPO}`];
    return pubRef(`${from}:${path}`) === ref(`${base}:kepler/${path}`) ? [] : [`  ${path}  differs between ${REPO} and the private tree; port it by hand`];
  });
  if (refused.length) fail(`${REPO}#${n} touches files it can't import:\n${refused.join('\n')}`);

  // 2. The leak gate over every file the pull request adds or changes, as it would be published.
  const gate = join(work, 'gate');
  mkdirSync(gate);
  for (const { status, path } of files) {
    if (status === 'D') continue;
    mkdirSync(join(gate, dirname(path)), { recursive: true });
    writeFileSync(join(gate, path), execFileSync('git', ['--git-dir', pub, 'cat-file', 'blob', `${head}:${path}`], { maxBuffer: 1 << 28 }));
  }
  const leak = spawnSync(process.execPath, [join(ROOT, 'scripts', 'leakcheck.mjs'), '--dir', gate], { stdio: 'inherit' });
  if (leak.status !== 0) fail(`the leak gate failed on ${REPO}#${n}, so nothing was imported. Ask the contributor to change the lines above.`);

  // Apply under kepler/ as one commit with the contributor as author.
  git(['-C', top, 'worktree', 'add', '-q', '--detach', wt, base]);
  added = true;
  git(['-C', wt, 'apply', '--index', '--binary', '--directory=kepler'], P('diff', '--binary', '--no-renames', from, head));
  const author = commits[0];
  const coauthors = [...new Map(commits.filter((c) => c.email.toLowerCase() !== author.email.toLowerCase()).map((c) => [c.email.toLowerCase(), `Co-authored-by: ${c.name} <${c.email}>`])).values()];
  const signed = [...new Set(commits.flatMap((c) => signoffs(c.body).map((s) => s.line)))];
  const title = `Import ${REPO}#${n}`;
  const message = [title, '', `From ${REPO}#${n} at ${head.slice(0, 12)}:`, '', ...commits.map((c) => `- ${c.body.split('\n')[0]}`), '', ...coauthors, ...signed, ''].join('\n');
  git(['-C', wt, 'commit', '-q', '--no-verify', `--author=${author.name} <${author.email}>`, '-F', '-'], message);
  console.log(git(['-C', wt, 'show', '--stat', '--format=fuller', 'HEAD']));
  if (dry) return console.log('oss:import: dry run, so nothing was pushed.');

  const branch = `kepler-import-${n}`;
  git(['-C', wt, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
  const body = [
    `Imports [${REPO}#${n}](https://github.com/${REPO}/pull/${n}) at ${head.slice(0, 12)} under kepler/, authored by its contributor (DCO sign-offs kept).`,
    '',
    `oss:import checked that it touches no left-out path and no file whose private copy differs from the public one, that the leak gate passes on every file it adds or changes, and that every commit is signed off. Once this merges, the next sync carries it to ${REPO}; close the public pull request with a link to that sync.`,
  ].join('\n');
  const pr = spawnSync('gh', ['pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', body], { cwd: top, stdio: 'inherit' });
  if (pr.status !== 0) fail(`pushed ${branch}, but gh couldn't open the pull request; open "${title}" from it by hand.`);
}


function fail(message) {
  throw new Refusal(message);
}
