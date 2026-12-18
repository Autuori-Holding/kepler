#!/usr/bin/env node
// The two unattended steps of a release, run on the maintainer's Mac as the maintainer (docs/releasing.md, Cutting a
// release):
//
//   pnpm release:tag <sha> [--dry-run]   After a push to main: if the commit is a merged sync pull request to release,
//                                        tags it v<package.json version> through gh, which starts release.yml. It
//                                        prints "tagged", "already tagged" or "nothing to release" with the reason.
//   pnpm release:publish <tag>           After pnpm release:mac, from the same checkout: checks that the draft holds
//                                        exactly the files the release workflow's run built and the Mac files
//                                        release:mac signed (dist/mac-digests.txt), each uploaded by whoever made
//                                        it, and that its tag is a merged sync pull request on main, then publishes it
//                                        as the latest release.
//
// Both read GitHub with gh as whoever it's signed in as, for KEPLER_RELEASE_REPO (default StudioCentOS/kepler). A sync pull
// request is one the sync App opened, KEPLER_SYNC_BOT (default kepler-sync[bot]). The Mac files have to be uploaded by
// KEPLER_RELEASE_MAINTAINER, or by gh's own account when that's unset. Every check is a pure function below, so the tests
// cover them without GitHub.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tagProblem } from './releaseVersion.mjs';

/** The label that lets a sync pull request merge without a release. */
export const NO_RELEASE = 'no release';

/** Who opens sync pull requests: the sync App's bot. */
export const SYNC_BOT = process.env.KEPLER_SYNC_BOT || 'kepler-sync[bot]';

/** Who attaches the previews to the draft: the release workflow's draft job. */
export const ACTIONS_BOT = 'github-actions[bot]';

/** Where pnpm release:mac records the sha256 of each Mac file it attaches, relative to the checkout. */
export const MAC_DIGESTS = join('dist', 'mac-digests.txt');

/**
 * The files every release carries once it's complete: the Mac files release:mac attaches, the previews the release
 * workflow attaches, and a version-free copy of each download, so https://github.com/<repo>/releases/latest/download/<name>
 * always serves the newest release. copies maps release aliases to the artifacts they duplicate.
 */
export const releaseFiles = (version) => {
  const mac = [`Kepler-${version}-arm64.dmg`, `Kepler-${version}-arm64-mac.zip`, `Kepler-${version}-arm64-mac.zip.blockmap`, 'latest-mac.yml'];
  const previews = [`Kepler-${version}-win-x64-setup.exe`, `Kepler-${version}-linux-x86_64.AppImage`, `kepler_${version}_amd64.deb`, `kepler-${version}.x86_64.rpm`];
  return {
    mac,
    previews,
    versioned: [...mac, ...previews],
    latest: Object.values(LATEST_FILES),
    copies: {
      [LATEST_FILES.mac]: mac[0],
      [LATEST_FILES.windows]: previews[0],
      [LATEST_FILES.appImage]: previews[1],
      [LATEST_FILES.deb]: previews[2],
      [LATEST_FILES.rpm]: previews[3],
    },
  };
};

/** The version-free name of each download. */
export const LATEST_FILES = {
  mac: 'kepler-mac-arm64.dmg',
  windows: 'kepler-win-x64-setup.exe',
  appImage: 'kepler-linux-x86_64.AppImage',
  deb: 'kepler-linux-amd64.deb',
  rpm: 'kepler-linux-x86_64.rpm',
};

/** The files a release of version still lacks, given the names of the assets it has. */
export function missingFiles(version, names) {
  const { versioned, latest } = releaseFiles(version);
  return [...versioned, ...latest].filter((f) => !names.includes(f));
}

/**
 * Why sha isn't the merge of a sync pull request into main of repo, or null when it is. pulls is GitHub's list of the
 * pull requests that contain the commit (GET /repos/{repo}/commits/{sha}/pulls). A sync pull request is the one the
 * private repo's sync opens as the sync App's bot: from a sync/<sha> branch of repo itself, titled "Sync from <sha>".
 */
export function syncPullProblem(pulls, sha, repo, bot = SYNC_BOT) {
  const merged = pulls.filter((p) => p.merged_at && p.merge_commit_sha === sha && p.base?.ref === 'main');
  if (merged.length !== 1) return `${sha.slice(0, 12)} isn't the merge commit of a pull request into main`;
  const [pr] = merged;
  if (pr.head?.repo?.full_name !== repo || !/^sync\/[0-9a-f]{7,40}$/.test(pr.head?.ref ?? '') || !/^Sync from [0-9a-f]{7,40}\b/.test(pr.title ?? '')) {
    return `#${pr.number} isn't a sync pull request`;
  }
  if (pr.user?.login !== bot) return `#${pr.number} isn't a sync pull request: ${pr.user?.login ?? 'nobody'} opened it, not ${bot}`;
  return null;
}

/**
 * What a push of sha to main releases: { tag } to tag it, { skip } when it isn't a release (with why), or { error } when it
 * should be one and can't be.
 */
export function decide({ sha, repo, pulls, tags, version }) {
  const notSync = syncPullProblem(pulls, sha, repo);
  if (notSync) return { skip: `${notSync}, so it isn't released` };
  const pr = pulls.find((p) => p.merge_commit_sha === sha);
  if (pr.labels?.some((l) => l.name === NO_RELEASE)) return { skip: `#${pr.number} has the "${NO_RELEASE}" label, so it isn't released` };
  const problem = tagProblem(version, tags);
  if (problem) return { error: `#${pr.number} would release ${problem}. Sync again: the next sync pull request takes the next version.` };
  return { tag: `v${version}`, pr: pr.number };
}

/** The sha256 of each file in a shasum -a 256 listing, by file name. */
export function parseDigests(text) {
  const digests = {};
  for (const line of text.split('\n').filter(Boolean)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) throw new Error(`not a sha256 line: ${line}`);
    digests[m[2]] = m[1];
  }
  return digests;
}

/**
 * What each file of a release of version must be: its sha256 and who uploads it. previews maps each preview the release
 * workflow's run built to its sha256, and mac each Mac file release:mac attached. A version-free copy must be the same
 * file as the download it copies.
 */
export function expectedAssets(version, { previews, mac, maintainer }) {
  const files = releaseFiles(version);
  const expected = {};
  for (const name of files.mac) expected[name] = { sha256: mac[name], uploader: maintainer };
  for (const name of files.previews) expected[name] = { sha256: previews[name], uploader: ACTIONS_BOT };
  for (const [copy, of] of Object.entries(files.copies)) expected[copy] = expected[of];
  return expected;
}

/**
 * Why the draft's assets aren't the files expected, or null when they are. assets are GitHub's release assets, each with
 * its digest ("sha256:<hex>") and uploader.
 */
export function assetProblem(assets, expected) {
  for (const { name, digest, uploader } of assets) {
    const want = expected[name];
    if (!want) return `the draft carries ${name}, which isn't a file of the release`;
    if (!want.sha256) return `nothing that was built matches ${name}, so it can't be checked`;
    if (digest !== `sha256:${want.sha256}`) return `${name} on the draft (${digest ?? 'no digest'}) isn't the file that was built (sha256:${want.sha256})`;
    if (uploader?.login !== want.uploader) return `${name} was uploaded by ${uploader?.login ?? 'nobody known'}, not ${want.uploader}`;
  }
  return null;
}

/** Why a release isn't ready to publish, or null when it is. expected is expectedAssets for its version. */
export function publishProblem({ tag, release, pulls, sha, repo, expected }) {
  if (!release) return `${repo} has no release ${tag}`;
  if (!release.isDraft) return `${tag} is already published`;
  const missing = missingFiles(tag.slice(1), release.assets.map((a) => a.name));
  if (missing.length) return `the draft ${tag} lacks ${missing.join(', ')}`;
  const wrong = assetProblem(release.assets, expected);
  if (wrong) return wrong;
  const notSync = syncPullProblem(pulls, sha, repo);
  if (notSync) return `${tag} points at ${notSync}`;
  return null;
}

const REPO = process.env.KEPLER_RELEASE_REPO ?? 'StudioCentOS/kepler';
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [command, arg, ...flags] = process.argv.slice(2);
  if (command === 'tag' && arg) tagCommand(arg, flags.includes('--dry-run'));
  else if (command === 'publish' && arg) publishCommand(arg);
  else fail('usage: pnpm release:tag <sha> [--dry-run] | pnpm release:publish <tag>');
}

function tagCommand(sha, dry) {
  if (!/^[0-9a-f]{40}$/.test(sha)) fail(`release:tag takes a full 40-character commit sha, not ${sha}.`);
  const pulls = JSON.parse(gh('api', `repos/${REPO}/commits/${sha}/pulls`));
  const tags = JSON.parse(gh('api', `repos/${REPO}/git/matching-refs/tags/v`)).map((r) => r.ref);
  const version = JSON.parse(gh('api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${REPO}/contents/package.json?ref=${sha}`)).version;
  const existing = JSON.parse(gh('api', `repos/${REPO}/git/matching-refs/tags/v${version}`)).find((r) => r.ref === `refs/tags/v${version}`);
  if (existing?.object?.sha === sha) {
    console.log(`release:tag: already tagged v${version} at ${sha.slice(0, 12)}.`);
    return;
  }
  const result = decide({ sha, repo: REPO, pulls, tags, version });
  if (result.error) fail(result.error);
  if (result.skip) {
    console.log(`release:tag: nothing to release: ${result.skip}.`);
    return;
  }
  if (dry) {
    console.log(`release:tag: would tag ${sha.slice(0, 12)} as ${result.tag} (#${result.pr}); --dry-run, so nothing was created.`);
    return;
  }
  gh('api', '-X', 'POST', `repos/${REPO}/git/refs`, '-f', `ref=refs/tags/${result.tag}`, '-f', `sha=${sha}`);
  console.log(`release:tag: tagged ${sha.slice(0, 12)} as ${result.tag} (#${result.pr}). release.yml builds it now: https://github.com/${REPO}/actions/workflows/release.yml`);
}

/** The sha256 of each file under dir, by file name. */
function digestsIn(dir) {
  const digests = {};
  for (const path of readdirSync(dir, { recursive: true })) {
    const file = join(dir, path);
    if (statSync(file).isFile()) digests[basename(file)] = createHash('sha256').update(readFileSync(file)).digest('hex');
  }
  return digests;
}

/** The sha256 of each preview the release workflow's successful run for tag at sha built. */
function previewDigests(repo, tag, sha) {
  const runs = JSON.parse(gh('run', 'list', '-R', repo, '--workflow', 'release.yml', '--commit', sha, '--status', 'success', '--json', 'databaseId,headBranch'));
  const run = runs.find((r) => r.headBranch === tag)?.databaseId;
  if (!run) fail(`no successful release workflow run for ${tag}, so nothing was published.`);
  const dir = mkdtempSync(join(tmpdir(), 'kepler-release-'));
  try {
    gh('run', 'download', String(run), '-R', repo, '-n', 'kepler-windows', '-n', 'kepler-linux', '-D', dir);
    return digestsIn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function publishCommand(tag) {
  const repo = REPO;
  let release = null;
  try {
    release = JSON.parse(gh('release', 'view', tag, '-R', repo, '--json', 'databaseId,isDraft'));
  } catch {}
  const sha = gh('api', `repos/${repo}/commits/${tag}`, '--jq', '.sha');
  const pulls = JSON.parse(gh('api', `repos/${repo}/commits/${sha}/pulls`));
  let expected = {};
  if (release?.isDraft) {
    release.assets = JSON.parse(gh('api', `repos/${repo}/releases/${release.databaseId}/assets?per_page=100`));
    if (release.assets.length >= 100) fail(`the draft ${tag} has more files than a release carries, so nothing was published.`);
    if (!existsSync(MAC_DIGESTS)) fail(`${MAC_DIGESTS} is missing, so nothing was published. Run pnpm release:mac ${tag} in this checkout first.`);
    const maintainer = process.env.KEPLER_RELEASE_MAINTAINER || gh('api', 'user', '--jq', '.login');
    expected = expectedAssets(tag.slice(1), { previews: previewDigests(repo, tag, sha), mac: parseDigests(readFileSync(MAC_DIGESTS, 'utf8')), maintainer });
  }
  const problem = publishProblem({ tag, release, pulls, sha, repo, expected });
  if (problem) fail(`${problem}, so nothing was published.`);
  gh('api', '-X', 'PATCH', `repos/${repo}/releases/${release.databaseId}`, '-F', 'draft=false', '-f', 'make_latest=true');
  const changed = assetProblem(JSON.parse(gh('api', `repos/${repo}/releases/${release.databaseId}/assets?per_page=100`)), expected);
  if (changed) fail(`${tag} is published, but its files changed while it was checked: ${changed}. Withdraw it now.`);
  const latest = gh('api', `repos/${repo}/releases/latest`, '--jq', '.tag_name');
  if (latest !== tag) fail(`${tag} is published, but GitHub's latest release is ${latest}.`);
  console.log(`release:publish: ${tag} is published and is the latest release: https://github.com/${repo}/releases/tag/${tag}`);
}

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}
