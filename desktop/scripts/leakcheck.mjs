#!/usr/bin/env node
// pnpm leakcheck: the leak gate for the open-source export of kepler/.
//
// It scans the files the export would publish (tracked and new files under kepler/ that ossPaths.mjs publishes) with gitleaks and
// with the identifier denylist in private/leakcheck/denylist.json. Today's denylist hits are allowed per file and rule
// by private/leakcheck/baseline.json, so a change fails only when a file gains a hit. --strict ignores the baseline,
// which is how the export runs it. --update-baseline rewrites the baseline from the current tree. --dir <path> scans
// every file under another directory instead, such as an export (ossExport.mjs) or an imported patch (ossImport.mjs),
// always strictly.
//
// It fails on a file under kepler/ that ossPaths.mjs neither publishes nor leaves out, as the export does.
//
// Binary files (any file with a NUL byte, or one that starts like a format binaryText.mjs reads) get three checks. The
// denylist runs over the text they carry outside their pixels and samples: image metadata, video and audio tags, font
// tables, PDF strings, zip entries (binaryText.mjs). A binary in any other format fails, because its text can't be read.
// And every binary must be on private/leakcheck/binaries.json with the hash it had when a person last looked at it,
// because no scan can see what a screenshot shows; --review-binaries records the current ones after that look.
//
// Every line, and every piece of a binary's text, is matched as written and as leakText.mjs reads it: unescaped,
// folded to plain Latin letters with no invisible characters, with separators spaced or closed up, and with its base64
// and hex runs decoded, so a name spelled another way still fails.
//
// Output names the file, line and rule, never the matched text.
//
// A symlink is scanned as the path it points at, never followed. gitleaks runs with private/leakcheck/gitleaks.toml and
// ignores any .gitleaks.toml, .gitleaksignore or inline allow comment in the scanned tree, which the denylist flags instead.
// --denylist <file> reads the rules from another denylist, such as the last synced commit's (ossSync.mjs).
//
// In a public checkout (firecrawl/yoji, which has no private/) there is no denylist, baseline or binary review to read,
// so the gate runs gitleaks alone and says so.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryKind, binaryText } from './binaryText.mjs';
import { countHits } from './leakText.mjs';
import { privateCheckout, published, unlisted, unlistedProblem } from './ossPaths.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'private', 'leakcheck');
const BASELINE = join(CONFIG, 'baseline.json');
const BINARIES = join(CONFIG, 'binaries.json');

const args = process.argv.slice(2);
const dirAt = args.indexOf('--dir');
const DIR = dirAt < 0 ? null : resolve(args[dirAt + 1] ?? '.');
const denylistAt = args.indexOf('--denylist');
const DENYLIST = denylistAt < 0 ? join(CONFIG, 'denylist.json') : resolve(args[denylistAt + 1] ?? '');
const PUBLIC = !privateCheckout(ROOT);
const strict = args.includes('--strict') || !!DIR || PUBLIC;
const update = args.includes('--update-baseline') && !DIR;
const review = args.includes('--review-binaries') && !DIR;
if (PUBLIC && (args.includes('--update-baseline') || args.includes('--review-binaries'))) {
  console.log('leakcheck: skipped. The baseline and the binary review live in the private repository kepler is exported from.');
  process.exit(0);
}
if (PUBLIC) console.log('leakcheck: the identifier denylist and the binary review live in the private repository, so this checkout gets the gitleaks scan only.');
/** Where the files are read from: kepler/ itself, or the directory --dir names. */
const SCAN = DIR ?? ROOT;

const present = DIR
  ? walk(DIR)
  : execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '.'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter((f) => f && (existsSync(join(ROOT, f)) || isLink(join(ROOT, f))));
const unknownPaths = DIR || PUBLIC ? [] : unlisted(present);
const files = DIR || PUBLIC ? present : present.filter(published);

const denylist = PUBLIC ? { rules: [], paths: [] } : JSON.parse(readFileSync(DENYLIST, 'utf8'));
// A rule's skipFiles are files it doesn't read: licenses/THIRD_PARTY_LICENSES.txt is package authors' own copyright
// lines, contact emails included, written by pnpm notices and checked against a fresh run by notices.test.ts.
const rules = denylist.rules.map((r) => ({ id: r.id, re: new RegExp(r.pattern, `g${r.flags ?? ''}`), allow: r.allow ? new RegExp(r.allow, r.flags ?? '') : null, skip: new Set(r.skipFiles ?? []) }));
const notes = Object.fromEntries([...denylist.rules, ...denylist.paths].map((r) => [r.id, r.note]));

/** @type {{ file: string; line: number; rule: string; meta?: boolean }[]} */
const hits = [];
/** Every binary file, with its SHA-256. */
const binaries = {};
/** The binaries in a format binaryText.mjs doesn't read. */
const unreadable = [];
for (const file of files) {
  const denied = denylist.paths.find((p) => (p.pattern ? new RegExp(p.pattern, p.flags ?? '').test(file) : p.path === file));
  if (denied) hits.push({ file, line: 0, rule: denied.id });
  const buf = read(join(SCAN, file));
  if (buf.includes(0) || binaryKind(buf)) {
    binaries[file] = createHash('sha256').update(buf).digest('hex');
    if (!binaryKind(buf)) unreadable.push(file);
    for (const text of binaryText(buf)) for (const [rule, n] of Object.entries(countHits(rules, file, text))) for (let k = 0; k < n; k++) hits.push({ file, line: 0, rule, meta: true });
    continue;
  }
  buf.toString('utf8').split('\n').forEach((text, i) => {
    for (const [rule, n] of Object.entries(countHits(rules, file, text))) for (let k = 0; k < n; k++) hits.push({ file, line: i + 1, rule });
  });
}

const reviewed = existsSync(BINARIES) ? JSON.parse(readFileSync(BINARIES, 'utf8')) : {};
if (review) {
  const changed = Object.keys(binaries).filter((f) => reviewed[f] !== binaries[f]);
  const gone = Object.keys(reviewed).filter((f) => !(f in binaries));
  writeFileSync(BINARIES, `${JSON.stringify(Object.fromEntries(Object.keys(binaries).sort().map((f) => [f, binaries[f]])), null, 2)}\n`);
  console.log(`leakcheck: ${Object.keys(binaries).length} binary files recorded as reviewed${changed.length ? `, ${changed.length} of them new or changed:` : '.'}`);
  for (const f of changed) console.log(`  ${f}`);
  if (gone.length) console.log(`leakcheck: dropped ${gone.length} that no longer exist: ${gone.join(', ')}`);
  process.exit(0);
}
const unreviewed = PUBLIC ? [] : Object.keys(binaries).filter((f) => reviewed[f] !== binaries[f]);

const counts = {};
for (const h of hits) (counts[h.file] ??= {})[h.rule] = (counts[h.file][h.rule] ?? 0) + 1;

if (update) {
  const sorted = Object.fromEntries(Object.keys(counts).sort().map((f) => [f, Object.fromEntries(Object.entries(counts[f]).sort())]));
  writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`leakcheck: baseline rewritten with ${hits.length} denylist hits in ${Object.keys(counts).length} files.`);
  process.exit(0);
}

let failed = false;

if (unknownPaths.length) {
  failed = true;
  console.error(`leakcheck: ${unlistedProblem(unknownPaths)}`);
}

if (unreadable.length && !PUBLIC) {
  failed = true;
  console.error(`leakcheck: ${unreadable.length} binary file${unreadable.length === 1 ? ' is' : 's are'} in a format the gate can't read text from:`);
  for (const f of unreadable) console.error(`  ${f}`);
  console.error('Only the formats scripts/binaryText.mjs parses can ship: PNG, JPEG, GIF, RIFF (WebP, WAV), ICO, ICNS, MP4 and its');
  console.error('relatives, TTF, OTF, WOFF, WOFF2, PDF, zip and gzip. Convert the file to one of them, or teach binaryText.mjs the format.');
}

if (unreviewed.length) {
  failed = true;
  console.error(`leakcheck: ${unreviewed.length} binary file${unreviewed.length === 1 ? ' is' : 's are'} new, or changed since a person last reviewed ${unreviewed.length === 1 ? 'it' : 'them'} (private/leakcheck/binaries.json):`);
  for (const f of unreviewed) console.error(`  ${f}`);
  console.error('The gate reads a binary\'s metadata, not what it shows. Open each one and check that no real person, customer, account or internal');
  console.error('data is visible, then run pnpm leakcheck --review-binaries in the private repo and commit private/leakcheck/binaries.json.');
}

const leaks = gitleaks();
if (leaks.length) {
  failed = true;
  console.error(`leakcheck: gitleaks found ${leaks.length} possible secret${leaks.length === 1 ? '' : 's'}:`);
  for (const l of leaks) console.error(`  ${l.File}:${l.StartLine}  ${l.RuleID}`);
}

const baseline = strict ? {} : JSON.parse(readFileSync(BASELINE, 'utf8'));
let shrunk = 0;
for (const [file, byRule] of Object.entries(baseline)) {
  for (const [rule, n] of Object.entries(byRule)) if ((counts[file]?.[rule] ?? 0) < n) shrunk++;
}
const over = Object.entries(counts).flatMap(([file, byRule]) =>
  Object.entries(byRule).filter(([rule, n]) => n > (baseline[file]?.[rule] ?? 0)).map(([rule, n]) => ({ file, rule, n, allowed: baseline[file]?.[rule] ?? 0 })),
);
if (over.length) {
  failed = true;
  console.error(`leakcheck: denylisted identifiers${strict ? '' : ' beyond the baseline'}:`);
  for (const o of over) {
    const lines = hits.filter((h) => h.file === o.file && h.rule === o.rule && h.line).map((h) => h.line);
    const meta = hits.some((h) => h.file === o.file && h.rule === o.rule && h.meta) ? ' (in its metadata)' : '';
    console.error(`  ${o.file}${lines.length ? `:${lines.join(',')}` : ''}${meta}  ${o.rule} (${o.n} found, ${o.allowed} allowed): ${notes[o.rule]}`);
  }
  if (!strict) console.error('The baseline counts hits per file and rule, so every line listed is a candidate; remove the one you added.');
}

if (failed) process.exit(1);
const tail = shrunk ? ` ${shrunk} baseline entr${shrunk === 1 ? 'y has' : 'ies have'} shrunk; run pnpm leakcheck --update-baseline to lock that in.` : '';
console.log(`leakcheck: ${files.length} files pass${PUBLIC ? ' the gitleaks scan' : strict ? ' with no baseline' : `, ${hits.length} baselined denylist hits remain`}.${tail}`);

/** A file's bytes, or for a symlink the path it points at. */
function read(path) {
  return isLink(path) ? Buffer.from(readlinkSync(path)) : readFileSync(path);
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * gitleaks over a copy of exactly the files the export would publish, with a symlink copied as the path it points at.
 * The config is always ours: private/leakcheck/gitleaks.toml, or gitleaks' default rules with no allowlist where there is
 * none. No ignore file is read, and inline allow comments don't count.
 */
function gitleaks() {
  if (spawnSync('gitleaks', ['version']).error) {
    console.error('leakcheck: gitleaks is not installed. Install it (brew install gitleaks) and run again.');
    process.exit(2);
  }
  const dir = mkdtempSync(join(tmpdir(), 'kepler-leakcheck-'));
  try {
    // gitleaks reads a .gitleaksignore at the root it scans whatever --gitleaks-ignore-path says, so none is copied. The
    // denylist fails the gate on one anyway.
    for (const f of files.filter((p) => !/(^|\/)\.gitleaksignore$/i.test(p))) {
      mkdirSync(join(dir, 'tree', dirname(f)), { recursive: true });
      writeFileSync(join(dir, 'tree', f), read(join(SCAN, f)));
    }
    let config = join(CONFIG, 'gitleaks.toml');
    if (PUBLIC || !existsSync(config)) writeFileSync((config = join(dir, 'gitleaks.toml')), '[extend]\nuseDefault = true\n');
    const noIgnore = join(dir, 'no-ignore');
    mkdirSync(noIgnore);
    const report = join(dir, 'report.json');
    const run = spawnSync('gitleaks', ['dir', '.', '--config', config, '--gitleaks-ignore-path', noIgnore, '--ignore-gitleaks-allow', '--no-banner', '--redact', '--exit-code', '0', '--log-level', 'error', '--report-format', 'json', '--report-path', report], { cwd: join(dir, 'tree'), encoding: 'utf8' });
    if (run.status !== 0) {
      console.error(`leakcheck: gitleaks failed to run:\n${run.stderr}`);
      process.exit(2);
    }
    return JSON.parse(readFileSync(report, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every file and symlink under a directory, as paths relative to it, leaving out .git and never following a symlink. */
function walk(root, dir = '') {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const path = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) return e.name === '.git' ? [] : walk(root, path);
    return e.isFile() || e.isSymbolicLink() ? [path] : [];
  });
}
