// The version a release of kepler ships as, shared by the sync (ossSync.mjs), which writes it into the sync pull request's
// package.json, and pnpm release:tag (releaseAuto.mjs), which tags a merged sync with it.
// Versions are plain major.minor.patch; release tags are v<version>.

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** A version as [major, minor, patch], or null when it isn't plain major.minor.patch. */
export function parseVersion(version) {
  const m = VERSION.exec(String(version));
  return m ? m.slice(1).map(Number) : null;
}

/** Negative, zero or positive as a sorts before, with or after b. */
export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  if (!x || !y) throw new Error(`can't compare ${a} with ${b}`);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** The highest release version among tag names such as v0.1.0, or null when none is a release tag. */
export function latestReleased(tags) {
  const versions = tags.map((t) => String(t).replace(/^refs\/tags\//, '')).filter((t) => t.startsWith('v') && parseVersion(t.slice(1))).map((t) => t.slice(1));
  return versions.sort(compareVersions).at(-1) ?? null;
}

/**
 * The version the next release ships as: the latest released version with its patch raised by one, unless the private
 * package.json already asks for a higher one (a minor or major release is a change to package.json there). With nothing
 * released yet, it's package.json's version.
 */
export function nextVersion(packageVersion, tags) {
  if (!parseVersion(packageVersion)) throw new Error(`package.json's version ${packageVersion} isn't major.minor.patch`);
  const latest = latestReleased(tags);
  if (!latest) return packageVersion;
  const [major, minor, patch] = parseVersion(latest);
  const bumped = `${major}.${minor}.${patch + 1}`;
  return compareVersions(packageVersion, bumped) > 0 ? packageVersion : bumped;
}

/**
 * The version a sync writes into the export's package.json. A sync that releases takes nextVersion. A no release sync
 * keeps public main's version, so main never names a version that has no release; the next sync that releases still
 * takes the latest tag with its patch raised by one. With no public main yet, it's package.json's version.
 */
export function syncVersion({ packageVersion, tags, mainVersion, noRelease }) {
  if (noRelease) return mainVersion ?? packageVersion;
  return nextVersion(packageVersion, tags);
}

/** Why a tag for version can't be the next release, given the tags that exist, or null when it can. */
export function tagProblem(version, tags) {
  if (!parseVersion(version)) return `package.json's version ${version} isn't major.minor.patch`;
  const names = tags.map((t) => String(t).replace(/^refs\/tags\//, ''));
  if (names.includes(`v${version}`)) return `v${version} already exists`;
  const latest = latestReleased(names);
  if (latest && compareVersions(version, latest) <= 0) return `v${version} isn't above the latest release tag, v${latest}`;
  return null;
}

/** package.json's text with only its top-level "version" changed, so nothing else in the file moves. */
export function withVersion(text, version) {
  if (!parseVersion(version)) throw new Error(`${version} isn't major.minor.patch`);
  const field = /^( {2}"version": )"[^"]*"(,?)$/m;
  if (!field.test(text) || text.match(new RegExp(field, 'gm')).length !== 1) throw new Error('package.json has no single top-level "version" line');
  return text.replace(field, `$1"${version}"$2`);
}

/** The top-level "version" of package.json's text. */
export const versionOf = (text) => JSON.parse(text).version;
