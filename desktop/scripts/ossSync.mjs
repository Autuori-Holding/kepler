#!/usr/bin/env node
// pnpm oss:sync <sha> [--dry-run]: one sync from this repo to firecrawl/yoji (private/README.md, Open source). It runs
// pnpm oss:export at that commit, which fails on a leak with the file, line and rule. It then checks the export again with
// the denylist of the private commit the last sync came from, and fails when that commit's EXCLUDED left out a path this
// one publishes (ossSyncGate.mjs), so a commit can't loosen the gate that checks it. Then it pushes the export as
// sync/<short sha> on top of firecrawl/yoji's main and opens one pull request, "Sync from <short sha>". Its body lists
// the private changes to published files it carries since the last sync, with tracker and pull request refs removed and
// any title the leak gate flags left out (ossSyncTitles.mjs). A maintainer approves it, and it squash-merges.
//
// The sync also decides the version that merge releases (releaseVersion.mjs): the latest v* tag on firecrawl/yoji with
// its patch raised by one, or this repo's package.json version when that is higher. It writes that version into the
// export's package.json, the one line the sync changes in a published file, and says it in the pull request's first
// line. Merging it then tags the release (pnpm release:tag, docs/releasing.md); a sync whose only change would be that
// version opens nothing.
//
// It never writes .github/workflows, which the sync App has no permission for (ossWorkflows.mjs). The sync branch keeps
// public main's workflow files as they are, the pull request lists each one it held back, and the full patch goes to
// KEPLER_SYNC_HELD_BACK when that names a file, for a maintainer to land by hand.
//
// It labels the pull request `no release` (ossSyncPull.mjs) unless KEPLER_SYNC_NO_RELEASE is false, which the maintainer
// sets when releasing is turned on, so until then a merged sync never releases. It also labels it when an open sync pull
// request already has the label, so a maintainer's no release choice carries over to the sync that supersedes it. A no
// release sync keeps public main's version in package.json (syncVersion), so main never names a version with no release.
//
// It pushes and opens the pull request with KEPLER_SYNC_TOKEN, a GitHub App installation token that can write only to
// firecrawl/yoji. --dry-run, or no token, does everything up to the push and prints the pull request instead.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportCommitEnv, privateOnly } from './ossPaths.mjs';
import { labelledSyncOpen, noReleaseOn, openSyncPull } from './ossSyncPull.mjs';
import { denylistAt, droppedExclusions } from './ossSyncGate.mjs';
import { flaggedTitles, leakGate, syncedFrom, syncTitles } from './ossSyncTitles.mjs';
import { heldBackLines, withBaseWorkflows, workflowChanges } from './ossWorkflows.mjs';
import { compareVersions, nextVersion, parseVersion, syncVersion, versionOf, withVersion } from './releaseVersion.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
privateOnly(ROOT, 'oss:sync');
const REPO = process.env.KEPLER_PUBLIC_REPO ?? 'firecrawl/yoji';
const REMOTE = process.env.KEPLER_PUBLIC_REMOTE ?? `https://github.com/${REPO}.git`;
const args = process.argv.slice(2);
const rev = args.find((a) => !a.startsWith('--')) ?? 'HEAD';
const token = process.env.KEPLER_SYNC_TOKEN ?? '';
const dry = args.includes('--dry-run') || !token;
let noRelease = noReleaseOn(process.env.KEPLER_SYNC_NO_RELEASE);
if (!token) console.log('oss:sync: KEPLER_SYNC_TOKEN is not set, so this is a dry run.');

const git = (cwd, a, env = process.env) => execFileSync('git', a, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
// The token reaches git as a header, never in a URL, so no log or error message can show it.
const auth = token
  ? { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` }
  : process.env;

const top = git(ROOT, ['rev-parse', '--show-toplevel']);
const sha = git(top, ['rev-parse', '--verify', `${rev}^{commit}`]);
const short = sha.slice(0, 12);
const out = mkdtempSync(join(tmpdir(), 'kepler-sync-'));

class Refusal extends Error {}

try {
  await sync();
} catch (e) {
  if (!(e instanceof Refusal)) throw e;
  console.error(`oss:sync: ${e.message}`);
  process.exitCode = 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}

async function sync() {
  const exp = spawnSync(process.execPath, [join(ROOT, 'scripts', 'ossExport.mjs'), sha, '--out', out, '--public', REMOTE], { stdio: 'inherit', env: auth });
  if (exp.status !== 0) fail('the export failed, so nothing was pushed.');
  const repo = join(out, 'repo');
  const base = spawnSync('git', ['--git-dir', repo, 'rev-parse', '--verify', '-q', 'refs/heads/main'], { encoding: 'utf8' }).stdout.trim();
  if (!base && !dry) fail(`${REPO} has no main to sync onto. Make the first import with pnpm oss:first-import (private/first-import.md).`);

  const held = base ? workflowChanges(repo, 'main', 'export') : [];
  if (held.length) {
    if (process.env.KEPLER_SYNC_HELD_BACK) writeFileSync(process.env.KEPLER_SYNC_HELD_BACK, git(top, ['--git-dir', repo, 'diff', '--binary', '--no-renames', 'main', 'export', '--', '.github/workflows/']) + '\n');
    commitExport(repo, withBaseWorkflows(repo, 'main', 'export', join(repo, 'workflow-index')));
    console.log(`oss:sync: held back ${held.length} workflow change${held.length === 1 ? '' : 's'}: ${held.map((c) => `${c.path} (${c.status})`).join(', ')}`);
  }

  if (!noRelease && base && token) {
    try {
      noRelease = await labelledSyncOpen({ repo: REPO, token });
    } catch (e) {
      fail(`${e.message}, so nothing was pushed.`);
    }
    if (noRelease) console.log(`oss:sync: an open sync pull request on ${REPO} has the "no release" label, so this one keeps it.`);
  }
  const exported = versionOf(show(repo, 'export:package.json'));
  const tags = releaseTags();
  const mainVersion = base ? publishedVersion(repo) : null;
  const version = syncVersion({ packageVersion: exported, tags, mainVersion, noRelease });
  const next = nextVersion(exported, tags);
  // Only the version would change when the export, at main's version, is main: the patch the sync would add releases
  // nothing new. A version raised in this repo's package.json is a change of its own.
  const unchanged = mainVersion && compareVersions(exported, mainVersion) <= 0 ? treeWithVersion(repo, mainVersion) : git(top, ['--git-dir', repo, 'rev-parse', 'export^{tree}']);
  if (base && unchanged === git(top, ['--git-dir', repo, 'rev-parse', 'main^{tree}'])) {
    console.log(`oss:sync: ${REPO} main already matches ${short}; nothing to sync.`);
    return;
  }
  if (version !== exported) setVersion(repo, version);

  const last = base ? lastSynced(git(top, ['--git-dir', repo, 'log', '-1', '--format=%B', 'main'])) : null;
  const lastDenylist = last ? lastGate(last) : null;
  const title = `Sync from ${short}`;
  const body = describe(last, version, next, held, lastDenylist);
  const branch = `sync/${short}`;
  console.log(`oss:sync: ${dry ? 'would push' : 'pushing'} ${branch} to ${REPO} and open "${title}"${noRelease ? ', labelled "no release"' : ''}:\n\n${body}\n`);
  if (dry) return;

  git(top, ['--git-dir', repo, 'push', '-q', REMOTE, `+refs/heads/export:refs/heads/${branch}`], auth);
  let pr;
  try {
    pr = await openSyncPull({ repo: REPO, token, title, body, branch, noRelease });
  } catch (e) {
    fail(`${e.message}.`);
  }
  console.log(`oss:sync: ${pr.existing ? `${branch} already has ${pr.url}; its branch is up to date` : `opened ${pr.url}`}${pr.labelled ? ', labelled "no release"' : ''}.`);
}

/** A file's text at a revision of the export repo, byte for byte. */
function show(repo, spec) {
  return execFileSync('git', ['--git-dir', repo, 'show', spec], { encoding: 'utf8', maxBuffer: 1 << 26 });
}

/** The v* tags on the public repo. Without read access (a dry run before the first import) there are none. */
function releaseTags() {
  const r = spawnSync('git', ['ls-remote', '--tags', '--refs', REMOTE, 'refs/tags/v*'], { encoding: 'utf8', env: { ...auth, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) {
    console.log(`oss:sync: can't read ${REPO}'s tags, so the version comes from package.json alone.`);
    return [];
  }
  return r.stdout.split('\n').filter(Boolean).map((line) => line.split('\t')[1]);
}

/** The version in the public main's package.json, or null when it has none. */
function publishedVersion(repo) {
  try {
    const version = versionOf(show(repo, 'main:package.json'));
    return parseVersion(version) ? version : null;
  } catch {
    return null;
  }
}

/** The export's tree with package.json's version set to version. */
function treeWithVersion(repo, version) {
  const env = { ...process.env, GIT_INDEX_FILE: join(repo, 'version-index') };
  const blob = execFileSync('git', ['--git-dir', repo, 'hash-object', '-w', '--stdin'], { input: withVersion(show(repo, 'export:package.json'), version), encoding: 'utf8' }).trim();
  execFileSync('git', ['--git-dir', repo, 'read-tree', 'export'], { env });
  execFileSync('git', ['--git-dir', repo, 'update-index', '--cacheinfo', `100644,${blob},package.json`], { env });
  return execFileSync('git', ['--git-dir', repo, 'write-tree'], { env, encoding: 'utf8' }).trim();
}

/** Replaces the export commit with one whose package.json says version. */
function setVersion(repo, version) {
  commitExport(repo, treeWithVersion(repo, version));
}

/** Replaces the export commit with one of tree, on the same parent and with the same message. */
function commitExport(repo, tree) {
  const parent = spawnSync('git', ['--git-dir', repo, 'rev-parse', '--verify', '-q', 'export^'], { encoding: 'utf8' }).stdout.trim();
  const message = git(top, ['--git-dir', repo, 'log', '-1', '--format=%B', 'export']);
  const commit = execFileSync('git', ['--git-dir', repo, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message], { env: { ...process.env, ...exportCommitEnv() }, encoding: 'utf8' }).trim();
  git(top, ['--git-dir', repo, 'update-ref', 'refs/heads/export', commit]);
}

/** The private commit the public main last came from: its "Sync from <sha>" or "Import kepler from <sha>" squash commit. */
function lastSynced(message) {
  const from = syncedFrom(message);
  if (!from) return null;
  return spawnSync('git', ['rev-parse', '--verify', '-q', `${from}^{commit}`], { cwd: top, encoding: 'utf8' }).stdout.trim() || null;
}

/**
 * The export checked by the gate of the private commit the last sync came from: that commit's EXCLUDED must not leave out
 * anything this one publishes, and the strict leak gate must pass with its denylist too. Gives that denylist's path.
 */
function lastGate(from) {
  const at = from.slice(0, 12);
  let dropped, denylist;
  try {
    dropped = droppedExclusions(ROOT, from);
    denylist = denylistAt(ROOT, from, out);
  } catch (e) {
    fail(`can't read the gate of the last sync's commit ${at} (${e.message.split('\n')[0]}), so nothing was pushed.`);
  }
  if (dropped.length) fail(`EXCLUDED no longer leaves out ${dropped.join(', ')}, which the last sync's commit ${at} left out, so nothing was pushed.`);
  const gate = spawnSync(process.execPath, [join(ROOT, 'scripts', 'leakcheck.mjs'), '--dir', join(out, 'tree'), '--denylist', denylist], { stdio: 'inherit' });
  if (gate.status !== 0) fail(`the leak gate with the denylist of the last sync's commit ${at} failed, so nothing was pushed.`);
  return denylist;
}

/**
 * The pull request body: the private changes to published files under kepler/ since the last sync, one title each, oldest
 * first (ossSyncTitles.mjs). A title the leak gate flags, with this commit's denylist or the last sync's, is left out and
 * counted instead, and a gate that can't answer stops the sync.
 */
function describe(from, version, next, held, lastDenylist) {
  const titles = syncTitles(top, from, sha);
  let flagged;
  try {
    flagged = new Set([...flaggedTitles(titles), ...(lastDenylist ? flaggedTitles(titles, (dir) => leakGate(dir, lastDenylist)) : [])]);
  } catch (e) {
    fail(`${e.message}, so nothing was pushed.`);
  }
  const kept = titles.filter((_, i) => !flagged.has(i));
  const lines = [
    noRelease
      ? `The sync labels this \`no release\`, so merging it releases nothing and package.json stays at v${version}. To release v${next} instead, remove the label and run the sync again: it writes v${next}, and merging that tags it and builds, signs and publishes the release (docs/releasing.md).`
      : `Merging this releases v${version}: it tags the merge and builds, signs and publishes the release (docs/releasing.md). To merge it without a release, add the label \`no release\` first.`,
    '',
    from ? `The private changes to kepler since the last sync:` : 'The latest private changes to kepler (no earlier sync found):',
    '',
    ...(kept.length ? kept.map((t) => `- ${t}`) : ['- (none with a publishable title)']),
    ...(flagged.size ? ['', `${flagged.size} more change${flagged.size === 1 ? '' : 's'} with a title the leak gate flags.`] : []),
    ...heldBackLines(held),
    '',
    'This pull request is generated by the private repo\'s sync. Review it here; it squash-merges. Contributions come back through the private repo (CONTRIBUTING.md).',
  ];
  return lines.join('\n');
}

function fail(message) {
  throw new Refusal(message);
}
