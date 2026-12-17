#!/usr/bin/env node
// pnpm oss:history [owner/name] [--remote <git url>]: checks what firecrawl/yoji (or the repository named) shows beyond
// its current files, which is everything a visitor can read once it is public (private/first-import.md, step 6). It
// reads only. It fails when:
//
//   - any commit any ref reaches (branches, tags and refs/pull/*) is authored or committed by anyone but kepler export
//     <export@kepler.invalid>, the sync App (kepler-sync[bot]), GitHub's own web-flow, or an identity listed in
//     private/leakcheck/history.json (the maintainer, Dependabot);
//   - a commit is dated in a zone other than UTC. A merge GitHub wrote and signed on the web takes the zone of whoever
//     merged it, so for one of those the zone is only a note;
//   - the denylist (private/leakcheck/denylist.json, as it is today) flags a commit's identities or message, or a file in
//     any commit's tree, read with git ls-tree and cat-file and never checked out; each distinct tree is read once. A
//     listed identity's own name and email are allowed, so the denylist skips them, and accepts a listed email where a
//     message names it (a Signed-off-by line), but always reads the rest of the message and the tree;
//   - the denylist flags the title, body, or any comment or review of a pull request or issue, read with gh api.
//
// private/leakcheck/history.json lists them as { "identities": [{ "names": [...], "emails": [...] }] }: a commit
// identity is listed when its name and its email are both on one entry.
//
// The email rule also allows GitHub's noreply addresses here, which stand in for an account's own email. It
// mirrors the repository into a temp dir, so it needs read access (KEPLER_SYNC_TOKEN, GH_TOKEN or git's own credentials),
// and gh signed in for the pages. Output names the commit, file, pull request and rule, never the matched text.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { binaryKind, binaryText } from './binaryText.mjs';
import { countHits } from './leakText.mjs';
import { CLEAN, EXPORT_IDENT, privateOnly } from './ossPaths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The identities a public commit may carry besides the listed ones: the export, the sync App, and GitHub's web-flow. */
export const IDENTITIES = [
  { name: EXPORT_IDENT.GIT_AUTHOR_NAME, email: /^export@kepler\.invalid$/ },
  { name: 'kepler-sync[bot]', email: /^\d+\+kepler-sync\[bot\]@users\.noreply\.github\.com$/ },
  { name: 'GitHub', email: /^noreply@github\.com$/ },
];
const WEB_FLOW = IDENTITIES[2];
/** Whether name and email are on one listed identity ({ names, emails }), which may author, commit and merge. */
const isListed = (listed, name, email) => listed.some((m) => m.names.includes(name) && m.emails.some((e) => e.toLowerCase() === email.toLowerCase()));

/**
 * The denylist's rules as the leak gate compiles them, with GitHub's own noreply addresses allowed by the email rule, and
 * exactly the emails given as well.
 */
export function compileRules(denylist, emails = []) {
  const exact = emails.map((e) => `^${e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  return denylist.rules.map((r) => {
    const allow = r.id === 'email' ? [r.allow, '@users\\.noreply\\.github\\.com$', '^noreply@github\\.com$', ...exact].filter(Boolean).join('|') : r.allow;
    return { id: r.id, re: new RegExp(r.pattern, `g${r.flags ?? ''}`), allow: allow ? new RegExp(allow, r.flags ?? '') : null, skip: new Set(r.skipFiles ?? []) };
  });
}

/**
 * The denylist rules that flag a file's bytes (or a page's text, with file null), each with the 1-based lines it flags,
 * 0 for a binary's metadata or a path rule. It reads a file the way the leak gate does (leakcheck.mjs).
 */
export function hitsIn(rules, file, buf, paths = []) {
  const found = new Map();
  const add = (rule, line) => found.set(rule, [...new Set([...(found.get(rule) ?? []), line])]);
  const denied = file && paths.find((p) => (p.pattern ? new RegExp(p.pattern, p.flags ?? '').test(file) : p.path === file));
  if (denied) add(denied.id, 0);
  const match = (text, line) => {
    for (const rule of Object.keys(countHits(rules, file, text))) add(rule, line);
  };
  if (buf.includes(0) || binaryKind(buf)) {
    for (const text of binaryText(buf)) match(text, 0);
    return found;
  }
  buf.toString('utf8').split('\n').forEach((text, i) => match(text, i + 1));
  return found;
}

/**
 * What is wrong with the history of a git repository, every ref included: commits by an identity that isn't allowed or
 * dated outside UTC, commit identities and messages the denylist flags, and the files the denylist flags in each
 * commit's tree. notes lists what is allowed but worth seeing: a web merge dated in the merger's zone.
 */
export function historyProblems(gitDir, denylist, listed = []) {
  const rules = compileRules(denylist);
  const messageRules = compileRules(denylist, listed.flatMap((i) => i.emails));
  const git = (args, opts = {}) => execFileSync('git', ['--git-dir', gitDir, ...args], { maxBuffer: 1 << 30, env: { ...process.env, ...CLEAN }, ...opts });
  const commits = git(['log', '--all', '--date=raw', '--format=%H%x00%T%x00%an%x00%ae%x00%cn%x00%ce%x00%ad%x00%cd%x00%B%x1e'], { encoding: 'utf8' })
    .split('\x1e')
    .map((c) => c.replace(/^\n/, ''))
    .filter(Boolean)
    .map((c) => {
      const [sha, tree, an, ae, cn, ce, ad, cd, message] = c.split('\0');
      return { full: sha, sha: sha.slice(0, 12), tree, an, ae, cn, ce, ad, cd, message };
    });
  // The commits with a signature: GitHub signs every commit it writes for a web merge.
  const signed = new Set();
  const raw = commits.length ? git(['cat-file', '--batch'], { input: `${commits.map((c) => c.full).join('\n')}\n` }) : Buffer.alloc(0);
  for (let at = 0; at < raw.length; ) {
    const eol = raw.indexOf(10, at);
    const [sha, , size] = raw.subarray(at, eol).toString('utf8').split(' ');
    if (/^gpgsig /m.test(raw.subarray(eol + 1, eol + 1 + Number(size)).toString('utf8').split('\n\n')[0])) signed.add(sha);
    at = eol + 1 + Number(size) + 1;
  }

  const identity = [];
  const metadata = [];
  const notes = [];
  for (const c of commits) {
    const allowed = (name, email) => isListed(listed, name, email) || IDENTITIES.some((i) => i.name === name && i.email.test(email));
    const wrong = [...(allowed(c.an, c.ae) ? [] : ['author']), ...(allowed(c.cn, c.ce) ? [] : ['committer'])];
    if (wrong.length) identity.push(`${c.sha}  its ${wrong.join(' and ')} ${wrong.length > 1 ? "aren't" : "isn't"} kepler export, kepler-sync[bot], GitHub or a listed identity`);
    const zones = [...new Set([c.ad, c.cd].map((d) => d.split(' ')[1]))].filter((z) => z !== '+0000');
    const webMerge = c.cn === WEB_FLOW.name && WEB_FLOW.email.test(c.ce) && signed.has(c.full);
    if (zones.length) (webMerge ? notes : identity).push(`${c.sha}  dated ${zones.join(' and ')}, not +0000${webMerge ? ', in a merge GitHub made on the web' : ''}`);
    const people = [[c.an, c.ae], [c.cn, c.ce]].filter(([name, email]) => !isListed(listed, name, email)).map(([name, email]) => `${name} <${email}>`);
    const meta = new Set([...hitsIn(rules, null, Buffer.from(people.join('\n'))).keys(), ...hitsIn(messageRules, null, Buffer.from(c.message)).keys()]);
    if (meta.size) metadata.push(`${c.sha}  ${[...meta].join(', ')}`);
  }

  // Each distinct tree's entries, then every distinct blob, read once with one cat-file --batch.
  const trees = new Map();
  for (const c of commits) {
    if (trees.has(c.tree)) continue;
    const entries = git(['ls-tree', '-r', '-z', '--full-tree', c.tree], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        const [mode, type, blob] = meta.split(' ');
        return { mode, type, blob, path };
      });
    trees.set(c.tree, entries);
  }
  const blobs = [...new Set([...trees.values()].flat().filter((e) => e.type === 'blob').map((e) => e.blob))];
  const content = new Map();
  const batch = blobs.length ? git(['cat-file', '--batch'], { input: `${blobs.join('\n')}\n` }) : Buffer.alloc(0);
  for (let at = 0; at < batch.length; ) {
    const eol = batch.indexOf(10, at);
    const [blob, , size] = batch.subarray(at, eol).toString('utf8').split(' ');
    content.set(blob, batch.subarray(eol + 1, eol + 1 + Number(size)));
    at = eol + 1 + Number(size) + 1;
  }

  const seen = new Map();
  const flaggedIn = (tree) =>
    trees.get(tree).flatMap((e) => {
      const key = `${e.blob} ${e.path}`;
      if (!seen.has(key)) seen.set(key, e.type === 'blob' ? hitsIn(rules, e.path, content.get(e.blob), denylist.paths) : new Map([['submodule', [0]]]));
      return seen.get(key).size ? [{ path: e.path, hits: seen.get(key) }] : [];
    });
  const byTree = new Map([...trees.keys()].map((t) => [t, flaggedIn(t)]));
  const files = commits
    .filter((c) => byTree.get(c.tree).length)
    .map((c) => {
      const flagged = byTree.get(c.tree);
      const perRule = new Map();
      for (const f of flagged) for (const rule of f.hits.keys()) perRule.set(rule, (perRule.get(rule) ?? 0) + 1);
      const ruleList = [...perRule].sort((a, b) => b[1] - a[1]).map(([rule, n]) => `${rule} (${n})`).join(', ');
      const where = flagged.slice(0, 3).map((f) => {
        const lines = [...f.hits.values()][0].filter(Boolean);
        return lines.length ? `${f.path}:${lines.slice(0, 5).join(',')}` : f.path;
      });
      return `${c.sha}  ${flagged.length} file${flagged.length === 1 ? '' : 's'}: ${ruleList}; for example ${where.join(', ')}`;
    });
  return { commits: commits.length, trees: trees.size, blobs: blobs.length, identity, metadata, files, notes };
}

/** The page texts the denylist flags; each item is { where, text }, and where names the page and part. */
export function pageProblems(items, denylist) {
  const rules = compileRules(denylist);
  return items.flatMap(({ where, text }) => {
    const hits = hitsIn(rules, null, Buffer.from(text ?? ''));
    return hits.size ? [`${where}  ${[...hits].map(([rule, lines]) => `${rule} (line ${lines.join(',')})`).join(', ')}`] : [];
  });
}

/** Every title, body, comment and review on the repository's pull requests and issues, read with gh api (GET only). */
function pages(repo, gh) {
  const api = (path, jq) => {
    const r = spawnSync(gh, ['api', '--paginate', path, '--jq', jq], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`gh api ${path} failed: ${String(r.stderr ?? r.error).trim()}`);
    return r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const items = [];
  for (const i of api(`repos/${repo}/issues?state=all&per_page=100`, '.[] | {number, title, body, pr: (.pull_request != null)}')) {
    const name = `${i.pr ? 'pull request' : 'issue'} #${i.number}`;
    items.push({ where: `${name} title`, text: i.title }, { where: `${name} body`, text: i.body });
    for (const c of api(`repos/${repo}/issues/${i.number}/comments?per_page=100`, '.[] | {id, body}')) items.push({ where: `${name} comment ${c.id}`, text: c.body });
    if (!i.pr) continue;
    for (const c of api(`repos/${repo}/pulls/${i.number}/comments?per_page=100`, '.[] | {id, body}')) items.push({ where: `${name} review comment ${c.id}`, text: c.body });
    for (const c of api(`repos/${repo}/pulls/${i.number}/reviews?per_page=100`, '.[] | {id, body}')) items.push({ where: `${name} review ${c.id}`, text: c.body });
  }
  return items;
}

function main() {
  const args = process.argv.slice(2);
  const remoteAt = args.indexOf('--remote');
  const repo = args.find((a, i) => !a.startsWith('--') && (remoteAt < 0 || i !== remoteAt + 1)) ?? 'firecrawl/yoji';
  const remote = remoteAt < 0 ? `https://github.com/${repo}.git` : args[remoteAt + 1];
  const denylist = JSON.parse(readFileSync(join(ROOT, 'private', 'leakcheck', 'denylist.json'), 'utf8'));
  const allowList = join(ROOT, 'private', 'leakcheck', 'history.json');
  const listed = existsSync(allowList) ? JSON.parse(readFileSync(allowList, 'utf8')).identities : [];
  const token = process.env.KEPLER_SYNC_TOKEN || process.env.GH_TOKEN || '';
  const auth = token ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` } : {};

  const dir = mkdtempSync(join(tmpdir(), 'kepler-history-'));
  try {
    const mirror = join(dir, 'mirror.git');
    const clone = spawnSync('git', ['clone', '-q', '--mirror', remote, mirror], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...auth } });
    if (clone.status !== 0) {
      console.error(`oss:history: can't read ${remote}: ${clone.stderr.trim()}`);
      return 2;
    }
    const refs = execFileSync('git', ['--git-dir', mirror, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const history = historyProblems(mirror, denylist, listed);
    let items;
    try {
      items = pages(repo, process.env.KEPLER_GH || 'gh');
    } catch (e) {
      console.error(`oss:history: ${e.message}`);
      return 2;
    }
    const pulls = pageProblems(items, denylist);
    const count = (prefix) => refs.filter((r) => r.startsWith(prefix)).length;
    console.log(`oss:history: ${repo}: ${refs.length} refs (${count('refs/heads/')} branches, ${count('refs/tags/')} tags, ${count('refs/pull/')} pull request refs), ${history.commits} commits, ${history.trees} distinct trees, ${history.blobs} distinct files, ${items.length} page texts.`);
    const report = (title, lines) => {
      if (!lines.length) return;
      console.error(`oss:history: ${title} (${lines.length}):`);
      for (const l of lines) console.error(`  ${l}`);
    };
    if (history.notes.length) {
      console.log(`oss:history: notes, which don't fail it (${history.notes.length}):`);
      for (const n of history.notes) console.log(`  ${n}`);
    }
    report('commits by another identity, or dated outside UTC', history.identity);
    report('commit identities and messages the denylist flags', history.metadata);
    report('commit trees with files the denylist flags', history.files);
    report('pull request and issue pages the denylist flags', pulls);
    if (history.identity.length + history.metadata.length + history.files.length + pulls.length) return 1;
    console.log('oss:history: every commit, tree and page passes.');
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  privateOnly(ROOT, 'oss:history');
  process.exitCode = main();
}
