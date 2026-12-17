import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildKit, closure, files, importedPackages, ROOTS, skipped } from './backendKit.mjs';
import { slow } from './testTimeout';

const root = join(import.meta.dirname, '..');

describe('the backend first run deploys (out/backend)', () => {
  it('carries every package the Convex functions import', () => {
    const carried = closure(ROOTS);
    const imported = new Set<string>();
    for (const file of files(join(root, 'convex'))) {
      if (!/\.tsx?$/.test(file) || skipped(file)) continue;
      for (const name of importedPackages(readFileSync(file, 'utf8'))) imported.add(name);
    }
    expect(imported.size).toBeGreaterThan(0);
    for (const name of imported) expect(carried.has(name), name).toBe(true);
    expect(carried.has('esbuild')).toBe(true);
  });

  it('reads package names from imports', () => {
    expect([...importedPackages("import { v } from 'convex/values';\nimport x from '@convex-dev/auth/server';\nimport './a';\nimport y from 'node:fs';\nimport z from '@private/agent';")]).toEqual(['convex', '@convex-dev/auth']);
  });

  it('leaves out tests and the private overlay, resolving @private to noOverlay', { timeout: slow(120_000) }, () => {
    const out = buildKit(join(mkdtempSync(join(tmpdir(), 'kepler-kit-')), 'backend'));
    const all = files(out).map((f) => f.slice(out.length + 1).split('\\').join('/'));
    expect(all.some((f) => /\.test\.ts$/.test(f) && !f.startsWith('node_modules/'))).toBe(false);
    expect(all.some((f) => f.startsWith('private/'))).toBe(false);
    expect(all).toContain('convex/schema.ts');
    expect(all).toContain('node_modules/convex/bin/main.js');
    for (const tsconfig of ['tsconfig.json', 'convex/tsconfig.json']) {
      const paths = JSON.parse(readFileSync(join(out, tsconfig), 'utf8')).compilerOptions.paths['@private/*'];
      expect(paths).toHaveLength(1);
      expect(paths[0]).toMatch(/src\/shared\/noOverlay\.ts$/);
      // The alias only helps if the file it names ships: a deploy fails on a missing one.
      expect(all).toContain('src/shared/noOverlay.ts');
    }
    expect(JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')).dependencies).toHaveProperty('convex');
  });
});
