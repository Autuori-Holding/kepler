// The last synced commit's gate, which every sync also passes (ossSync.mjs). A commit runs the leak gate, denylist and
// EXCLUDED list it carries, so one commit could loosen the gate and add a leak it no longer catches. The sync therefore
// also checks the export against the denylist and EXCLUDED list of the private commit public main last came from.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXCLUDED } from './ossPaths.mjs';

/** A file's text at a private commit, by its path relative to root (kepler/). */
const showAt = (root, commit, path) => execFileSync('git', ['show', `${commit}:./${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });

/** The entries of EXCLUDED in scripts/ossPaths.mjs at commit that current no longer has. It throws when it can't read them. */
export function droppedExclusions(root, commit, current = EXCLUDED) {
  const list = /export const EXCLUDED = \[([^\]]*)\]/.exec(showAt(root, commit, 'scripts/ossPaths.mjs'))?.[1];
  if (list == null) throw new Error(`scripts/ossPaths.mjs at ${commit.slice(0, 12)} has no EXCLUDED list`);
  return [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((x) => !current.includes(x));
}

/** Writes private/leakcheck/denylist.json as it was at commit into dir, and gives its path. It throws when there is none. */
export function denylistAt(root, commit, dir) {
  const path = join(dir, `denylist-${commit.slice(0, 12)}.json`);
  writeFileSync(path, showAt(root, commit, 'private/leakcheck/denylist.json'));
  return path;
}
