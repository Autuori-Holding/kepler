#!/usr/bin/env node
// Repository hygiene, run in CI: the repository is public and written in English.
//   1. No Italian prose in tracked text files.
//   2. No network address of a real machine in documentation.
//   3. Every relative link in a markdown file points at something that exists.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

// Translations of the interface, generated and vendored files, and binaries.
const SKIP = /(^|\/)(i18n|locales|vendor|affectui|node_modules|markdownFixtures)\/|lock\.yaml$|\.lock$|\.(png|jpe?g|gif|ico|woff2?|mp4|m4a|pdf|bin|svg|html)$/;
// Code that reads Italian on purpose, because users write it: time expressions and search stop words.
const MULTILINGUAL = new Set([
  'desktop/src/server/guards/wakeups.ts',
  'desktop/src/server/guards/wakeups.test.ts',
  'desktop/src/server/intelligence/indexer.ts',
  'scripts/check-repo.mjs',
]);

const ITALIAN = /(?<![\p{L}\p{N}_-])(il|gli|della|delle|degli|dello|nella|nelle|che|sono|dalla|questo|questa|quando|anche|senza|ogni|perché|è|già|più|può|nessun|nessuna|aggiungi|annulla|errore|cartella|compito|squadra|riprova|manca)(?![\p{L}\p{N}_-])/giu;
// Loopback, "any", link-local, documentation ranges and the cloud metadata address are not a machine of ours.
const PUBLIC_EXAMPLE = /^(127\.|0\.0\.0\.0|255\.|169\.254\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;

const problems = [];
for (const file of tracked) {
  const path = join(root, file);
  if (SKIP.test(file) || !existsSync(path)) continue;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    continue; // a submodule or a dangling link
  }
  const markdown = file.endsWith('.md');
  text.split('\n').forEach((line, index) => {
    const at = `${file}:${index + 1}`;
    if (!MULTILINGUAL.has(file) && new Set((line.match(ITALIAN) ?? []).map((word) => word.toLowerCase())).size >= 2) {
      problems.push(`${at}: Italian text`);
    }
    if (!markdown) return;
    for (const [address] of line.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
      if (!PUBLIC_EXAMPLE.test(address)) problems.push(`${at}: network address`);
    }
    for (const [, target] of line.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^([a-z]+:|#)/i.test(target)) continue;
      const linked = target.split('#')[0];
      if (linked && !existsSync(resolve(dirname(path), decodeURIComponent(linked)))) {
        problems.push(`${at}: broken link to ${linked}`);
      }
    }
  });
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} problem(s)`);
  process.exit(1);
}
console.log(`repository hygiene: ${tracked.length} tracked files, no problem`);
