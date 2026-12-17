import { describe, expect, it } from 'vitest';
import { withFile } from './release-dmg.mjs';

const feed = [
  'version: 0.2.0',
  'files:',
  '  - url: kepler-0.2.0-arm64-mac.zip',
  '    sha512: zipsha',
  '    size: 100',
  '    blockMapSize: 9',
  '  - url: kepler-0.2.0-arm64.dmg',
  '    sha512: oldsha',
  '    size: 200',
  '    blockMapSize: 8',
  'path: kepler-0.2.0-arm64-mac.zip',
  'sha512: zipsha',
  "releaseDate: '2026-11-15T00:00:00.000Z'",
  '',
].join('\n');

describe('release-dmg', () => {
  it('rewrites only the dmg entry, and drops its stale block map size', () => {
    expect(withFile(feed, 'kepler-0.2.0-arm64.dmg', 'newsha', 321)).toBe(feed.replace('    sha512: oldsha\n    size: 200\n    blockMapSize: 8', '    sha512: newsha\n    size: 321'));
  });

  it('fails when the feed has no entry for the file', () => {
    expect(() => withFile(feed, 'other.dmg', 'x', 1)).toThrow(/no entry for other.dmg/);
  });
});
