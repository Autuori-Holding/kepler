import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { RELEASE_APP_ID, buildConfig } = require('./buildConfig.cjs');
const { releaseProblem } = require('./sign.cjs');

const TEAM = 'RELEASE123';
const IDENTITY = `Developer ID Application: Example Inc (${TEAM})`;
const PRIVATE = { appId: 'com.example.private', signIdentity: 'Developer ID Application: A Person (PRIVATE999)' };

describe('buildConfig', () => {
  it('ships releases as the release id, signed only by the release identity and team', () => {
    expect(buildConfig({ KEPLER_RELEASE: '1', KEPLER_SIGN_IDENTITY: IDENTITY, KEPLER_TEAM_ID: TEAM }, PRIVATE)).toEqual({
      release: true,
      appId: RELEASE_APP_ID,
      signIdentity: IDENTITY,
      teamId: TEAM,
    });
    expect(buildConfig({ KEPLER_RELEASE: '1' }, PRIVATE).signIdentity).toBe('');
  });

  it('refuses another app id for a release', () => {
    expect(() => buildConfig({ KEPLER_RELEASE: '1', KEPLER_APP_ID: 'com.example.private' }, {})).toThrow(/Releases ship as/);
  });

  it('keeps private and local builds as they are', () => {
    expect(buildConfig({}, PRIVATE)).toEqual({ release: false, appId: PRIVATE.appId, signIdentity: PRIVATE.signIdentity, teamId: '' });
    expect(buildConfig({ KEPLER_TEAM_ID: TEAM }, {})).toEqual({ release: false, appId: 'dev.kepler.desktop', signIdentity: '', teamId: '' });
  });

  it('refuses the release id outside a release', () => {
    expect(() => buildConfig({ KEPLER_APP_ID: RELEASE_APP_ID }, {})).toThrow(/only the release workflow builds/);
    expect(() => buildConfig({}, { appId: RELEASE_APP_ID })).toThrow(/only the release workflow builds/);
  });
});

describe('releaseProblem', () => {
  const ok = { appId: RELEASE_APP_ID, identity: IDENTITY, teamId: TEAM, privateBuild: PRIVATE };

  it('accepts the release identity on KEPLER_TEAM_ID', () => {
    expect(releaseProblem(ok)).toBeNull();
    expect(releaseProblem({ ...ok, privateBuild: {} })).toBeNull();
  });

  it('refuses any other app id', () => {
    expect(releaseProblem({ ...ok, appId: 'dev.kepler.desktop' })).toMatch(/Releases ship as/);
    expect(releaseProblem({ ...ok, appId: PRIVATE.appId })).toMatch(/Releases ship as/);
  });

  it('refuses a missing or malformed team', () => {
    expect(releaseProblem({ ...ok, teamId: '' })).toMatch(/KEPLER_TEAM_ID/);
    expect(releaseProblem({ ...ok, teamId: 'release12' })).toMatch(/KEPLER_TEAM_ID/);
  });

  it('refuses an identity that is not a Developer ID', () => {
    expect(releaseProblem({ ...ok, identity: 'kepler Local Signing' })).toMatch(/Developer ID Application/);
    expect(releaseProblem({ ...ok, identity: '' })).toMatch(/Developer ID Application/);
  });

  it('refuses an identity on any other team', () => {
    expect(releaseProblem({ ...ok, identity: 'Developer ID Application: Other Inc (OTHER12345)' })).toMatch(/isn't on team/);
  });

  it("refuses the private build's team even when KEPLER_TEAM_ID names it", () => {
    expect(releaseProblem({ ...ok, identity: PRIVATE.signIdentity, teamId: 'PRIVATE999' })).toMatch(/private builds/);
  });
});

describe('release workflow', () => {
  const yml = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  const jobs = Object.fromEntries(
    yml
      .split(/^jobs:\n/m)[1]
      .split(/^(?= {2}[a-z][\w-]*:$)/m)
      .map((block) => [block.match(/^ {2}([\w-]+):/)![1], block]),
  );
  const steps = (job: string) => jobs[job].split(/^ {6}- /m).slice(1);
  const at = (job: string, pattern: RegExp) => steps(job).findIndex((s) => pattern.test(s));
  const all = (job: string, pattern: RegExp) => steps(job).flatMap((s, i) => (pattern.test(s) ? [i] : []));

  it('pins every action to a commit', () => {
    const uses = [...yml.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/@[0-9a-f]{40}$/);
  });

  it('caches nothing and checks out only the tag', () => {
    expect(yml).not.toMatch(/^\s*cache:/m);
    const refs = [...yml.matchAll(/^\s*ref: (.+)$/gm)].map((m) => m[1]);
    expect(refs).toEqual(Array(3).fill('refs/tags/${{ env.TAG }}'));
    for (const job of ['build', 'windows', 'linux']) expect(steps(job)[0]).toMatch(/refs\/tags\/v\*\) ;;/);
  });

  it('builds with no secrets and no environment', () => {
    expect(Object.keys(jobs)).toEqual(['build', 'windows', 'linux', 'draft']);
    for (const job of ['build', 'windows', 'linux']) {
      expect(jobs[job]).not.toMatch(/secrets\.|environment:|contents: write|id-token/);
      expect(at(job, /pnpm install --frozen-lockfile$/m)).toBeLessThan(at(job, /pnpm build/));
    }
  });

  it('is given no signing key, secret or variable, and signs nothing', () => {
    const code = yml.replace(/^\s*#.*$/gm, '');
    expect(code).not.toMatch(/secrets\.|vars\.|APPLE_API|MAC_CERTIFICATE|KEPLER_SIGN_IDENTITY|KEPLER_TEAM_ID|codesign|notar|sign\.cjs|release-dmg/);
  });

  it('checks the unsigned app before keeping it for the maintainer to sign', () => {
    const verify = steps('build')[at('build', /name: Verify/)];
    expect(at('build', /name: Verify/)).toBeLessThan(at('build', /upload-artifact/));
    expect(verify).toMatch(/app-update\.yml/);
    expect(verify).toMatch(/RELEASE_APP_ID/);
    expect(verify).toMatch(/CFBundleShortVersionString raw "\$app\/Contents\/Info\.plist"\)" = "\$\{TAG#v\}"/);
    expect(verify).toMatch(/node scripts\/fuses\.mjs "\$app\/Contents\/Frameworks\/Electron Framework\.framework\/Electron Framework" --asar-integrity/);
    const upload = steps('build')[at('build', /upload-artifact/)];
    expect(upload).toMatch(/name: kepler-mac-unsigned\n/);
    expect(upload).toMatch(/retention-days: 7\n/);
  });

  it('tells Windows users in the release notes about SmartScreen and that updates are manual', () => {
    const attach = steps('draft')[at('draft', /name: Attach/)];
    expect(attach).toMatch(/"Windows protected your PC".*\*\*More info\*\*, then \*\*Run anyway\*\*/);
    expect(attach).toMatch(/Windows updates are manual.*download the new installer from the newest release/);
    expect(attach).toContain('--notes "$NOTES" --generate-notes');
  });

  it('ships the Windows preview with no updater and checks both previews for the release fuses', () => {
    const win = steps('windows')[at('windows', /name: Verify/)];
    expect(win).toMatch(/test ! -e "\$res\/app-update\.yml"/);
    expect(win).toMatch(/node scripts\/fuses\.mjs dist\/win-unpacked\/Kepler\.exe --asar-integrity/);
    const linux = steps('linux')[at('linux', /name: Verify/)];
    expect(linux).toMatch(/node scripts\/fuses\.mjs dist\/linux-unpacked\/kepler$/m);
    for (const job of ['windows', 'linux']) expect(jobs[job]).toMatch(/--publish never/);
  });

  it('makes the draft only after every build, from the release environment, running no repository code', () => {
    expect(jobs.draft).toMatch(/needs: \[build, windows, linux\]\n\s+runs-on: \S+\n\s+environment: release\n/);
    expect(jobs.draft).not.toMatch(/actions\/checkout|pnpm|secrets\.|node /);
    const attach = steps('draft')[at('draft', /name: Attach/)];
    expect(attach).toMatch(/gh release create "\$TAG" --draft --verify-tag/);
    expect(attach.indexOf('isDraft')).toBeGreaterThan(-1);
    expect(attach.indexOf('isDraft')).toBeLessThan(attach.indexOf('--clobber'));
  });
});

describe('release-mac.sh', () => {
  const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');
  const line = (pattern: RegExp) => sh.split('\n').findIndex((l) => pattern.test(l));

  it('signs only the unsigned app the release workflow built from the tag', () => {
    expect(sh).toMatch(/\[ "\$\(git rev-parse HEAD\)" = "\$sha" \]/);
    expect(sh).toMatch(/--workflow release\.yml --commit "\$sha" --status success/);
    expect(sh).toMatch(/gh run download "\$run" -R "\$repo" -n kepler-mac-unsigned/);
    expect(sh).not.toMatch(/pnpm build|electron-vite/);
  });

  it('installs without scripts, then opens the release keychain only to sign and to sign the dmg, in that order', () => {
    const lines = sh.split('\n');
    const install = line(/^pnpm install --frozen-lockfile --ignore-scripts$/);
    expect(install).toBeGreaterThan(line(/^check_release_paths$/));
    const steps = lines.slice(install + 1, line(/^# The zip is what installed copies update from/)).filter((l) => l && !l.startsWith('#'));
    expect(steps).toEqual([
      'rm -rf dist',
      'open_keychain',
      'read_secrets',
      'signing=(KEPLER_TEAM_ID="$KEPLER_TEAM_ID" KEPLER_SIGN_IDENTITY="$KEPLER_SIGN_IDENTITY" APPLE_API_KEY="$work/notary.p8"',
      '  APPLE_API_KEY_ID="$APPLE_API_KEY_ID" APPLE_API_ISSUER="$APPLE_API_ISSUER")',
      'export KEPLER_RELEASE=1 KEPLER_RELEASE_REPO="$repo"',
      'env "${signing[@]}" node scripts/sign.cjs "$app"',
      'close_keychain',
      'pnpm exec electron-builder --mac --arm64 --prepackaged "$app" --publish never',
      'open_keychain',
      'env "${signing[@]}" node scripts/release-dmg.mjs',
      'close_keychain',
    ]);
  });

  it('gives the signing values only to the steps that sign and notarize', () => {
    const names = ['KEPLER_TEAM_ID', 'KEPLER_SIGN_IDENTITY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];
    expect(sh).toContain(`secrets=(${names.join(' ')})`);
    expect(line(/^unset "\$\{secrets\[@\]\}" APPLE_API_KEY$/)).toBeGreaterThan(-1);
    expect(line(/^unset /)).toBeLessThan(line(/^read_secrets\(\) \{$/));
    expect(sh).toContain('printf -v "$name" %s "$value"');
    expect(sh).not.toMatch(/export "\$name|export (KEPLER_TEAM_ID|KEPLER_SIGN_IDENTITY|APPLE_)/);
    expect(sh.split('\n').filter((l) => l.includes('"${signing[@]}"'))).toEqual([
      'env "${signing[@]}" node scripts/sign.cjs "$app"',
      'env "${signing[@]}" node scripts/release-dmg.mjs',
    ]);
    const check = sh.slice(sh.indexOf('if [ "$tag" = --check ]; then'));
    expect(check.split('\n').slice(1, 3)).toEqual(['  open_keychain', '  read_secrets']);
  });

  it('never puts the release keychain password on a command line, in an environment or in the output', () => {
    expect(sh).toMatch(/^set \+ax$/m);
    expect(sh.match(/\$password/g)).toEqual(['$password', '$password']);
    expect(sh).toContain(`printf 'unlock-keychain -p %s "%s"\\n' "$password" "$kc" | security -i > /dev/null 2>&1 ||`);
    expect(sh).not.toMatch(/unlock-keychain -p "|create-keychain -p|-k "\$|export password|echo "\$password/);
  });

  it('checks the team, notarization and fuses of the app, the zip and the dmg before attaching them to a draft', () => {
    const upload = line(/^gh release upload /);
    for (const check of [/codesign --verify --deep --strict/, /xcrun stapler validate "\$bundle"/, /xcrun stapler validate dist\/\*\.dmg/, /TeamIdentifier/, /fuses\.mjs .* --asar-integrity/]) {
      const at = line(check);
      expect(at).toBeGreaterThan(line(/^node scripts\/release-dmg\.mjs$/));
      expect(at).toBeLessThan(upload);
    }
    expect(sh).toMatch(/for bundle in "\$app" "\$zipped"; do/);
    expect(line(/^assert_draft$/)).toBeLessThan(upload);
    expect(sh.split('\n')[upload]).toBe('gh release upload "$tag" -R "$repo" --clobber dist/*.dmg dist/*-mac.zip dist/*-mac.zip.blockmap dist/latest-mac.yml');
    expect(sh).not.toMatch(/gh release edit|--draft=false|gh release create/);
  });
});

// The check runs in bash against a throwaway git repository, which this needs git and bash for.
describe.skipIf(process.platform === 'win32')('release-mac.sh, before it signs a tag', () => {
  const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');
  const gate = sh.slice(sh.indexOf('release_paths=('), sh.indexOf('\n}\n', sh.indexOf('check_release_paths() {')) + 3);
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A repository tagged v0.1.0, then a commit that applies change, and what the check says about that commit. */
  function check(change: (dir: string) => void, env: (sha: string) => Record<string, string> = () => ({}), tagged = true) {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'kepler-release-paths-'));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Mara', '-c', 'user.email=mara@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'package.json'), '{\n  "name": "kepler",\n  "version": "0.1.0",\n  "private": true\n}\n');
    writeFileSync(join(dir, 'scripts', 'sign.cjs'), 'sign\n');
    writeFileSync(join(dir, 'README.md'), 'kepler\n');
    git('add', '.');
    git('commit', '-qm', 'first');
    if (tagged) git('tag', 'v0.1.0');
    change(dir);
    git('add', '.');
    git('commit', '-qm', 'second');
    const sha = git('rev-parse', 'HEAD');
    const script = `set -euo pipefail\nfail() { echo "release-mac: $*" >&2; exit 1; }\ntag=v0.1.1\nsha=${sha}\n${gate}\ncheck_release_paths\necho passed\n`;
    const res = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', input: '', env: { ...process.env, KEPLER_RELEASE_PATHS_OK: '', ...env(sha) } });
    return { ...res, sha };
  }
  const bump = (dir: string) => writeFileSync(join(dir, 'package.json'), '{\n  "name": "kepler",\n  "version": "0.1.1",\n  "private": true\n}\n');

  it('lets a release through that changes only the version and paths that do not decide signing', () => {
    const res = check((dir) => {
      bump(dir);
      writeFileSync(join(dir, 'README.md'), 'kepler, changed\n');
    });
    expect(res.stdout).toBe('passed\n');
    expect(res.status).toBe(0);
  });

  it('stops unattended when a release-critical path changed, naming it', () => {
    const res = check((dir) => {
      bump(dir);
      writeFileSync(join(dir, 'scripts', 'sign.cjs'), 'sign differently\n');
      writeFileSync(join(dir, '.pnpmfile.cjs'), 'module.exports = {};\n');
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe(
      `release-mac: stopped before signing v0.1.1: release-critical paths changed since v0.1.0 (.pnpmfile.cjs, scripts/sign.cjs). Read them, then run again with KEPLER_RELEASE_PATHS_OK=${res.sha} to sign v0.1.1.\n`,
    );
  });

  it('stops for any change to package.json but its version', () => {
    const res = check((dir) => writeFileSync(join(dir, 'package.json'), '{\n  "name": "kepler",\n  "version": "0.1.1",\n  "private": true,\n  "pnpm": {}\n}\n'));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('release-critical paths changed since v0.1.0 (package.json). Read them');
  });

  it('goes on once KEPLER_RELEASE_PATHS_OK names this commit, and only this one', () => {
    const change = (dir: string) => writeFileSync(join(dir, 'scripts', 'sign.cjs'), 'sign differently\n');
    expect(check(change, () => ({ KEPLER_RELEASE_PATHS_OK: 'b'.repeat(40) })).status).toBe(1);
    const res = check(change, (sha) => ({ KEPLER_RELEASE_PATHS_OK: sha }));
    expect(res.stdout).toBe('passed\n');
    expect(res.status).toBe(0);
  });

  it('stops when there is no earlier release to compare with', () => {
    const res = check(bump, undefined, false);
    expect(res.status).toBe(1);
    expect(res.stderr).toBe(
      `release-mac: stopped before signing v0.1.1: there is no earlier v* tag to compare its release-critical paths with. Read them, then run again with KEPLER_RELEASE_PATHS_OK=${res.sha} to sign v0.1.1.\n`,
    );
  });

  it('runs before anything is installed or downloaded', () => {
    const at = sh.indexOf('\ncheck_release_paths\n');
    expect(at).toBeGreaterThan(sh.indexOf('fail "this checkout has changes.'));
    expect(at).toBeLessThan(sh.indexOf('gh run download'));
    expect(at).toBeLessThan(sh.indexOf('pnpm install'));
  });
});

// The keychain steps run in bash against a stand-in security that keeps the keychain's state in files, so they need bash.
describe.skipIf(process.platform === 'win32')('release-mac.sh, the release keychain', () => {
  const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');
  const block = sh.slice(sh.indexOf('secrets=('), sh.indexOf('\n}\n', sh.indexOf('read_secrets() {')) + 3);
  const PASSWORD = 'a1'.repeat(32);
  const P8 = '-----BEGIN PRIVATE KEY-----\nnot a real key\n-----END PRIVATE KEY-----\n';
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Runs open, sign, close, open and then ending, against a release keychain that starts locked, and what it left behind. */
  function run(ending: string, { stored = PASSWORD as string | null, terminal = false } = {}) {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'kepler-release-keychain-'));
    dirs.push(dir);
    const home = join(dir, 'home');
    const state = join(dir, 'state');
    const bin = join(dir, 'bin');
    const kc = join(home, 'Library', 'Keychains', 'kepler-release.keychain-db');
    const login = join(home, 'Library', 'Keychains', 'login.keychain-db');
    for (const d of [join(home, 'Library', 'Keychains'), join(state, 'items'), bin]) mkdirSync(d, { recursive: true });
    writeFileSync(kc, '');
    writeFileSync(join(state, 'password'), PASSWORD);
    if (stored !== null) writeFileSync(join(state, 'unlock'), stored);
    writeFileSync(join(state, 'locked'), '');
    writeFileSync(join(state, 'list'), `${login}\n/Library/Keychains/Shared.keychain\n`);
    const items = { KEPLER_TEAM_ID: 'RELEASE123', KEPLER_SIGN_IDENTITY: `Developer ID Application: Example Inc (RELEASE123)`, APPLE_API_KEY_ID: 'KEY1234567', APPLE_API_ISSUER: 'issuer-uuid', APPLE_API_KEY_P8: Buffer.from(P8).toString('base64') };
    for (const [name, value] of Object.entries(items)) writeFileSync(join(state, 'items', name), value);
    writeFileSync(
      join(bin, 'security'),
      `#!/usr/bin/env bash
S=${JSON.stringify(state)}
printf '%s\\n' "$*" >> "$S/calls.log"
env >> "$S/env.log"
last=\${!#}
case "$1" in
  -i)
    while IFS= read -r l; do
      printf '%s\\n' "$l" >> "$S/stdin.log"
      read -r cmd flag pw path <<< "$l"
      [ "$cmd $flag" = "unlock-keychain -p" ] && [ "$pw" = "$(cat "$S/password")" ] && [ "$path" = \\"${kc}\\" ] || exit 51
      rm -f "$S/locked"
    done ;;
  find-generic-password)
    if [ "$3" = kepler-release-unlock ]; then [ "$last" = ${JSON.stringify(login)} ] && [ -f "$S/unlock" ] && cat "$S/unlock" && echo || exit 44
    else [ "$last" = ${JSON.stringify(kc)} ] && [ ! -f "$S/locked" ] && [ -f "$S/items/$5" ] && cat "$S/items/$5" && echo || exit 44; fi ;;
  show-keychain-info) [ ! -f "$S/locked" ] || exit 51; echo "Keychain \\"$2\\" lock-on-sleep timeout=1800s" >&2 ;;
  list-keychains)
    if [ "$4" = -s ]; then shift 4; printf '%s\\n' "$@" > "$S/list"; else sed 's/.*/    "&"/' "$S/list"; fi ;;
  lock-keychain) touch "$S/locked" ;;
  unlock-keychain) [ "$2" = ${JSON.stringify(kc)} ] && rm -f "$S/locked" || exit 51 ;;
  *) exit 2 ;;
esac
`,
    );
    chmodSync(join(bin, 'security'), 0o755);
    const script = `set -euo pipefail
${block}
${terminal ? 'at_terminal() { true; }' : ''}
echo "work $work"
open_keychain
read_secrets
signing=(KEPLER_TEAM_ID="$KEPLER_TEAM_ID" KEPLER_SIGN_IDENTITY="$KEPLER_SIGN_IDENTITY" APPLE_API_KEY="$work/notary.p8"
  APPLE_API_KEY_ID="$APPLE_API_KEY_ID" APPLE_API_ISSUER="$APPLE_API_ISSUER")
env "\${signing[@]}" bash -c 'env > "$0/child.env"; cat "$APPLE_API_KEY" > "$0/child.p8"; printf "%s\\n" "$(cat "$0/list")" > "$0/child.list"' ${JSON.stringify(state)}
close_keychain
[ -f ${JSON.stringify(join(state, 'locked'))} ] && echo "between: locked" || echo "between: unlocked"
open_keychain
${ending}
echo "after: ${ending}"
`;
    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: home, USER: 'mara', KEPLER_SIGN_IDENTITY: 'from the shell', APPLE_API_KEY: '/tmp/AuthKey.p8' },
    });
    const read = (name: string) => {
      try {
        return readFileSync(join(state, name), 'utf8');
      } catch {
        return '';
      }
    };
    const work = /^work (.*)$/m.exec(res.stdout)?.[1] ?? '';
    return { ...res, read, work, kc, login, locked: existsSync(join(state, 'locked')), list: read('list') };
  }

  const settled = (r: ReturnType<typeof run>) => {
    expect(r.locked).toBe(true);
    expect(r.list).toBe(`${r.login}\n/Library/Keychains/Shared.keychain\n`);
    expect(r.work).not.toBe('');
    expect(existsSync(r.work)).toBe(false);
    for (const log of ['calls.log', 'env.log', 'child.env']) expect(r.read(log)).not.toContain(PASSWORD);
    expect(r.stdout + r.stderr).not.toContain(PASSWORD);
  };

  it('unlocks with the stored password on stdin only, signs from the search list, and locks between and after the steps', () => {
    const r = run('close_keychain');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('between: locked\n');
    expect(r.stdout).toContain('after: close_keychain\n');
    settled(r);
    expect(r.read('stdin.log')).toBe(`unlock-keychain -p ${PASSWORD} "${r.kc}"\n`.repeat(2));
    expect(r.read('child.list')).toBe(`${r.login}\n/Library/Keychains/Shared.keychain\n${r.kc}\n`);
    expect(r.read('child.p8')).toBe(P8);
    const child = r.read('child.env');
    expect(child).toContain(`APPLE_API_KEY=${r.work}/notary.p8\n`);
    expect(child).toContain('KEPLER_SIGN_IDENTITY=Developer ID Application: Example Inc (RELEASE123)\n');
    expect(r.read('calls.log').split('\n').filter((l) => l.startsWith('lock-keychain'))).toEqual([`lock-keychain ${r.kc}`, `lock-keychain ${r.kc}`]);
  });

  for (const [name, ending, status] of [
    ['a failed step', 'false', 1],
    ['a stop', 'fail "stopped"', 1],
    ['an interrupt', 'kill -INT $$', 130],
    ['a terminate', 'kill -TERM $$', 143],
    ['a hangup', 'kill -HUP $$', 129],
    ['an exit', 'exit 0', 0],
  ] as const) {
    it(`locks it, takes it off the search list and deletes the notary key on ${name}`, () => {
      const r = run(ending);
      expect(r.status).toBe(status);
      expect(r.stdout).not.toContain('after:');
      settled(r);
    });
  }

  it('stops at once with no terminal when no password is stored, asking the locked keychain nothing', () => {
    const r = run('close_keychain', { stored: null });
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('release-mac: there is no kepler-release-unlock item, so the release keychain opens only with its password typed at a terminal. Run this at the Mac (docs/releasing.md, One-time setup).\n');
    expect(r.read('stdin.log')).toBe('');
    expect(r.read('calls.log').split('\n').filter((l) => l.endsWith(r.kc) && !l.startsWith('lock-keychain'))).toEqual([]);
    expect(r.read('child.env')).toBe('');
    settled(r);
  });

  it('asks for the password at a terminal when no password is stored, keeps the keychain open for the whole run, and locks it at the end', () => {
    const r = run('true', { stored: null, terminal: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('between: unlocked\n');
    expect(r.read('stdin.log')).toBe('');
    expect(r.read('calls.log').split('\n').filter((l) => l.startsWith('unlock-keychain'))).toEqual([`unlock-keychain ${r.kc}`]);
    expect(r.read('child.p8')).toBe(P8);
    settled(r);
  });

  it('stops when the stored password is not the keychain password, or not one it made', () => {
    const wrong = run('close_keychain', { stored: 'b2'.repeat(32) });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toBe("release-mac: the login keychain's kepler-release-unlock item doesn't unlock the release keychain (docs/releasing.md, One-time setup).\n");
    expect(wrong.read('child.env')).toBe('');
    settled(wrong);
    const odd = run('close_keychain', { stored: 'x -p y' });
    expect(odd.status).toBe(1);
    expect(odd.stderr).toContain("kepler-release-unlock item isn't 64 hex characters");
    expect(odd.read('stdin.log')).toBe('');
  });

  it('never asks the release keychain anything before it is unlocked, so macOS never shows a prompt', () => {
    expect(block).not.toContain('show-keychain-info');
    expect(block).not.toMatch(/unlock-keychain -u|security unlock-keychain "\$kc" *<|lock-on-sleep/);
  });

  it('runs the keychain steps on the bash every Mac ships, 3.2, without arrays that need 4', () => {
    expect(block).not.toMatch(/mapfile|readarray|declare -A|\$\{[a-z_]+,,\}|\$\{[a-z_]+\^\^\}/);
    expect(block).toContain('${others[@]+"${others[@]}"}');
  });
});

describe('release-mac.sh --build, what build:mac packages with', () => {
  const sh = readFileSync(join(import.meta.dirname, 'release-mac.sh'), 'utf8');
  const build = sh.slice(sh.indexOf('if [ "$tag" = --build ]; then'), sh.indexOf('\nfi\n', sh.indexOf('if [ "$tag" = --build ]; then')));
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));

  it('is what build:mac runs after building', () => {
    expect(pkg.scripts['build:mac']).toBe('pnpm build:electron && bash scripts/release-mac.sh --build');
  });

  it('opens the release keychain for codesign alone, only for a Developer ID no other keychain holds, and never for a release', () => {
    expect(build).toContain('[ "${KEPLER_RELEASE:-}" != 1 ] || fail');
    expect(build).toContain('open_keychain codesign');
    expect(build).toContain('! security find-identity -p codesigning | grep -qF');
    expect(build).not.toMatch(/read_secrets|notary|signing\[@\]|security find-identity[^|]*\$kc/);
    expect(build.split('\n').filter((l) => l.includes('electron-builder'))).toEqual([
      '    env "${build_env[@]}" pnpm exec electron-builder --mac --arm64',
      '    env "${build_env[@]}" pnpm exec electron-builder --mac --arm64',
    ]);
    expect(build).toMatch(/exit 0$/);
    expect(sh.indexOf('if [ "$tag" = --build ]; then')).toBeLessThan(sh.indexOf('gh run download'));
  });

  it('writes no notary key when opened for codesign alone', () => {
    const open = sh.slice(sh.indexOf('open_keychain() {'), sh.indexOf('\n}\n', sh.indexOf('open_keychain() {')));
    expect(open.indexOf('[ "${1:-}" != codesign ] || return 0')).toBeGreaterThan(-1);
    expect(open.indexOf('[ "${1:-}" != codesign ] || return 0')).toBeLessThan(open.indexOf('notary.p8'));
  });
});

describe('electron-builder config', () => {
  const load = (env: Record<string, string>) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    for (const id of [require.resolve('../electron-builder.cjs'), require.resolve('./buildConfig.cjs')]) delete require.cache[id];
    try {
      return require('../electron-builder.cjs');
    } finally {
      for (const key of Object.keys(env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  };

  it('keeps the Mac on the latest channel', () => {
    const config = load({ KEPLER_RELEASE: '1', KEPLER_RELEASE_REPO: 'firecrawl/yoji' });
    expect(config.publish).toEqual({ provider: 'github', owner: 'firecrawl', repo: 'yoji', releaseType: 'release' });
    expect(config.mac.publish).toBeUndefined();
  });

  it('gives the unsigned Windows and Linux builds no publish target, so they never update', () => {
    const config = load({ KEPLER_RELEASE: '1' });
    expect(config.win.publish).toBeNull();
    expect(config.linux.publish).toBeNull();
  });

  it('publishes nothing outside a release', () => {
    const config = load({ KEPLER_RELEASE: '' });
    expect(config.publish).toBeNull();
    expect(config.linux.publish).toBeNull();
  });

  it('has what a deb needs and associates Markdown on Windows and Linux only', () => {
    const config = load({});
    const pkg = require('../package.json');
    expect(pkg.homepage).toMatch(/^https:\/\//);
    expect(pkg.desktopName).toBe(`${pkg.name}.desktop`);
    expect(config.linux.maintainer).toMatch(/^.+ <.+@.+>$/);
    for (const os of ['win', 'linux']) expect(config[os].fileAssociations.map((a: { ext: string }) => a.ext)).toEqual(['md', 'markdown']);
    expect(config.fileAssociations).toBeUndefined();
    expect(config.mac.fileAssociations).toBeUndefined();
  });

  it('excludes renderer bundles and keeps the updater and desktop API runtime dependencies', () => {
    const files: string[] = load({}).files;
    const left = files.find((f) => f.startsWith('!node_modules/{'))!.slice('!node_modules/{'.length, -'}{,/**/*}'.length).split(',');
    for (const name of ['@tiptap/core', 'prosemirror-view', 'heic-to', 'lucide-react', 'marked', 'pdfjs-dist']) expect(left).toContain(name);
    for (const name of ['electron-updater', 'builder-util-runtime', 'fs-extra', 'js-yaml', 'semver', 'express', 'router', '@babel/parser', '@babel/types']) expect(left).not.toContain(name);
    expect(files).toContain('!**/*.map');
  });

  it('keeps every production dependency imported by the desktop and its API', () => {
    const root = join(import.meta.dirname, '..');
    const deps = Object.keys(require('../package.json').dependencies);
    const imported = new Set<string>();
    for (const dir of ['src/main', 'src/preload', 'src/shared']) {
      for (const file of readdirSync(join(root, dir), { recursive: true }) as string[]) {
        if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
        for (const [, spec] of readFileSync(join(root, dir, file), 'utf8').matchAll(/(?:from |import\()'([^'.][^']*)'/g)) {
          const name = deps.find((d) => spec === d || spec.startsWith(`${d}/`));
          if (name) imported.add(name);
        }
      }
    }
    expect([...imported].sort()).toEqual(['electron-updater', 'express', 'node-pty']);
  });
});
