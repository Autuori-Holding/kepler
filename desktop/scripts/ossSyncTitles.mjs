// The body of a "Sync from <sha>" pull request on firecrawl/yoji (ossSync.mjs): the titles of the private commits it
// carries, each with its tracker codes and pull request numbers taken out, minus any title the leak gate flags.
// A commit that changes only paths the export leaves out (ossPaths.mjs EXCLUDED) is never listed, and a leak gate
// that doesn't give a clear answer stops the sync instead of letting an unchecked title through.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXCLUDED } from './ossPaths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// A tracker code: PREFIX-123 in capitals, or in any case as letters then a dash and two or more digits (orb-47), or
// three or more digits with no dash (orb5280, ORB_123). utf-8, Apache-2.0, MP4 and H264 stay.
const CODE = String.raw`(?:[A-Z][A-Z0-9]{1,7}-\d+|[A-Za-z]{2,7}(?:-\d{2,}|_?\d{3,}))`;
const REF = String.raw`(?:#\d+|${CODE})`;

/**
 * The private commit a public main commit came from, as its message names it, or null. A sync pull request squash-merges
 * as "Sync from <sha>" or, when GitHub takes the title from its one commit, "Export kepler from <sha>"; the first import
 * is "Import kepler from <sha>".
 */
export function syncedFrom(message) {
  return /^(?:Sync|Export kepler|Import kepler) from ([0-9a-f]{7,40})\b/m.exec(message)?.[1] ?? null;
}

/** A commit title without tracker codes (CODE) or pull request numbers (#123), and without the punctuation they leave. */
export function cleanTitle(title) {
  return title
    .replace(new RegExp(String.raw`\s*\(\s*${REF}(?:\s*[,;&/]\s*${REF})*\s*\)`, 'g'), '')
    .replace(new RegExp(String.raw`\b${CODE}\b:?`, 'g'), '')
    .replace(/(^|[^\w&/])#\d+\b/g, '$1')
    .replace(/\s*\(\s*[,;&/]?\s*\)/g, '')
    .replace(/\(\s*[,;&/]\s*/g, '(')
    .replace(/\s*[,;&/]\s*\)/g, ')')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;:]+|[\s,;:]+$/g, '');
}

/**
 * The cleaned titles of the commits after `from` up to `sha` (the last 50 without `from`) that change a file the
 * export publishes, oldest first. `top` is the private repo's root, where kepler/ lives.
 */
export function syncTitles(top, from, sha) {
  const range = from ? [`${from}..${sha}`] : ['-n', '50', sha];
  const paths = ['kepler/', ...EXCLUDED.map((x) => `:(exclude)kepler/${x}`)];
  return execFileSync('git', ['log', '--reverse', '--no-merges', '--format=%s', ...range, '--', ...paths], { cwd: top, encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\n')
    .map(cleanTitle)
    .filter(Boolean);
}

/** The strict leak gate over dir, with this commit's denylist or the one at the path denylist names. */
export const leakGate = (dir, denylist) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'leakcheck.mjs'), '--dir', dir, ...(denylist ? ['--denylist', denylist] : [])], { encoding: 'utf8' });

/**
 * The indexes of the titles the strict leak gate flags. It throws when the gate gives no clear answer: any exit but 0
 * (clean) or 1 with the flagged lines of titles.txt named, such as gitleaks missing or the gate crashing.
 */
export function flaggedTitles(titles, gate = leakGate) {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-sync-titles-'));
  try {
    writeFileSync(join(dir, 'titles.txt'), titles.join('\n'));
    const res = gate(dir);
    if (res.status === 0) return new Set();
    const lines = [...String(res.stderr ?? '').matchAll(/titles\.txt:([\d,]+)/g)].flatMap((m) => m[1].split(',').map((n) => Number(n) - 1));
    if (res.status !== 1 || !lines.length) throw new Error(`the leak gate couldn't check the commit titles (exit ${res.status ?? res.signal ?? 'none'})`);
    return new Set(lines);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
