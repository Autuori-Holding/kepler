import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAC_ONLY, MAC_ONLY_DOCS, excluded, macOnlyProblems } from './ossPaths.mjs';

const root = join(__dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('the open-source release is the desktop app and Convex only', () => {
  it('leaves the phone app out of the export', () => {
    for (const path of ['mobile/', 'mobile/package.json', 'mobile/app.json', 'mobile/src/app/_layout.tsx']) expect(excluded(path)).toBe(true);
  });

  it('fails an export that holds any of mobile/, whatever EXCLUDED says', () => {
    const docs: Record<string, string> = Object.fromEntries(MAC_ONLY_DOCS.map((p) => [p, MAC_ONLY]));
    const paths = [...MAC_ONLY_DOCS, 'src/main/index.ts', 'mobile/app.json'];
    expect(macOnlyProblems(paths, (p: string) => docs[p])).toEqual(['mobile/app.json is part of the phone app']);
    expect(macOnlyProblems(paths.slice(0, -1), (p: string) => docs[p])).toEqual([]);
  });

  it('says in the README, the self-hosting guide and CONTRIBUTING that Windows and Linux are in preview and the phone app is left out', () => {
    expect(MAC_ONLY).toBe("kepler runs on macOS today. Windows and Linux builds are in preview. The phone app isn't part of the open-source release.");
    expect(MAC_ONLY_DOCS).toEqual(['README.md', 'docs/self-hosting.md', 'CONTRIBUTING.md']);
    for (const path of MAC_ONLY_DOCS) expect(excluded(path)).toBe(false);
    expect(macOnlyProblems(MAC_ONLY_DOCS, read)).toEqual([]);
    expect(macOnlyProblems(MAC_ONLY_DOCS, () => 'kepler runs on your Mac and your phone.')).toHaveLength(MAC_ONLY_DOCS.length);
    expect(macOnlyProblems(MAC_ONLY_DOCS, () => "kepler is a Mac app with a Convex backend. The phone app isn't part of the open-source release.")).toHaveLength(MAC_ONLY_DOCS.length);
  });

  it('has no mobile/ in an exported tree', () => {
    if (existsSync(join(root, 'private'))) return;
    expect(existsSync(join(root, 'mobile'))).toBe(false);
  });
});
