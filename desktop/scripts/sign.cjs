// Flips Kepler's Electron fuses on every platform (fusesFor below), then, on a Mac, signs the packed app with the configured Developer ID
// certificate (scripts/buildConfig.cjs) and hardened runtime. Falls back to the local signing
// identity, then ad-hoc, on machines without it. With APPLE_API_KEY (the path to an App Store
// Connect API key), APPLE_API_KEY_ID and APPLE_API_ISSUER set, it then notarizes the app and
// staples the ticket, before electron-builder packs the dmg and zip around it.
//
// A release build (KEPLER_RELEASE=1) is left unsigned here: the release workflow builds it with no signing keys, then
// scripts/release-mac.sh runs `node scripts/sign.cjs <app>` on the maintainer's Mac, which signs only as the team in
// KEPLER_TEAM_ID, checks the signature's team, and notarizes (signRelease below).
//
// The fuses are flipped here rather than through electron-builder's electronFuses option,
// because electron-builder flips those after afterPack and would break this signature.
//
// A Developer ID signature enables the hardened runtime, and under it V8 cannot
// reserve its JIT code range unless the process has com.apple.security.cs.allow-jit.
// Those entitlements are per process, not inherited, so the app and every helper
// executable need them. codesign --deep does not do that: it re-signs nested code
// without the entitlements file, which is how the installed app shipped with none
// and aborted at startup with "Failed to reserve virtual memory for CodeRange".
const { execFileSync, spawnSync } = require('node:child_process');
const { notarize } = require('@electron/notarize');
const { lstatSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { RELEASE_APP_ID, privateBuild, release, signIdentity, teamId } = require('./buildConfig.cjs');

const MACHO_MAGIC = new Set([0xfeedfacf, 0xcefaedfe, 0xcafebabe, 0xbebafeca]);

exports.default = async function sign(context) {
  await context.packager.addElectronFuses(context, await context.packager.generateFuseConfig(fusesFor(context.electronPlatformName)));
  if (context.electronPlatformName !== 'darwin') return;
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (release) {
    console.log("  • leaving the release build unsigned for the maintainer's Mac to sign (scripts/release-mac.sh)");
    return;
  }
  let identity = '-';
  if (signIdentity && hasIdentity(signIdentity)) identity = signIdentity;
  else if (hasIdentity('kepler Local Signing')) identity = 'kepler Local Signing';
  console.log(`  • signing kepler (${context.packager.appInfo.id}) with ${identity === '-' ? 'an ad-hoc signature' : `"${identity}"`}`);
  const notary = notaryKey();
  if (!identity.startsWith('Developer ID Application:')) {
    if (notary) throw new Error(`Notarizing needs a Developer ID certificate in the keychain, and ${signIdentity ? `"${signIdentity}" isn't there` : 'KEPLER_SIGN_IDENTITY is not set'}.`);
    execFileSync('codesign', ['--force', '--deep', '--sign', identity, app], { stdio: 'inherit' });
    return;
  }
  signDeveloperId(app, identity);
  if (!notary) return;
  console.log('  • notarizing kepler with notarytool and stapling the ticket');
  await notarize({ appPath: app, ...notary });
};

/**
 * The fuses every build ships with, on every platform: no ELECTRON_RUN_AS_NODE, NODE_OPTIONS or --inspect, cookies
 * encrypted on disk with the OS key safeStorage uses, the app loads only from app.asar, and a file:// page gets no more
 * than a browser gives it (Kepler's own page loads from app://, src/main/appProtocol.ts). Electron validates app.asar against the integrity hash electron-builder embeds on macOS
 * (Info.plist) and Windows (an exe resource) only. Linux has no embedded asar integrity, so a Linux build's app.asar is
 * protected by the install folder's permissions alone, and the fuse stays off there because Electron ignores it.
 */
function fusesFor(platform) {
  return {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
    enableEmbeddedAsarIntegrityValidation: platform === 'darwin' || platform === 'win32',
  };
}
exports.fusesFor = fusesFor;

const teamIn = (identity) => /\(([A-Z0-9]{10})\)$/.exec(identity || '')?.[1] || '';

/** Why a release build can't be signed with this app id, identity and team, or null when it can. */
function releaseProblem({ appId, identity, teamId, privateBuild }) {
  if (appId !== RELEASE_APP_ID) return `Releases ship as ${RELEASE_APP_ID}, and this app is ${appId || 'unnamed'}.`;
  if (!/^[A-Z0-9]{10}$/.test(teamId)) return 'Set KEPLER_TEAM_ID to the 10-character Apple team id that signs releases.';
  if (!identity.startsWith('Developer ID Application: ')) return 'KEPLER_SIGN_IDENTITY must be a Developer ID Application identity.';
  if (teamIn(identity) !== teamId) return `KEPLER_SIGN_IDENTITY "${identity}" isn't on team KEPLER_TEAM_ID (${teamId}).`;
  if (teamIn(privateBuild.signIdentity) === teamId) return `Team ${teamId} signs this repo's private builds (private/build.json). Releases need their own team.`;
  return null;
}
exports.releaseProblem = releaseProblem;

/**
 * Signs, checks and notarizes a release build that the release workflow's build job packed, on the maintainer's Mac
 * (scripts/release-mac.sh): `KEPLER_RELEASE=1 node scripts/sign.cjs <app>`. It signs only as KEPLER_SIGN_IDENTITY on team KEPLER_TEAM_ID, and
 * refuses to notarize unless codesign then reports that team.
 */
async function signRelease(app) {
  if (!release) throw new Error('node scripts/sign.cjs <app> signs official releases only, with KEPLER_RELEASE=1.');
  if (!app) throw new Error('usage: node scripts/sign.cjs <path to kepler.app>');
  const appId = execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
  const problem = releaseProblem({ appId, identity: signIdentity, teamId, privateBuild });
  if (problem) throw new Error(problem);
  if (!hasIdentity(signIdentity)) throw new Error(`"${signIdentity}" isn't in the keychain.`);
  const notary = notaryKey();
  if (!notary) throw new Error('Releases are notarized: set APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER.');
  console.log(`  • signing the kepler release (${appId}) with "${signIdentity}"`);
  signDeveloperId(app, signIdentity);
  const details = spawnSync('codesign', ['-dv', '--verbose=2', app], { encoding: 'utf8' });
  const signedBy = /^TeamIdentifier=(.*)$/m.exec(`${details.stdout}\n${details.stderr}`)?.[1] || 'none';
  if (signedBy !== teamId) throw new Error(`codesign reports team ${signedBy}, not KEPLER_TEAM_ID (${teamId}). Not notarizing.`);
  console.log('  • notarizing the kepler release with notarytool and stapling the ticket');
  await notarize({ appPath: app, ...notary });
}

function hasIdentity(name) {
  try {
    return execFileSync('security', ['find-identity', '-p', 'codesigning'], { encoding: 'utf8' }).includes(`"${name}"`);
  } catch {
    return false;
  }
}

function signDeveloperId(app, identity) {
  // A Developer ID build keeps its sign-ins in the Keychain (src/main/config.ts). Its team ID
  // keeps the Keychain from asking again after each update, which an ad-hoc build cannot.
  writeFileSync(join(app, 'Contents', 'Resources', 'keychain'), '');
  const entitlements = join(__dirname, '..', 'resources', 'entitlements.mac.plist');
  const base = ['--force', '--sign', identity, '--options', 'runtime', '--timestamp'];
  // Inside out: a bundle must be signed after the binaries it contains.
  for (const target of signable(app)) {
    const flags = isExecutable(target) ? [...base, '--entitlements', entitlements] : base;
    execFileSync('codesign', [...flags, target], { stdio: 'inherit' });
  }
}

/** The App Store Connect API key notarytool signs in with, or null when this build isn't notarized. */
function notaryKey() {
  const { APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER } = process.env;
  if (!APPLE_API_KEY) return null;
  if (!APPLE_API_KEY_ID || !APPLE_API_ISSUER) throw new Error('APPLE_API_KEY needs APPLE_API_KEY_ID and APPLE_API_ISSUER to notarize.');
  return { appleApiKey: APPLE_API_KEY, appleApiKeyId: APPLE_API_KEY_ID, appleApiIssuer: APPLE_API_ISSUER };
}

function signable(app) {
  const targets = [];
  const visit = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      // Versions/A is a real directory of binaries; only the Current symlink is noise. Native binaries
      // unpacked from the asar (app.asar.unpacked/node_modules/...) and esbuild's binary in the setup backend
      // (Resources/backend/node_modules/@esbuild/<platform>/bin/esbuild) are signed like the rest.
      if (name === 'Current') continue;
      const path = join(dir, name);
      let info;
      try {
        info = lstatSync(path);
      } catch {
        continue;
      }
      // Framework Versions/Current points back at A; following it signs twice and loops.
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (!name.endsWith('.lproj')) visit(path);
        if (name.endsWith('.app') || name.endsWith('.framework')) targets.push(path);
        continue;
      }
      if (machO(path)) targets.push(path);
    }
  };
  visit(app);
  targets.push(app);
  return targets;
}

// .app bundles and MH_EXECUTE files run V8 or ship the main binary. Frameworks
// and dylibs are mapped in, so entitlements on them are rejected or ignored.
function isExecutable(path) {
  if (path.endsWith('.app')) return true;
  if (!machO(path)) return false;
  const buf = readFileSync(path);
  const le = buf.readUInt32LE(0);
  // Fat binaries are big-endian; a thin Mach-O header is little-endian on disk.
  const fat = le === 0xbebafeca;
  const header = fat ? 8 : 0;
  const type = fat ? buf.readUInt32BE(header + 12) : buf.readUInt32LE(header + 12);
  return type === 2;
}

function machO(path) {
  try {
    const buf = readFileSync(path);
    // Mach-O magic is little-endian on disk (0xfeedfacf reads as 0xcffaedfe big-endian).
    return buf.length >= 8 && (MACHO_MAGIC.has(buf.readUInt32BE(0)) || MACHO_MAGIC.has(buf.readUInt32LE(0)));
  } catch {
    return false;
  }
}

if (require.main === module) {
  signRelease(process.argv[2]).catch((e) => {
    console.error(`sign.cjs: ${e.message}`);
    process.exit(1);
  });
}
