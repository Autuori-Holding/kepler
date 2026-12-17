#!/usr/bin/env node
// pnpm notices: regenerates the package list in THIRD_PARTY_NOTICES.md, the part between the notices:start and
// notices:end markers, and licenses/THIRD_PARTY_LICENSES.txt, the licence and notice files of those packages, which the
// Mac app ships (electron-builder.cjs) and shows under kepler › Acknowledgements. The rest of THIRD_PARTY_NOTICES.md is
// written by hand. scripts/notices.test.ts fails when either file differs from a fresh run.
//
// The list has every production dependency (pnpm licenses list --prod) except the ones in LEFT_OUT, plus the packages
// in BUNDLED: they are devDependencies because the build bundles them, but their code ships inside the app. A third part
// lists the packages in resources/backend (scripts/backendKit.mjs), which the app ships to set up a Convex deployment.
// pnpm licenses reads node_modules, so run it after pnpm install: a stale install gives a stale list.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { closure, ROOTS } from './backendKit.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FILE = join(ROOT, 'THIRD_PARTY_NOTICES.md');
export const TEXTS = join(ROOT, 'licenses', 'THIRD_PARTY_LICENSES.txt');

export const START = '<!-- notices:start -->';
export const END = '<!-- notices:end -->';

/** devDependencies whose code the renderer bundle carries into the app. */
export const BUNDLED = ['convex', 'react', 'react-dom', 'scheduler'];

/** Name prefixes electron-builder.cjs leaves out of the app: pdfjs-dist's optional Node canvas and its per-platform builds. */
export const LEFT_OUT = ['@napi-rs/canvas'];

/**
 * The entries of a `pnpm licenses list --json` output that resources/backend ships, each narrowed to the one version the
 * kit copies (`kit` maps names to installed directories, as backendKit.mjs closure() returns). The kit carries esbuild's binary for the platform it was built on
 * (@esbuild/darwin-arm64, @esbuild/win32-x64 and so on), so those names are left out here to keep the list the same on
 * every computer; THIRD_PARTY_NOTICES.md covers them by hand under esbuild's licence.
 */
export function backendLicenses(licenses, kit = closure(ROOTS)) {
  const narrow = (p) => {
    const i = p.paths.findIndex((path) => existsSync(path) && realpathSync(path) === kit.get(p.name));
    return i < 0 ? null : { ...p, versions: [p.versions[i] ?? p.versions[0]], paths: [p.paths[i]] };
  };
  return Object.fromEntries(Object.entries(licenses).map(([license, pkgs]) => [license, pkgs.filter((p) => kit.has(p.name) && !p.name.startsWith('@esbuild/')).map(narrow).filter(Boolean)]));
}

/** A package.json `repository` field as a browsable https URL, or null. */
export function repoUrl(repository) {
  const raw = typeof repository === 'string' ? repository : repository?.url;
  if (!raw) return null;
  const s = raw.trim();
  const short = /^(?:(github|gitlab|bitbucket):)?([\w.-]+\/[\w.-]+)$/.exec(s);
  if (short) return `https://${{ github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[short[1] ?? 'github']}/${short[2].replace(/\.git$/, '')}`;
  const m = /^(?:git\+)?(?:(?:https?|git|ssh):\/\/)?(?:[^@/]+@)?([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(s);
  return m ? `https://${m[1]}/${m[2]}` : null;
}

/** Rows from `pnpm licenses list --json` output, one per package and version, sorted by name. `only` keeps those names. */
export function rows(licenses, readPackage, only) {
  const out = [];
  for (const [license, pkgs] of Object.entries(licenses)) {
    for (const p of pkgs) {
      if ((only && !only.includes(p.name)) || LEFT_OUT.some((x) => p.name.startsWith(x))) continue;
      const manifest = p.paths?.[0] ? readPackage(p.paths[0]) : null;
      out.push({ name: p.name, versions: p.versions.join(', '), license: p.license ?? license, url: repoUrl(manifest?.repository) ?? p.homepage ?? '' });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** A Markdown table of rows. */
export function table(list) {
  const cell = (s) => String(s).replace(/\|/g, '\\|');
  return ['| Package | Version | License | Source |', '| --- | --- | --- | --- |', ...list.map((r) => `| ${cell(r.name)} | ${cell(r.versions)} | ${cell(r.license)} | ${r.url ? `<${r.url}>` : ''} |`)].join('\n');
}

/** The generated section, markers included. */
export function section(prod, bundled, backend = []) {
  return [
    START,
    '',
    `### Production dependencies (${prod.length})`,
    '',
    table(prod),
    '',
    `### Bundled from devDependencies (${bundled.length})`,
    '',
    table(bundled),
    '',
    ...(backend.length ? [`### Shipped in resources/backend (${backend.length})`, '', table(backend), ''] : []),
    END,
  ].join('\n');
}

/** text with the part between the markers replaced by `generated`. */
export function splice(text, generated) {
  const a = text.indexOf(START), b = text.indexOf(END);
  if (a < 0 || b < a) throw new Error(`THIRD_PARTY_NOTICES.md needs the ${START} and ${END} markers`);
  return text.slice(0, a) + generated + text.slice(b + END.length);
}

/** Whether a file in a package is its licence or notice: LICENSE, LICENCE.md, LICENSE-MIT, COPYING, NOTICE and the like. */
export const isLicenseFile = (name) => /^(licen[cs]e|copying|notice)([-._].*)?$/i.test(name);

/**
 * THIRD_PARTY_LICENSES.txt: each package's own licence and notice files, packages with the same text grouped under one
 * copy. `lists` are `pnpm licenses list --json` outputs; `read(dir)` gives a package's manifest and its licence files
 * as [{ name, text }].
 */
export function licenseTexts(lists, read) {
  const groups = new Map();
  for (const [license, pkgs] of lists.flatMap((l) => Object.entries(l))) {
    for (const p of pkgs) {
      if (LEFT_OUT.some((x) => p.name.startsWith(x))) continue;
      p.paths.forEach((dir, i) => {
        const { manifest, files } = read(dir);
        const label = `${p.name} ${manifest?.version ?? p.versions[i] ?? p.versions.join(', ')}`;
        const text = files.length
          ? files.map((f) => `--- ${f.name}\n\n${f.text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim()}`).join('\n\n')
          : `The package has no licence file. Its package.json declares ${p.license ?? license}${manifest?.author ? ` by ${typeof manifest.author === 'string' ? manifest.author : manifest.author.name}` : ''}. Source: ${repoUrl(manifest?.repository) ?? p.homepage ?? 'none listed'}.`;
        groups.set(text, [...new Set([...(groups.get(text) ?? []), label])]);
      });
    }
  }
  const rule = '='.repeat(80);
  const blocks = [...groups].map(([text, labels]) => [labels.sort((a, b) => a.localeCompare(b)), text]).sort((a, b) => a[0][0].localeCompare(b[0][0]));
  return [
    'Third-party licences in Kepler',
    '',
    'The licence and notice files of every package listed in THIRD_PARTY_NOTICES.md, as each package ships them.',
    'Packages with the same text share one copy. Generated by `pnpm notices`; do not edit by hand.',
    '',
    ...blocks.flatMap(([labels, text]) => [rule, ...labels, rule, '', text, '']),
  ].join('\n');
}

function licenses(prod) {
  const r = spawnSync('pnpm', ['licenses', 'list', '--json', ...(prod ? ['--prod'] : [])], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(r.stderr || r.error?.message);
    process.exit(1);
  }
  return JSON.parse(r.stdout);
}

function readPackage(dir) {
  const file = join(dir, 'package.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

function readLicenses(dir) {
  const names = existsSync(dir) ? readdirSync(dir).filter(isLicenseFile).sort() : [];
  return { manifest: readPackage(dir), files: names.map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') })) };
}

/** What `pnpm notices` writes, from the installed packages: { notices, texts, prod, bundled }. */
export function generate() {
  const all = licenses(false), prodLicenses = licenses(true);
  const prod = rows(prodLicenses, readPackage);
  const bundled = rows(all, readPackage, BUNDLED);
  const kit = backendLicenses(all);
  const backend = rows(kit, readPackage);
  const bundledLicenses = Object.fromEntries(Object.entries(all).map(([license, pkgs]) => [license, pkgs.filter((p) => BUNDLED.includes(p.name))]));
  const texts = licenseTexts([prodLicenses, bundledLicenses, kit], readLicenses);
  return { notices: splice(readFileSync(FILE, 'utf8'), section(prod, bundled, backend)), texts, prod, bundled, backend };
}

function main() {
  const { notices, texts, prod, bundled, backend } = generate();
  writeFileSync(FILE, notices);
  writeFileSync(TEXTS, texts);
  console.log(`notices: ${prod.length} production, ${bundled.length} bundled and ${backend.length} backend packages written to THIRD_PARTY_NOTICES.md and licenses/THIRD_PARTY_LICENSES.txt.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
