// Reads the Electron fuses of a packed kepler binary and fails unless they're the ones scripts/sign.cjs sets: no
// RunAsNode, no NODE_OPTIONS, no --inspect, cookies encrypted, the app loads only from its asar, and file:// pages get
// no extra privileges. release.yml's Verify steps run it on the signed Mac app (its Electron Framework, where macOS
// keeps the fuse wire) and on the Windows and Linux previews, so no release build can ship with the fuses off.
//
//   node scripts/fuses.mjs <kepler binary> [--asar-integrity]
//
// --asar-integrity also requires embedded asar integrity validation, which Electron supports on macOS and Windows only.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
// Electron's FuseV1Options, in wire order.
export const FUSES = [
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
];

/** Each fuse's state in the binary: '0' off, '1' on, 'r' removed. */
export function readFuses(binary) {
  const at = binary.indexOf(SENTINEL);
  if (at < 0) throw new Error('no Electron fuse wire in this file');
  if (binary.indexOf(SENTINEL, at + 1) >= 0) throw new Error('more than one Electron fuse wire in this file');
  const version = binary[at + SENTINEL.length];
  if (version !== 1) throw new Error(`fuse wire version ${version}, expected 1`);
  const length = binary[at + SENTINEL.length + 1];
  const wire = binary.subarray(at + SENTINEL.length + 2, at + SENTINEL.length + 2 + length);
  return Object.fromEntries(FUSES.slice(0, length).map((name, i) => [name, String.fromCharCode(wire[i])]));
}

/** What's wrong with these fuses for a release, one line per fuse. */
export function fuseProblems(fuses, asarIntegrity) {
  const want = {
    RunAsNode: '0',
    EnableCookieEncryption: '1',
    EnableNodeOptionsEnvironmentVariable: '0',
    EnableNodeCliInspectArguments: '0',
    OnlyLoadAppFromAsar: '1',
    GrantFileProtocolExtraPrivileges: '0',
    ...(asarIntegrity ? { EnableEmbeddedAsarIntegrityValidation: '1' } : {}),
  };
  const state = { 0: 'off', 1: 'on', r: 'removed' };
  return Object.entries(want)
    .filter(([name, value]) => fuses[name] !== value)
    .map(([name, value]) => `${name} is ${state[fuses[name]] ?? 'missing'}, expected ${state[value]}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [file, flag] = process.argv.slice(2);
  if (!file) {
    console.error('usage: node scripts/fuses.mjs <kepler binary> [--asar-integrity]');
    process.exit(2);
  }
  const problems = fuseProblems(readFuses(readFileSync(file)), flag === '--asar-integrity');
  for (const p of problems) console.error(`::error::${file}: ${p} (scripts/sign.cjs sets the release fuses).`);
  if (problems.length) process.exit(1);
  console.log(`${file}: release fuses set`);
}
