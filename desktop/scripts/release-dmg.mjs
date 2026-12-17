#!/usr/bin/env node
// Release step after `electron-builder --mac --publish never` (scripts/release-mac.sh): signs the dmg with the
// Developer ID, notarizes and staples it, then rewrites the dmg's size and sha512 in dist/latest-mac.yml, which
// electron-builder computed before the dmg changed. Updates download the zip, whose app sign.cjs already notarized;
// the dmg is what people download by hand, so it is notarized as a whole too.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** latest-mac.yml with the entry for `file` given a new sha512 and size, and no stale block map size. */
export function withFile(yml, file, sha512, size) {
  const lines = yml.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- url: ${file}`);
  if (at < 0) throw new Error(`latest-mac.yml has no entry for ${file}`);
  const indent = lines[at].indexOf('-') + 2;
  let end = at + 1;
  while (end < lines.length && lines[end].startsWith(' '.repeat(indent)) && !lines[end].trimStart().startsWith('- ')) end++;
  const entry = lines.slice(at + 1, end).filter((l) => !/^\s*(sha512|size|blockMapSize):/.test(l));
  const pad = ' '.repeat(indent);
  return [...lines.slice(0, at + 1), `${pad}sha512: ${sha512}`, `${pad}size: ${size}`, ...entry, ...lines.slice(end)].join('\n');
}

function main() {
  const { KEPLER_SIGN_IDENTITY, APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER } = process.env;
  if (!KEPLER_SIGN_IDENTITY || !APPLE_API_KEY || !APPLE_API_KEY_ID || !APPLE_API_ISSUER) {
    throw new Error('release-dmg needs KEPLER_SIGN_IDENTITY, APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER.');
  }
  const dist = join(import.meta.dirname, '..', 'dist');
  const dmgs = readdirSync(dist).filter((f) => f.endsWith('.dmg'));
  if (dmgs.length !== 1) throw new Error(`expected one dmg in dist/, found ${dmgs.length}`);
  const name = dmgs[0];
  const dmg = join(dist, name);
  const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
  run('codesign', ['--force', '--sign', KEPLER_SIGN_IDENTITY, '--timestamp', dmg]);
  run('xcrun', ['notarytool', 'submit', dmg, '--key', APPLE_API_KEY, '--key-id', APPLE_API_KEY_ID, '--issuer', APPLE_API_ISSUER, '--wait']);
  run('xcrun', ['stapler', 'staple', dmg]);
  run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose', dmg]);
  const sha512 = createHash('sha512').update(readFileSync(dmg)).digest('base64');
  const feed = join(dist, 'latest-mac.yml');
  writeFileSync(feed, withFile(readFileSync(feed, 'utf8'), name, sha512, statSync(dmg).size));
  rmSync(`${dmg}.blockmap`, { force: true });
  console.log(`release-dmg: ${name} signed, notarized and stapled; latest-mac.yml updated.`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
