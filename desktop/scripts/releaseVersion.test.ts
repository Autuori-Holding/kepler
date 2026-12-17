import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareVersions, latestReleased, nextVersion, parseVersion, syncVersion, tagProblem, versionOf, withVersion } from './releaseVersion.mjs';

describe('release versions', () => {
  it('reads only plain major.minor.patch', () => {
    expect(parseVersion('0.1.10')).toEqual([0, 1, 10]);
    for (const v of ['v0.1.0', '0.1', '0.1.0-beta.1', '0.1.0 ', '01.x.0']) expect(parseVersion(v), v).toBeNull();
  });

  it('compares by number, not by text', () => {
    expect(compareVersions('0.1.10', '0.1.9')).toBeGreaterThan(0);
    expect(compareVersions('0.2.0', '0.10.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
  });

  it('finds the latest release tag and ignores every other tag', () => {
    expect(latestReleased(['refs/tags/v0.1.9', 'v0.1.10', 'v0.2.0-rc.1', 'latest', 'v1', 'x0.9.0'])).toBe('0.1.10');
    expect(latestReleased([])).toBeNull();
  });

  it("releases package.json's version first, then raises the patch of the latest tag", () => {
    expect(nextVersion('0.1.0', [])).toBe('0.1.0');
    expect(nextVersion('0.1.0', ['v0.1.0'])).toBe('0.1.1');
    expect(nextVersion('0.1.0', ['v0.1.0', 'v0.1.9', 'v0.1.10'])).toBe('0.1.11');
  });

  it('lets a higher package.json version win, for a minor or major release', () => {
    expect(nextVersion('0.2.0', ['v0.1.4'])).toBe('0.2.0');
    expect(nextVersion('0.1.5', ['v0.1.4'])).toBe('0.1.5');
    expect(nextVersion('0.1.4', ['v0.1.4'])).toBe('0.1.5');
    expect(() => nextVersion('0.2', [])).toThrow(/isn't major.minor.patch/);
  });

  it("keeps public main's version on a no release sync, and the next releasing sync still takes the latest tag plus one", () => {
    const tags = ['refs/tags/v0.1.0'];
    expect(syncVersion({ packageVersion: '0.1.0', tags, mainVersion: '0.1.0', noRelease: true })).toBe('0.1.0');
    expect(syncVersion({ packageVersion: '0.2.0', tags, mainVersion: '0.1.0', noRelease: true })).toBe('0.1.0');
    expect(syncVersion({ packageVersion: '0.1.0', tags: [], mainVersion: null, noRelease: true })).toBe('0.1.0');
    expect(syncVersion({ packageVersion: '0.1.0', tags, mainVersion: '0.1.0', noRelease: false })).toBe('0.1.1');
    expect(syncVersion({ packageVersion: '0.2.0', tags, mainVersion: '0.1.0', noRelease: false })).toBe('0.2.0');
    expect(tagProblem(syncVersion({ packageVersion: '0.1.0', tags, mainVersion: '0.1.0', noRelease: false }), tags)).toBeNull();
  });

  it('refuses a tag that exists or is not above the latest release', () => {
    expect(tagProblem('0.1.1', ['v0.1.0'])).toBeNull();
    expect(tagProblem('0.1.0', [])).toBeNull();
    expect(tagProblem('0.1.1', ['refs/tags/v0.1.1'])).toBe('v0.1.1 already exists');
    expect(tagProblem('0.1.1', ['v0.1.2'])).toBe("v0.1.1 isn't above the latest release tag, v0.1.2");
    expect(tagProblem('0.1', [])).toMatch(/isn't major.minor.patch/);
  });

  it("changes only package.json's top-level version line", () => {
    const text = readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8');
    const changed = withVersion(text, '9.8.7');
    expect(versionOf(changed)).toBe('9.8.7');
    expect(changed.split('\n').filter((line, i) => line !== text.split('\n')[i])).toEqual(['  "version": "9.8.7",']);
    expect(withVersion('{\n  "version": "0.1.0"\n}\n', '0.2.0')).toBe('{\n  "version": "0.2.0"\n}\n');
  });

  it('refuses a package.json without exactly one top-level version, and a version that is not plain', () => {
    expect(() => withVersion('{\n  "name": "kepler"\n}\n', '0.1.0')).toThrow(/no single top-level "version"/);
    expect(() => withVersion('{\n  "version": "0.1.0",\n  "version": "0.1.0"\n}\n', '0.2.0')).toThrow(/no single top-level "version"/);
    expect(withVersion('{\n  "a": {\n    "version": "1.0.0"\n  },\n  "version": "0.1.0"\n}\n', '0.2.0')).toContain('    "version": "1.0.0"');
    expect(() => withVersion('{\n  "version": "0.1.0"\n}\n', 'v0.2.0')).toThrow(/isn't major.minor.patch/);
  });
});
