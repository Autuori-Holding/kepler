import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS_BOT,
  LATEST_FILES,
  NO_RELEASE,
  SYNC_BOT,
  assetProblem,
  decide,
  expectedAssets,
  missingFiles,
  parseDigests,
  publishProblem,
  releaseFiles,
  syncPullProblem,
} from './releaseAuto.mjs';

const REPO = 'example-org/kepler';
const SHA = 'a'.repeat(40);
const pull = (over: Record<string, unknown> = {}) => ({
  number: 7,
  title: 'Sync from 0123456789ab',
  merged_at: '2026-11-25T00:00:00Z',
  merge_commit_sha: SHA,
  base: { ref: 'main' },
  head: { ref: 'sync/0123456789ab', repo: { full_name: REPO } },
  user: { login: 'kepler-sync[bot]' },
  labels: [],
  ...over,
});
const MAINTAINER = 'mara-example';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** The bytes of each built file in these tests: its own name. */
const built = (names: string[]) => Object.fromEntries(names.map((n) => [n, sha256(n)]));
/** A complete draft of version, each file as built and uploaded by whoever makes it. */
const draftAssets = (version: string) => {
  const files = releaseFiles(version);
  const asset = (name: string, of = name) => ({
    name,
    digest: `sha256:${sha256(of)}`,
    uploader: { login: files.mac.includes(of) ? MAINTAINER : ACTIONS_BOT },
  });
  return [...files.versioned.map((n) => asset(n)), ...Object.entries(files.copies).map(([copy, of]) => asset(copy, of))];
};
const expectedFor = (version: string) => {
  const files = releaseFiles(version);
  return expectedAssets(version, { previews: built(files.previews), mac: built(files.mac), maintainer: MAINTAINER });
};

describe('which pushes to main are released', () => {
  it('tags the merge of a sync pull request with the version it carries', () => {
    expect(decide({ sha: SHA, repo: REPO, pulls: [pull()], tags: ['refs/tags/v0.1.0'], version: '0.1.1' })).toEqual({ tag: 'v0.1.1', pr: 7 });
    expect(decide({ sha: SHA, repo: REPO, pulls: [pull()], tags: [], version: '0.1.0' })).toEqual({ tag: 'v0.1.0', pr: 7 });
  });

  it('skips anything that is not the merge commit of a sync pull request from this repository into main', () => {
    const cases = [
      [],
      [pull({ merged_at: null })],
      [pull({ merge_commit_sha: 'b'.repeat(40) })],
      [pull({ base: { ref: 'next' } })],
      [pull({ head: { ref: 'feature/x', repo: { full_name: REPO } } })],
      [pull({ head: { ref: 'sync/0123456789ab', repo: { full_name: 'someone/kepler' } } })],
      [pull({ title: 'Bump electron' })],
      [pull({ user: { login: 'sol-example' } })],
      [pull({ user: undefined })],
      [pull(), pull({ number: 8 })],
    ];
    for (const pulls of cases) {
      const result = decide({ sha: SHA, repo: REPO, pulls, tags: [], version: '0.1.0' });
      expect(result.tag, JSON.stringify(pulls)).toBeUndefined();
      expect(result.skip).toMatch(/isn't (the merge commit of a pull request into main|a sync pull request)/);
    }
  });

  it('skips a sync pull request with the no release label', () => {
    const result = decide({ sha: SHA, repo: REPO, pulls: [pull({ labels: [{ name: NO_RELEASE }] })], tags: [], version: '0.1.0' });
    expect(result).toEqual({ skip: '#7 has the "no release" label, so it isn\'t released' });
  });

  it('fails a sync pull request whose version is taken or behind, instead of tagging it', () => {
    expect(decide({ sha: SHA, repo: REPO, pulls: [pull()], tags: ['v0.1.1'], version: '0.1.1' }).error).toMatch(/v0.1.1 already exists\. Sync again/);
    expect(decide({ sha: SHA, repo: REPO, pulls: [pull()], tags: ['v0.1.2'], version: '0.1.1' }).error).toMatch(/isn't above the latest release tag, v0.1.2/);
  });
});

describe('publishing a draft', () => {
  const assets = draftAssets('0.1.1');
  const ready = { tag: 'v0.1.1', release: { isDraft: true, assets }, pulls: [pull()], sha: SHA, repo: REPO, expected: expectedFor('0.1.1') };

  it('publishes a complete draft of a merged sync pull request', () => {
    expect(publishProblem(ready)).toBeNull();
  });

  it('refuses a missing or published release, a missing file, and a tag that is not a merged sync', () => {
    expect(publishProblem({ ...ready, release: null })).toMatch(/has no release v0.1.1/);
    expect(publishProblem({ ...ready, release: { isDraft: false, assets } })).toMatch(/already published/);
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: assets.filter((a) => a.name !== 'kepler-mac-arm64.dmg') } })).toBe('the draft v0.1.1 lacks kepler-mac-arm64.dmg');
    expect(publishProblem({ ...ready, pulls: [pull({ title: 'Something else' })] })).toMatch(/v0.1.1 points at #7 isn't a sync pull request/);
    expect(publishProblem({ ...ready, pulls: [pull({ user: { login: 'sol-example' } })] })).toBe(
      "v0.1.1 points at #7 isn't a sync pull request: sol-example opened it, not kepler-sync[bot]",
    );
  });

  it('refuses a file that is not the one that was built', () => {
    const swapped = assets.map((a) => (a.name === 'kepler_0.1.1_amd64.deb' ? { ...a, digest: `sha256:${sha256('something else')}` } : a));
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: swapped } })).toMatch(/^kepler_0\.1\.1_amd64\.deb on the draft \(sha256:[0-9a-f]{64}\) isn't the file that was built/);
    const noDigest = assets.map((a) => (a.name === 'latest-mac.yml' ? { ...a, digest: null } : a));
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: noDigest } })).toMatch(/^latest-mac\.yml on the draft \(no digest\)/);
  });

  it('refuses a version-free copy that differs from the download it copies', () => {
    const swapped = assets.map((a) => (a.name === LATEST_FILES.windows ? { ...a, digest: `sha256:${sha256('Kepler-0.1.0-win-x64-setup.exe')}` } : a));
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: swapped } })).toMatch(/^kepler-win-x64-setup\.exe on the draft/);
  });

  it('refuses a file uploaded by anyone but the workflow (previews) or the maintainer (Mac files)', () => {
    const by = (name: string, login: string) => assets.map((a) => (a.name === name ? { ...a, uploader: { login } } : a));
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: by('latest-mac.yml', 'sol-example') } })).toBe('latest-mac.yml was uploaded by sol-example, not mara-example');
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: by('kepler-0.1.1.x86_64.rpm', MAINTAINER) } })).toBe(
      'kepler-0.1.1.x86_64.rpm was uploaded by mara-example, not github-actions[bot]',
    );
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: by('Kepler-0.1.1-arm64.dmg', ACTIONS_BOT) } })).toMatch(/not mara-example$/);
  });

  it('refuses a file that is not part of a release, or one nothing built', () => {
    const extra = [...assets, { name: 'latest-linux.yml', digest: `sha256:${sha256('x')}`, uploader: { login: ACTIONS_BOT } }];
    expect(publishProblem({ ...ready, release: { isDraft: true, assets: extra } })).toBe("the draft carries latest-linux.yml, which isn't a file of the release");
    const files = releaseFiles('0.1.1');
    const noRpm = expectedAssets('0.1.1', { previews: built(files.previews.slice(0, 3)), mac: built(files.mac), maintainer: MAINTAINER });
    expect(publishProblem({ ...ready, expected: noRpm })).toBe("nothing that was built matches kepler-0.1.1.x86_64.rpm, so it can't be checked");
  });

  it('expects the Mac files, the previews, the Mac feed and a version-free copy of each download', () => {
    expect(missingFiles('0.1.1', [])).toEqual([
      'Kepler-0.1.1-arm64.dmg',
      'Kepler-0.1.1-arm64-mac.zip',
      'Kepler-0.1.1-arm64-mac.zip.blockmap',
      'latest-mac.yml',
      'Kepler-0.1.1-win-x64-setup.exe',
      'Kepler-0.1.1-linux-x86_64.AppImage',
      'kepler_0.1.1_amd64.deb',
      'kepler-0.1.1.x86_64.rpm',
      'kepler-mac-arm64.dmg',
      'kepler-win-x64-setup.exe',
      'kepler-linux-x86_64.AppImage',
      'kepler-linux-amd64.deb',
      'kepler-linux-x86_64.rpm',
    ]);
  });
});

describe('syncPullProblem', () => {
  it('names the commit when no merged pull request made it', () => {
    expect(syncPullProblem([], SHA, REPO)).toBe("aaaaaaaaaaaa isn't the merge commit of a pull request into main");
  });

  it('takes only a pull request the sync App opened, kepler-sync[bot] unless another bot is named', () => {
    expect(SYNC_BOT).toBe('kepler-sync[bot]');
    expect(syncPullProblem([pull()], SHA, REPO)).toBeNull();
    expect(syncPullProblem([pull({ user: { login: 'orbit-sync[bot]' } })], SHA, REPO, 'orbit-sync[bot]')).toBeNull();
    expect(syncPullProblem([pull()], SHA, REPO, 'orbit-sync[bot]')).toBe("#7 isn't a sync pull request: kepler-sync[bot] opened it, not orbit-sync[bot]");
  });
});

describe('the Mac digests', () => {
  it('reads shasum -a 256 output, in text or binary mode', () => {
    const a = sha256('a');
    const b = sha256('b');
    expect(parseDigests(`${a}  Kepler-0.1.1-arm64.dmg\n${b} *latest-mac.yml\n`)).toEqual({ 'Kepler-0.1.1-arm64.dmg': a, 'latest-mac.yml': b });
    expect(() => parseDigests('not a digest  latest-mac.yml\n')).toThrow(/not a sha256 line/);
  });

  it('are written by release-mac.sh from the files it attaches, before it attaches them', () => {
    const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');
    const write = sh.indexOf('(cd dist && shasum -a 256 *.dmg *-mac.zip *-mac.zip.blockmap latest-mac.yml) > dist/mac-digests.txt');
    expect(write).toBeGreaterThan(sh.indexOf('node scripts/release-dmg.mjs'));
    expect(write).toBeLessThan(sh.indexOf('gh release upload '));
  });

  it('match each version-free copy to the file it copies', () => {
    const expected = expectedFor('0.1.1');
    expect(expected[LATEST_FILES.mac]).toEqual({ sha256: sha256('Kepler-0.1.1-arm64.dmg'), uploader: MAINTAINER });
    expect(expected[LATEST_FILES.deb]).toEqual({ sha256: sha256('kepler_0.1.1_amd64.deb'), uploader: ACTIONS_BOT });
    expect(assetProblem(draftAssets('0.1.1'), expected)).toBeNull();
  });
});

describe('the version-free downloads', () => {
  const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');

  it('include the signed dmg, attached by release-mac.sh after the checks and the versioned files', () => {
    const lines = sh.split('\n');
    const first = lines.findIndex((l) => l.startsWith('gh release upload '));
    expect(lines.slice(first + 1)).toContain(`cp dist/*.dmg "$work/${LATEST_FILES.mac}"`);
    expect(lines.slice(first + 1)).toContain(`gh release upload "$tag" -R "$repo" --clobber "$work/${LATEST_FILES.mac}"`);
  });
});

describe('release-mac.sh, unattended', () => {
  const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');

  it('reads each signing value from the release keychain, and nowhere else', () => {
    expect(sh).toContain('security find-generic-password -s kepler-release -a "$name" -w "$kc"');
    expect(sh).toContain('security find-generic-password -s kepler-release -a APPLE_API_KEY_P8 -w "$kc"');
    expect(sh).not.toMatch(/source |\.env|\.profile|zshrc/);
  });

  it('checks a Mac without a tag, signing only a throwaway copy of true, and stops there', () => {
    const check = sh.slice(sh.indexOf('if [ "$tag" = --check ]; then'), sh.indexOf('\nfi\n', sh.indexOf('if [ "$tag" = --check ]; then')));
    expect(check).toMatch(/security find-identity -v -p codesigning/);
    expect(check).toMatch(/codesign --force --sign "\$KEPLER_SIGN_IDENTITY" --timestamp=none "\$work\/probe"/);
    expect(check).toMatch(/xcrun notarytool history /);
    expect(check).toMatch(/exit 0$/);
    expect(check).not.toMatch(/gh release|notarytool submit|stapler/);
    expect(sh.indexOf('if [ "$tag" = --check ]; then')).toBeLessThan(sh.indexOf('gh run download'));
  });
});

// release:tag runs on the maintainer's Mac, and the stand-in gh is a script with a shebang, which Windows can't run.
describe.skipIf(process.platform === 'win32')('pnpm release:tag, against a stand-in gh', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Runs release:tag with a gh that answers from fixture and logs every call, and returns the output and the calls. */
  function run(fixture: { pulls: unknown[]; tags: string[]; version: string }, ...args: string[]) {
    const bin = mkdtempSync(join(realpathSync(tmpdir()), 'kepler-release-tag-'));
    dirs.push(bin);
    writeFileSync(join(bin, 'fixture.json'), JSON.stringify(fixture));
    writeFileSync(
      join(bin, 'gh'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(bin, 'calls.log'))}, JSON.stringify(args) + '\\n');
const f = JSON.parse(fs.readFileSync(${JSON.stringify(join(bin, 'fixture.json'))}, 'utf8'));
const path = args.find((a) => a.startsWith('repos/'));
if (args.includes('POST')) process.stdout.write('{}');
else if (path.endsWith('/pulls')) process.stdout.write(JSON.stringify(f.pulls));
else if (path.includes('/contents/package.json')) process.stdout.write(JSON.stringify({ name: 'kepler', version: f.version }));
else if (path.includes('/git/matching-refs/tags/v')) {
  const prefix = 'refs/tags/v' + path.split('/git/matching-refs/tags/v')[1];
  process.stdout.write(JSON.stringify(f.tags.filter((t) => t.startsWith(prefix)).map((t) => ({ ref: t, object: { sha: f.tagged?.[t] ?? '0'.repeat(40) } }))));
} else { console.error('unexpected gh ' + args.join(' ')); process.exit(1); }
`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const res = spawnSync(process.execPath, [join(import.meta.dirname, 'releaseAuto.mjs'), 'tag', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, KEPLER_RELEASE_REPO: REPO },
    });
    let calls: string[][] = [];
    try {
      calls = readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    } catch {}
    return { ...res, calls, created: calls.filter((c) => c.includes('POST')) };
  }

  it('tags a merged sync pull request with its package.json version', () => {
    const res = run({ pulls: [pull()], tags: ['refs/tags/v0.1.0'], version: '0.1.1' }, SHA);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('release:tag: tagged aaaaaaaaaaaa as v0.1.1 (#7)');
    expect(res.created).toEqual([['api', '-X', 'POST', `repos/${REPO}/git/refs`, '-f', 'ref=refs/tags/v0.1.1', '-f', `sha=${SHA}`]]);
  });

  it('creates nothing on a dry run, for a commit that is not a sync merge, or with the no release label', () => {
    expect(run({ pulls: [pull()], tags: [], version: '0.1.0' }, SHA, '--dry-run')).toMatchObject({ status: 0, created: [], stdout: expect.stringContaining('would tag aaaaaaaaaaaa as v0.1.0') });
    expect(run({ pulls: [pull({ title: 'Bump electron' })], tags: [], version: '0.1.0' }, SHA)).toMatchObject({ status: 0, created: [], stdout: expect.stringContaining("nothing to release: #7 isn't a sync pull request") });
    expect(run({ pulls: [pull({ labels: [{ name: NO_RELEASE }] })], tags: [], version: '0.1.0' }, SHA)).toMatchObject({ status: 0, created: [], stdout: expect.stringContaining('nothing to release: #7 has the "no release" label') });
  });

  it('fails without tagging when the version is taken or behind', () => {
    const taken = run({ pulls: [pull()], tags: ['refs/tags/v0.1.1'], version: '0.1.1' }, SHA);
    expect(taken.status).toBe(1);
    expect(taken.stderr).toContain('v0.1.1 already exists. Sync again');
    expect(taken.created).toEqual([]);
    const behind = run({ pulls: [pull()], tags: ['refs/tags/v0.1.2'], version: '0.1.1' }, SHA);
    expect(behind.status).toBe(1);
    expect(behind.created).toEqual([]);
  });

  it('says it is already tagged when run again for the same commit', () => {
    const res = run({ pulls: [pull()], tags: ['refs/tags/v0.1.1'], version: '0.1.1', tagged: { 'refs/tags/v0.1.1': SHA } } as never, SHA);
    expect(res).toMatchObject({ status: 0, created: [], stdout: expect.stringContaining('already tagged v0.1.1 at aaaaaaaaaaaa') });
  });

  it('takes only a full commit sha', () => {
    const res = run({ pulls: [], tags: [], version: '0.1.0' }, 'abc123');
    expect(res.status).toBe(1);
    expect(res.calls).toEqual([]);
  });
});

// release:publish runs on the maintainer's Mac, and the stand-in gh is a script with a shebang, which Windows can't run.
describe.skipIf(process.platform === 'win32')('pnpm release:publish, against a stand-in gh', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const files = releaseFiles('0.1.1');
  const macDigests = files.mac.map((n) => `${sha256(n)}  ${n}`).join('\n') + '\n';

  type Fixture = { assets: unknown[]; assetsAfter?: unknown[]; previews?: string[]; runs?: unknown[]; login?: string; macDigests?: string | null; pulls?: unknown[] };

  /** Runs release:publish v0.1.1 in a checkout with fixture's dist/mac-digests.txt, against a gh that answers from fixture. */
  function run(fixture: Fixture, env: Record<string, string> = {}) {
    const bin = mkdtempSync(join(realpathSync(tmpdir()), 'kepler-release-publish-'));
    dirs.push(bin);
    const checkout = join(bin, 'checkout');
    mkdirSync(join(checkout, 'dist'), { recursive: true });
    const digests = fixture.macDigests === undefined ? macDigests : fixture.macDigests;
    if (digests !== null) writeFileSync(join(checkout, 'dist', 'mac-digests.txt'), digests);
    const f = {
      previews: files.previews,
      runs: [{ databaseId: 99, headBranch: 'v0.1.1' }],
      login: MAINTAINER,
      pulls: [pull()],
      ...fixture,
    };
    writeFileSync(join(bin, 'fixture.json'), JSON.stringify(f));
    writeFileSync(
      join(bin, 'gh'),
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const log = ${JSON.stringify(join(bin, 'calls.log'))};
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const f = JSON.parse(fs.readFileSync(${JSON.stringify(join(bin, 'fixture.json'))}, 'utf8'));
const published = fs.readFileSync(log, 'utf8').includes('"PATCH"');
const api = args.find((a) => a.startsWith('repos/') || a === 'user');
if (args[0] === 'release' && args[1] === 'view') process.stdout.write(JSON.stringify({ databaseId: 42, isDraft: true }));
else if (args[0] === 'run' && args[1] === 'list') process.stdout.write(JSON.stringify(f.runs));
else if (args[0] === 'run' && args[1] === 'download') {
  const dir = args[args.indexOf('-D') + 1];
  for (const name of f.previews) {
    const artifact = path.join(dir, name.endsWith('.exe') ? 'kepler-windows' : 'kepler-linux');
    fs.mkdirSync(artifact, { recursive: true });
    fs.writeFileSync(path.join(artifact, name), name);
  }
} else if (args.includes('PATCH')) process.stdout.write('{}');
else if (api === 'user') process.stdout.write(f.login);
else if (api.endsWith('/releases/42/assets?per_page=100')) process.stdout.write(JSON.stringify(published && f.assetsAfter ? f.assetsAfter : f.assets));
else if (api.endsWith('/commits/v0.1.1')) process.stdout.write(${JSON.stringify(SHA)});
else if (api.endsWith('/pulls')) process.stdout.write(JSON.stringify(f.pulls));
else if (api.endsWith('/releases/latest')) process.stdout.write('v0.1.1');
else { console.error('unexpected gh ' + args.join(' ')); process.exit(1); }
`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const { KEPLER_RELEASE_MAINTAINER: _, KEPLER_SYNC_BOT: __, ...base } = process.env;
    const res = spawnSync(process.execPath, [join(import.meta.dirname, 'releaseAuto.mjs'), 'publish', 'v0.1.1'], {
      cwd: checkout,
      encoding: 'utf8',
      env: { ...base, PATH: `${bin}${delimiter}${process.env.PATH}`, KEPLER_RELEASE_REPO: REPO, ...env },
    });
    const calls: string[][] = readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return { ...res, calls, published: calls.filter((c) => c.includes('PATCH')) };
  }

  it('publishes a draft whose every file is the one that was built, uploaded by whoever makes it', () => {
    const res = run({ assets: draftAssets('0.1.1') });
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.calls).toContainEqual(['run', 'download', '99', '-R', REPO, '-n', 'kepler-windows', '-n', 'kepler-linux', '-D', expect.any(String)]);
    expect(res.published).toEqual([['api', '-X', 'PATCH', `repos/${REPO}/releases/42`, '-F', 'draft=false', '-f', 'make_latest=true']]);
    expect(res.stdout).toContain('v0.1.1 is published and is the latest release');
  });

  it('takes the maintainer from KEPLER_RELEASE_MAINTAINER before the account gh is signed in as', () => {
    expect(run({ assets: draftAssets('0.1.1'), login: 'sol-example' })).toMatchObject({ status: 1, published: [] });
    const res = run({ assets: draftAssets('0.1.1'), login: 'sol-example' }, { KEPLER_RELEASE_MAINTAINER: MAINTAINER });
    expect(res.status).toBe(0);
    expect(res.calls.some((c) => c.includes('user'))).toBe(false);
  });

  it('publishes nothing when a preview on the draft differs from the run\'s artifact', () => {
    const swapped = draftAssets('0.1.1').map((a) => (a.name === 'Kepler-0.1.1-linux-x86_64.AppImage' ? { ...a, digest: `sha256:${sha256('swapped')}` } : a));
    const res = run({ assets: swapped });
    expect(res).toMatchObject({ status: 1, published: [] });
    expect(res.stderr).toMatch(/Kepler-0\.1\.1-linux-x86_64\.AppImage on the draft .* isn't the file that was built .*, so nothing was published\./);
  });

  it('publishes nothing when a Mac file differs from what release:mac recorded, or it recorded nothing', () => {
    const other = macDigests.replace(sha256('latest-mac.yml'), sha256('older latest-mac.yml'));
    expect(run({ assets: draftAssets('0.1.1'), macDigests: other })).toMatchObject({ status: 1, published: [], stderr: expect.stringContaining('latest-mac.yml on the draft') });
    const none = run({ assets: draftAssets('0.1.1'), macDigests: null });
    expect(none).toMatchObject({ status: 1, published: [] });
    expect(none.stderr).toContain('dist/mac-digests.txt is missing, so nothing was published. Run pnpm release:mac v0.1.1 in this checkout first.');
  });

  it('publishes nothing without a successful release workflow run for the tag, or for a pull request another account opened', () => {
    expect(run({ assets: draftAssets('0.1.1'), runs: [{ databaseId: 98, headBranch: 'main' }] })).toMatchObject({
      status: 1,
      published: [],
      stderr: expect.stringContaining('no successful release workflow run for v0.1.1'),
    });
    expect(run({ assets: draftAssets('0.1.1'), pulls: [pull({ user: { login: 'sol-example' } })] })).toMatchObject({
      status: 1,
      published: [],
      stderr: expect.stringContaining('sol-example opened it, not kepler-sync[bot]'),
    });
  });

  it('fails loudly when a file changes between the check and publishing', () => {
    const after = draftAssets('0.1.1').map((a) => (a.name === 'kepler_0.1.1_amd64.deb' ? { ...a, digest: `sha256:${sha256('swapped')}` } : a));
    const res = run({ assets: draftAssets('0.1.1'), assetsAfter: after });
    expect(res.status).toBe(1);
    expect(res.published).toHaveLength(1);
    expect(res.stderr).toContain('v0.1.1 is published, but its files changed while it was checked: kepler_0.1.1_amd64.deb on the draft');
  });
});
