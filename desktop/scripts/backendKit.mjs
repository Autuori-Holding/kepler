#!/usr/bin/env node
// pnpm build writes out/backend: what the app needs to put kepler on a Convex deployment from a deploy key, with no Node,
// git or terminal on the computer (src/main/deploySetup.ts). electron-builder ships it outside app.asar as
// resources/backend, because the Convex CLI spawns its own esbuild binary, which can't run from inside an asar.
//
// It holds convex/ and src/shared/ without tests, a tsconfig that resolves `@private/*` to src/shared/noOverlay.ts so
// no private overlay ever ships, and node_modules with the Convex CLI and the packages the functions import, each copied
// as installed (pnpm's links followed), with this computer's esbuild binary. Build each platform on that platform.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The packages the deploy needs: the Convex CLI and what convex/ imports, with their dependencies. */
export const ROOTS = ['convex', '@convex-dev/auth', '@auth/core'];

/** What the kit leaves out: tests, fixtures and source maps. */
export const skipped = (path) => /\.(test|fixture)\.tsx?$/.test(path) || path.endsWith('.map');

/**
 * esbuild's install puts a second copy of its native binary in the esbuild package (bin/esbuild, or esbuild.exe on
 * Windows) for its command line. The CLI only uses esbuild's API, which runs the one in @esbuild/<platform>, so the kit
 * leaves the copy out (about 10 MB).
 */
export const nativeCopy = (parts) => (parts[0] === 'bin' && parts[1]?.startsWith('esbuild')) || parts.join('/') === 'esbuild.exe';

/** The named packages and everything they depend on, as installed: each name and the real directory Node resolves. */
export function closure(names, from = ROOT, found = new Map()) {
  for (const name of names) {
    if (found.has(name)) continue;
    let dir = from;
    while (!existsSync(join(dir, 'node_modules', name, 'package.json')) && dir !== dirname(dir)) dir = dirname(dir);
    const pkgDir = join(dir, 'node_modules', name);
    if (!existsSync(join(pkgDir, 'package.json'))) continue;
    const real = realpathSync(pkgDir);
    found.set(name, real);
    const pkg = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8'));
    closure(Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }), real, found);
  }
  return found;
}

/** The packages a source file imports by name (`convex/server` is convex), leaving out Node's own and relative paths. */
export function importedPackages(source) {
  const names = new Set();
  for (const [, spec] of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)['"]([^'"]+)['"]/gm)) {
    if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(\/|$)/.test(spec) || spec.startsWith('node:') || spec.startsWith('@private/')) continue;
    const parts = spec.split('/');
    names.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
  }
  return names;
}

export const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name));

function copySource(from, to) {
  for (const file of files(from)) {
    if (skipped(file)) continue;
    const dest = join(to, relative(from, file));
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(file, dest);
  }
}

export function buildKit(out = join(ROOT, 'out', 'backend')) {
  rmSync(out, { recursive: true, force: true });
  copySource(join(ROOT, 'convex'), join(out, 'convex'));
  copySource(join(ROOT, 'src', 'shared'), join(out, 'src', 'shared'));
  const tsconfig = JSON.parse(readFileSync(join(ROOT, 'convex', 'tsconfig.json'), 'utf8'));
  tsconfig.compilerOptions.paths = { '@private/*': ['../src/shared/noOverlay.ts'] };
  writeFileSync(join(out, 'convex', 'tsconfig.json'), `${JSON.stringify(tsconfig, null, 2)}\n`);
  writeFileSync(join(out, 'tsconfig.json'), `${JSON.stringify({ compilerOptions: { paths: { '@private/*': ['./src/shared/noOverlay.ts'] } } }, null, 2)}\n`);
  const own = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const packages = closure(ROOTS);
  const version = (name) => JSON.parse(readFileSync(join(packages.get(name), 'package.json'), 'utf8')).version;
  const dependencies = Object.fromEntries(ROOTS.map((name) => [name, version(name)]));
  writeFileSync(join(out, 'package.json'), `${JSON.stringify({ name: 'kepler-backend', version: own.version, private: true, dependencies }, null, 2)}\n`);
  for (const [name, dir] of packages) {
    const inside = (src) => relative(dir, src).split(sep);
    cpSync(dir, join(out, 'node_modules', ...name.split('/')), { recursive: true, dereference: true, filter: (src) => !skipped(src) && !inside(src).includes('node_modules') && !(name === 'esbuild' && nativeCopy(inside(src))) });
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = buildKit();
  const mb = files(out).reduce((n, f) => n + statSync(f).size, 0) / 1e6;
  console.log(`backendKit: wrote ${relative(ROOT, out)} (${mb.toFixed(1)} MB).`);
}
